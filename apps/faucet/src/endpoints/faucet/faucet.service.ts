import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  Account,
  Address,
  Transaction,
  ErrNetworkProvider,
  Mnemonic,
  NetworkConfig,
  ProxyNetworkProvider,
  TransactionComputer,
  UserSecretKey,
  UserSigner,
} from '@multiversx/sdk-core';
import { FaucetSettings } from './entities/faucet.settings';
import qs from 'qs';
import { readFileSync } from 'fs';
import { ApiService } from '@multiversx/sdk-nestjs-http';
import { CacheService } from '@multiversx/sdk-nestjs-cache';
import { CacheInfo } from '@libs/common';
import { Constants } from '@multiversx/sdk-nestjs-common';
import { AppConfigService } from '../../config/app-config.service';

@Injectable()
export class FaucetService {
  private readonly logger: Logger;

  private networkConfig?: NetworkConfig;
  private readonly transactionComputer = new TransactionComputer();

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
      { clientName: 'mx-extras-service' },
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
    this.faucetAddress = this.signer.getAddress(this.hrp).toBech32();
    this.faucetAccount = new Account(secretKey, this.hrp);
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
    const lockKey = CacheInfo.FaucetLock(address, networkConfig.chainID).key;

    // Atomically claim this address's cooldown slot via Redis INCR *before*
    // sending anything, so only the caller that observes the result === 1
    // has legitimately claimed the slot -- any other concurrent caller for
    // the same address (in-flight or already cooled down) observes >= 2 and
    // is rejected here, before it can send funds. This closes a race in the
    // previous get-then-set check: that check and the cooldown write
    // happened on opposite ends of the send, so concurrent requests for the
    // same address could all pass the check and all send funds before any
    // of them recorded the cooldown.
    //
    // The TTL is applied in a SEPARATE call, only when claimOrder === 1 --
    // NOT by passing it to incrementRemote() itself. RedisCacheService's
    // increment() runs `INCR` then, whenever a ttl argument is given,
    // unconditionally `EXPIRE` -- on every call, not just the one that
    // creates the key. Passing cooldownTtlSeconds to incrementRemote() on
    // every attempt (including every rejected retry) was a sliding-
    // expiration bug: each retry reset this address's cooldown window from
    // that moment, so an address that kept retrying while rate-limited would
    // never actually see the lock expire. It also desynced this lock from
    // the separate FaucetAddress display key below (set once, never
    // refreshed), which is why getCooldownRemainingSeconds() could report 0
    // -- and the wallet fall back to a flat "already received" message --
    // while a request was still genuinely blocked.
    if (!isSelfFaucetAddress) {
      const claimOrder = await this.cachingService.incrementRemote(lockKey);
      if (claimOrder === 1) {
        await this.cachingService.setTtlRemote(lockKey, cooldownTtlSeconds);
      }
      if (claimOrder !== 1) {
        return false;
      }
    }

    // getNonce() hands out nonces from a cached counter that increments
    // optimistically on every call, regardless of whether the send it was
    // obtained for actually gets confirmed on-chain -- there's no periodic
    // resync against the real account nonce (only a one-time bootstrap the
    // first time the key doesn't exist). A definite failure below must give
    // its nonce back, or the counter permanently drifts ahead of what the
    // chain actually has: confirmed live, this drifted to a cached value of
    // 14 while the real on-chain nonce for the faucet account was still 0,
    // meaning every single send since had been using a nonce the chain
    // could never accept, and would keep failing forever without a manual
    // reset. Tracked here (rather than inside getNonce() itself) so only
    // nonces actually obtained from the cache in *this* call are rolled
    // back -- not ones passed in explicitly via the `nonce` parameter.
    let nonceCallsThisAttempt = 0;
    const getNonceTracked = () => {
      nonceCallsThisAttempt += 1;
      return this.getNonce();
    };

