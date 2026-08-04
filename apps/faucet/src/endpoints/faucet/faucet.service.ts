import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import {
  Account,
  Address,
  Transaction,
  TransactionPayload,
} from '@multiversx/sdk-core';
import { Mnemonic, UserSigner } from '@multiversx/sdk-wallet';
import { FaucetSettings } from './entities/faucet.settings';
import {
  NetworkConfig,
  ProxyNetworkProvider,
} from '@multiversx/sdk-network-providers/out';
import qs from 'qs';
import { readFileSync } from 'fs';
import { UserSecretKey } from '@multiversx/sdk-wallet/out';
import { ApiService } from '@multiversx/sdk-nestjs-http';
import { CacheService } from '@multiversx/sdk-nestjs-cache';
import { CacheInfo } from '@libs/common';
import { Constants } from '@multiversx/sdk-nestjs-common';
import { AppConfigService } from '../../config/app-config.service';

@Injectable()
export class FaucetService {
  private readonly logger: Logger;

  private networkConfig?: NetworkConfig;

  provider?: ProxyNetworkProvider;
  faucetAccount?: Account;
  faucetAddress: string = '';
  signer?: UserSigner;
  enabled: boolean = false;
  hrp = 'erd';

  constructor(
    private readonly cachingService: CacheService,
    private readonly apiConfigService: AppConfigService,
    private readonly apiService: ApiService,
  ) {
    this.logger = new Logger(FaucetService.name);

    this.provider = new ProxyNetworkProvider(
      this.apiConfigService.config.gatewayUrl,
    );
    const privateKeyMode = this.apiConfigService.config.faucetPrivateKeyMode;
    let secretKey;
    if (privateKeyMode === 'mnemonic') {
      secretKey = Mnemonic.fromString(
        this.apiConfigService.config.faucetMnemonic,
      ).deriveKey();
    } else {
      // pem file
      const pemContent = readFileSync(
        this.apiConfigService.config.faucetPemPath,
      );
      secretKey = UserSecretKey.fromPem(
        pemContent.toString(),
        this.apiConfigService.config.faucetPemIndex ?? 0,
      );
    }
    this.hrp = this.apiConfigService.config.hrp
      ? this.apiConfigService.config.hrp
      : 'erd';
    this.signer = new UserSigner(secretKey);
    this.faucetAddress = this.signer.getAddress(this.hrp).bech32();
    this.faucetAccount = new Account(Address.newFromBech32(this.faucetAddress));
    this.enabled = this.faucetAddress.length > 0;
  }

  isFaucetEnabled(): boolean {
    return this.enabled;
  }

  shouldBypassCaptchaCheck(): boolean {
    return this.apiConfigService.config.faucetRecaptchaBypass;
  }

  private async getNetworkConfig() {
    if (!this.networkConfig) {
      this.networkConfig = await this.provider?.getNetworkConfig();
    }

    return this.networkConfig;
  }

