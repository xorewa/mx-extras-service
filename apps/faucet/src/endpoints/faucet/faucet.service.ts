import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import {
  Address,
  Transaction,
  TransactionComputer
} from '@multiversx/sdk-core';
import { Mnemonic, UserSigner } from '@multiversx/sdk-core';
import { FaucetSettings } from './entities/faucet.settings';
import {
  ProxyNetworkProvider
} from '@multiversx/sdk-core';
import qs from 'qs';
import { readFileSync } from 'fs';
import { UserSecretKey } from '@multiversx/sdk-core';
import { ApiService } from '@multiversx/sdk-nestjs-http';
import { CacheService } from '@multiversx/sdk-nestjs-cache';
import { CacheInfo } from '@libs/common';
import { Constants } from '@multiversx/sdk-nestjs-common';
import { AppConfigService } from '../../config/app-config.service';

@Injectable()
export class FaucetService {
  private readonly logger: Logger;

  private networkConfig?: any;

  provider?: ProxyNetworkProvider;
  // faucetAccount removed in v15 migration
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
    this.faucetAddress = this.signer.getAddress().toBech32();
    // v15: Account is now a wallet signer, not a nonce tracker.
    // Nonce is fetched from the API via ProxyNetworkProvider.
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
      if (!this.provider) {
        throw new Error('Provider not initialized — cannot fetch network config');
      }
      try {
        this.networkConfig = await this.provider.getNetworkConfig();
      } catch (error) {
        throw new Error(`Failed to fetch network config: ${error instanceof Error ? error.message : String(error)}`);
      }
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

    if (address !== this.faucetAddress) {
      const isAddressUsed = await this.cachingService.get(
        CacheInfo.FaucetAddress(address).key,
      );
      if (isAddressUsed) {
        return false;
      }
    }

    const tx = new Transaction({
      chainID: String(networkConfig.ChainID || networkConfig.chainId || 'D'),
      gasLimit: BigInt(networkConfig.MinGasLimit || 50000),
      gasPrice: BigInt(networkConfig.MinGasPrice || 1000000000),
      receiver: Address.newFromBech32(address),
      value: BigInt(this.apiConfigService.config.faucetAmount),
      sender: Address.newFromBech32(this.faucetAddress),
    });

    const txNonce = nonce ?? (await this.getNonce());

    this.logger.log(
      `Sending faucet xEGLD to address '${address}' with nonce '${txNonce}', ip '${clientIp}', chain ID '${networkConfig.ChainID.valueOf()}', captcha '${captcha}'`,
    );

    tx.nonce = BigInt(txNonce);

    const signature = await this.signer.sign(new TransactionComputer().computeBytesForSigning(tx));
    tx.signature = new Uint8Array(signature);

    await this.provider.sendTransaction(tx);

    const faucetToken = this.apiConfigService.config.faucetToken;
    if (faucetToken && nonce === undefined) {
      const tx2 = this.getTransaction(address, faucetToken, networkConfig);

      const nonce2 = await this.getNonce();
      tx2.nonce = BigInt(nonce2);

      this.logger.log(
        `Sending faucet token to address '${address}' with nonce '${nonce2}', ip '${clientIp}'`,
      );

      const signature2 = await this.signer.sign(new TransactionComputer().computeBytesForSigning(tx2));
      tx2.signature = new Uint8Array(signature2);

      await this.provider.sendTransaction(tx2);
    }

    await this.cachingService.set(
      CacheInfo.FaucetAddress(address).key,
      true,
      Constants.oneSecond() *
        this.apiConfigService.config.faucetCooldownSameAddressInSec,
    );

    return true;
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
    networkConfig: any,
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
    let dataField = new TextEncoder().encode(
      `ESDTTransfer@${tokenHex}@${tokenAmountHex}`,
    );
    let receiverAddress = address;

    if (isNft) {
      const tokenNonceHex = faucetToken.split('-')[2];
      dataField = new TextEncoder().encode(
        `ESDTNFTTransfer@${tokenHex}@${tokenNonceHex}@${tokenAmountHex}@${Address.newFromBech32(
          address,
        ).toHex()}`,
      );
      receiverAddress = this.faucetAddress;
    }

    return new Transaction({
      chainID: String(networkConfig.ChainID || networkConfig.chainId || 'D'),
      gasPrice: BigInt(networkConfig.MinGasPrice || 1000000000),
      gasLimit: BigInt(500000),
      receiver: Address.newFromBech32(receiverAddress),
      data: dataField,
      sender: Address.newFromBech32(this.faucetAddress),
    });
  }

  private async getNonce(): Promise<number> {
    const value = await this.cachingService.get(CacheInfo.FaucetNonce.key);
    if (!value && value !== 0) {
      const accountNonce = await this.getLatestNonce();

      await this.cachingService.set(
        CacheInfo.FaucetNonce.key,
        accountNonce,
        CacheInfo.FaucetNonce.ttl,
      );

      return accountNonce;
    }

    return await this.cachingService.incrementRemote(CacheInfo.FaucetNonce.key);
  }

  async getLatestNonce(): Promise<number> {
    if (!this.provider) {
      throw new Error('No provider initialized');
    }

    // v15: fetch nonce directly from the provider
    const accountOnNetwork = await this.provider.getAccount(
      Address.newFromBech32(this.faucetAddress)
    );

    return Number(accountOnNetwork.nonce ?? 0);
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