    try {
      const tx = new Transaction({
        chainID: networkConfig.chainID,
        gasLimit: networkConfig.minGasLimit,
        gasPrice: networkConfig.minGasPrice,
        receiver: Address.newFromBech32(address),
        value: BigInt(this.apiConfigService.config.faucetAmount),
        sender: Address.newFromBech32(this.faucetAddress),
      });

      const txNonce = nonce ?? (await getNonceTracked());

      this.logger.log(
        `Sending faucet xEGLD to address '${address}' with nonce '${txNonce}', ip '${clientIp}', chain ID '${networkConfig.chainID.valueOf()}'`,
      );

      tx.nonce = BigInt(txNonce);

      const signature = await this.signer.sign(this.transactionComputer.computeBytesForSigning(tx));
      tx.signature = signature;

      await this.provider.sendTransaction(tx);

      const faucetToken = this.apiConfigService.config.faucetToken;
      if (faucetToken && nonce === undefined) {
        const tx2 = this.getTransaction(address, faucetToken, networkConfig);

        const nonce2 = await getNonceTracked();
        tx2.nonce = BigInt(nonce2);

        this.logger.log(
          `Sending faucet token to address '${address}' with nonce '${nonce2}', ip '${clientIp}'`,
        );

        const signature2 = await this.signer.sign(this.transactionComputer.computeBytesForSigning(tx2));
        tx2.signature = signature2;

        await this.provider.sendTransaction(tx2);
      }

      // Store the cooldown expiry (epoch ms) so the controller can compute
      // and return the remaining wait time to the wallet via
      // getCooldownRemainingSeconds(). This is a distinct key from the
      // FaucetLock claim above -- purely for display, never used as a gate.
      const cooldownExpiresAt = Date.now() + cooldownTtlSeconds * 1000;

      await this.cachingService.set(
        CacheInfo.FaucetAddress(address, networkConfig.chainID).key,
        cooldownExpiresAt,
        cooldownTtlSeconds,
      );

      return true;
    } catch (error) {
      // Give back every nonce this attempt actually consumed from the
      // shared cached counter -- see the comment above getNonceTracked().
      // Guarded the same way as the lock release below: a Redis hiccup here
      // must not mask the real error this catch block is about to surface.
      for (let i = 0; i < nonceCallsThisAttempt; i++) {
        try {
          await this.cachingService.decrementRemote(
            CacheInfo.FaucetNonce(this.faucetAddress, networkConfig.chainID)
              .key,
          );
        } catch (releaseError) {
          this.logger.error(
            `Failed to roll back faucet nonce counter for '${this.faucetAddress}'`,
            releaseError,
          );
        }
      }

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

      // The faucet's own account running out of balance is an operational
      // condition, not a caller error or a code bug -- surface a clear,
      // actionable message instead of letting the raw gateway error (which
      // includes the faucet's own address, internal implementation detail)
      // reach the wallet as an opaque "Internal server error".
      if (
        error instanceof ErrNetworkProvider &&
        error.message.includes('insufficient funds')
      ) {
        this.logger.error(
          `Faucet account '${this.faucetAddress}' is out of funds`,
          error,
        );
        throw new ServiceUnavailableException(
          'The faucet is temporarily out of funds. Please try again later.',
        );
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
      CacheInfo.FaucetAddress(address, networkConfig?.chainID).key,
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
    let dataField = Buffer.from(
      `ESDTTransfer@${tokenHex}@${tokenAmountHex}`,
    );
    let receiverAddress = address;

    if (isNft) {
      const tokenNonceHex = faucetToken.split('-')[2];
      dataField = Buffer.from(
        `ESDTNFTTransfer@${tokenHex}@${tokenNonceHex}@${tokenAmountHex}@${Address.newFromBech32(
          address,
        ).toHex()}`,
      );
      receiverAddress = this.faucetAddress;
    }

    return new Transaction({
      chainID: networkConfig.chainID,
      gasPrice: networkConfig.minGasPrice,
      gasLimit: BigInt(500000),
      receiver: Address.newFromBech32(receiverAddress),
      data: dataField,
      sender: Address.newFromBech32(this.faucetAddress),
    });
  }

  private async getNonce(): Promise<number> {
    const networkConfig = await this.getNetworkConfig();
    const cacheInfo = CacheInfo.FaucetNonce(
      this.faucetAddress,
      networkConfig?.chainID,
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
    this.faucetAccount.nonce = account.nonce;
    const nonce = Number(account.nonce);
    if (!Number.isSafeInteger(nonce) || nonce < 0) {
      throw new Error('Faucet nonce cannot be represented safely by the cache');
    }
    return nonce;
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