  async retrieveFunds(
    address: string,
    nonce: number | undefined,
    clientIp: string,
    captcha: string,
  ): Promise<boolean> {
    if (!this.enabled) {
      throw new Error('Faucet not enabled');
    }

    if (!this.signer) {
      throw new Error('No signer initialized');
    }

    if (!this.provider) {
      throw new Error('No provider initialized');
    }

    if (!this.isAddressValid(address)) {
      throw new Error('Invalid bech32 address');
    }

    const networkConfig = await this.getNetworkConfig();
    if (!networkConfig) {
      throw new Error('Network config could not be fetched');
    }

    if (!this.shouldBypassCaptchaCheck() && captcha) {
      const success = await this.validateRecaptcha(captcha, clientIp);
      if (!success) {
        throw new BadRequestException('Failed captcha check');
      }
    }

    // NOTE: Constants.oneSecond() === 1 (it counts SECONDS for Redis `EX`), so
    // this is plain seconds; epoch-ms math below needs `* 1000`.
    const cooldownTtlSeconds =
      Constants.oneSecond() *
      this.apiConfigService.config.faucetCooldownSameAddressInSec;
    const isSelfFaucetAddress = address === this.faucetAddress;
    const lockKey = CacheInfo.FaucetLock(address, networkConfig.ChainID).key;

    // Atomically claim this address's cooldown slot via Redis INCR *before*
    // sending anything. incrementRemote() sets the key's TTL on first
    // creation in the same call, so only the caller that observes the
    // result === 1 has legitimately claimed the slot -- any other concurrent
    // caller for the same address (in-flight or already cooled down)
    // observes >= 2 and is rejected here, before it can send funds. This
    // closes a race in the previous get-then-set check: that check and the
    // cooldown write happened on opposite ends of the send, so concurrent
    // requests for the same address could all pass the check and all send
    // funds before any of them recorded the cooldown.
    if (!isSelfFaucetAddress) {
      const claimOrder = await this.cachingService.incrementRemote(
        lockKey,
        cooldownTtlSeconds,
      );
      if (claimOrder !== 1) {
        return false;
      }
    }

    try {
      const tx = new Transaction({
        chainID: networkConfig.ChainID,
        gasLimit: networkConfig.MinGasLimit,
        gasPrice: networkConfig.MinGasPrice,
        receiver: Address.newFromBech32(address),
        value: this.apiConfigService.config.faucetAmount,
        sender: Address.newFromBech32(this.faucetAddress),
      });

      const txNonce = nonce ?? (await this.getNonce());

      this.logger.log(
        `Sending faucet xEGLD to address '${address}' with nonce '${txNonce}', ip '${clientIp}', chain ID '${networkConfig.ChainID.valueOf()}'`,
      );

      tx.setNonce(txNonce);

      const signature = await this.signer.sign(tx.serializeForSigning());
      tx.applySignature(signature);

      await this.provider.sendTransaction(tx);

      const faucetToken = this.apiConfigService.config.faucetToken;
      if (faucetToken && nonce === undefined) {
        const tx2 = this.getTransaction(address, faucetToken, networkConfig);

        const nonce2 = await this.getNonce();
        tx2.setNonce(nonce2);

        this.logger.log(
          `Sending faucet token to address '${address}' with nonce '${nonce2}', ip '${clientIp}'`,
        );

        const signature2 = await this.signer.sign(tx2.serializeForSigning());
        tx2.applySignature(signature2);

        await this.provider.sendTransaction(tx2);
      }

      // Store the cooldown expiry (epoch ms) so the controller can compute
      // and return the remaining wait time to the wallet via
      // getCooldownRemainingSeconds(). This is a distinct key from the
      // FaucetLock claim above -- purely for display, never used as a gate.
      const cooldownExpiresAt = Date.now() + cooldownTtlSeconds * 1000;

      await this.cachingService.set(
        CacheInfo.FaucetAddress(address, networkConfig.ChainID).key,
        cooldownExpiresAt,
        cooldownTtlSeconds,
      );

      return true;
    } catch (error) {
      // A failed send must not cost the caller their cooldown window --
      // release the claim so a genuine retry after a transient failure
      // (network/provider error) isn't rejected as "already used". Guard the
      // release itself so a Redis hiccup here can't mask the real error.
      if (!isSelfFaucetAddress) {
        try {
          await this.cachingService.deleteRemote(lockKey);
        } catch (releaseError) {
          this.logger.error(
            `Failed to release faucet cooldown lock for '${address}'`,
            releaseError,
          );
        }
      }
      throw error;
    }
  }

  /**
   * Remaining cooldown (in whole seconds) before `address` can request funds
   * again, or 0 if there is no active cooldown. Used to show a countdown in the
   * wallet instead of a flat "Funds already received" message.
   */
  async getCooldownRemainingSeconds(address: string): Promise<number> {
    const networkConfig = await this.getNetworkConfig();
    const raw = await this.cachingService.get<number | string>(
      CacheInfo.FaucetAddress(address, networkConfig?.ChainID).key,
    );

    // Tolerate a numeric string in case a cache layer returns the value
    // un-deserialized.
    const cooldownExpiresAt = Number(raw);
    if (!raw || !Number.isFinite(cooldownExpiresAt)) {
      return 0;
    }

    const remainingMs = cooldownExpiresAt - Date.now();
    return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
  }

  private isAddressValid(address: string): boolean {
    try {
      Address.newFromBech32(address);
      return true;
    } catch (error) {
      return false;
    }
  }

  private getTransaction(
    address: string,
    faucetToken: string,
    networkConfig: NetworkConfig,
  ): Transaction {
    const tokenHex = this.padHex(
      Buffer.from(
        faucetToken.split('-').slice(0, 2).join('-'),
        'ascii',
      ).toString('hex'),
    );
    const tokenAmountHex = this.padHex(
      BigInt(this.apiConfigService.config.faucetTokenAmount).toString(16),
    );

    const isNft = faucetToken.split('-').length === 3;
    let dataField = new TransactionPayload(
      `ESDTTransfer@${tokenHex}@${tokenAmountHex}`,
    );
    let receiverAddress = address;

    if (isNft) {
      const tokenNonceHex = faucetToken.split('-')[2];
      dataField = new TransactionPayload(
        `ESDTNFTTransfer@${tokenHex}@${tokenNonceHex}@${tokenAmountHex}@${Address.newFromBech32(
          address,
        ).hex()}`,
      );
      receiverAddress = this.faucetAddress;
    }

    return new Transaction({
      chainID: networkConfig.ChainID,
      gasPrice: networkConfig.MinGasPrice,
      gasLimit: 500000,
      receiver: Address.newFromBech32(receiverAddress),
      data: dataField,
      sender: Address.newFromBech32(this.faucetAddress),
    });
  }

  private async getNonce(): Promise<number> {
    const networkConfig = await this.getNetworkConfig();
    const cacheInfo = CacheInfo.FaucetNonce(
      this.faucetAddress,
      networkConfig?.ChainID,
    );

    const value = await this.cachingService.get(cacheInfo.key);
    if (!value && value !== 0) {
      const accountNonce = await this.getLatestNonce();

      await this.cachingService.set(
        cacheInfo.key,
        accountNonce,
        cacheInfo.ttl,
      );

      return accountNonce;
    }

    return await this.cachingService.incrementRemote(cacheInfo.key);
  }

  async getLatestNonce(): Promise<number> {
    if (!this.faucetAccount) {
      throw new Error('No faucet account initialized');
    }

    if (!this.provider) {
      throw new Error('No provider initialized');
    }

    const account = await this.provider.getAccount(this.faucetAccount.address);
    this.faucetAccount.update(account);

    return this.faucetAccount.nonce.valueOf();
  }

  private padHex(value: string): string {
    return value.length % 2 ? '0' + value : value;
  }

  getSettings(): FaucetSettings {
    const faucetToken = this.apiConfigService.config.faucetToken;

    return {
      address: this.faucetAddress,
      amount: this.apiConfigService.config.faucetAmount,
      token: faucetToken
        ? faucetToken.split('-').slice(0, 2).join('-')
        : undefined,
      tokenAmount: this.apiConfigService.config.faucetTokenAmount
        ? this.apiConfigService.config.faucetTokenAmount
        : undefined,
      recaptchaBypass: this.shouldBypassCaptchaCheck(),
    };
  }

  private async validateRecaptcha(
    recaptcha: string,
    clientIp: string | undefined,
  ): Promise<boolean> {
    try {
      const result = await this.apiService.post(
        'https://www.google.com/recaptcha/api/siteverify',
        qs.stringify({
          secret: this.apiConfigService.config.faucetRecaptchaSecret,
          response: recaptcha,
          remoteip: clientIp,
        }),
      );

      return result?.data?.success ?? false;
    } catch (error) {
      return false;
    }
  }
}
