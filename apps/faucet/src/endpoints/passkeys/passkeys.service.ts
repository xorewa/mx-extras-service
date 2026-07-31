import { PasskeyAddress } from '@libs/entities';
import { PasskeyAddressRepository } from '@libs/services';
import { OriginLogger } from '@multiversx/sdk-nestjs-common';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/types';
import { AppConfigService } from '../../config/app-config.service';
import { ChallengeStoreService } from './challenge-store.service';
import { PasskeyAuthenticationDto, PasskeyRegistrationDto } from './passkey.dto';

@Injectable()
export class PasskeysService {
  private readonly logger = new OriginLogger(PasskeysService.name);
  private readonly rpId: string;
  private readonly rpName: string;
  private readonly origins: string[];

  constructor(
    private readonly passkeyAddressRepository: PasskeyAddressRepository,
    private readonly appConfigService: AppConfigService,
    private readonly challengeStoreService: ChallengeStoreService,
  ) {
    const passkeysConfig = this.appConfigService.config.passkeys;
    this.rpId = passkeysConfig.rpId;
    this.rpName = passkeysConfig.rpName;
    this.origins = passkeysConfig.origins;

    this.logger.log(`Passkeys initialized for rpId=${this.rpId}, rpName=${this.rpName}`);
  }

  async registerOptions(): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const options = await generateRegistrationOptions({
      rpName: this.rpName,
      rpID: this.rpId,
      userName: `multiversxWallet-${randomUUID()}`,
      attestationType: 'none',
      authenticatorSelection: {
        residentKey: 'required',
        userVerification: 'required',
        authenticatorAttachment: 'platform',
      },
    });

    await this.challengeStoreService.storeChallenge('registration', options.challenge);

    return options;
  }

  async authenticationOptions(): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const options = await generateAuthenticationOptions({
      rpID: this.rpId,
      userVerification: 'required',
    });

    await this.challengeStoreService.storeChallenge('authentication', options.challenge);

    return options;
  }

  async registerVerify(dto: PasskeyRegistrationDto, requestOrigin?: string): Promise<{ isVerified: boolean; passKeyId: string }> {
    this.assertAllowedOrigin(requestOrigin);
    await this.challengeStoreService.consumeChallenge('registration', dto.challenge);

    const verifiedResponse = await verifyRegistrationResponse({
      response: dto.registrationResponse,
      expectedChallenge: dto.challenge,
      expectedOrigin: this.origins,
      expectedRPID: this.rpId,
    });

    if (
      !verifiedResponse.verified ||
      !verifiedResponse.registrationInfo?.userVerified ||
      !verifiedResponse.registrationInfo.credentialID ||
      !verifiedResponse.registrationInfo.credentialPublicKey
    ) {
      throw new BadRequestException('Passkey registration verification failed');
    }

    const passKeyId = verifiedResponse.registrationInfo.credentialID;
    const passkey = new PasskeyAddress();
    passkey.passKeyId = passKeyId;
    passkey.publicKey = Buffer.from(verifiedResponse.registrationInfo.credentialPublicKey).toString('hex');
    passkey.counter = verifiedResponse.registrationInfo.counter;

    await this.passkeyAddressRepository.create(passkey);

    return {
      isVerified: true,
      passKeyId,
    };
  }

  async authenticationVerify(dto: PasskeyAuthenticationDto, requestOrigin?: string): Promise<{ isVerified: boolean }> {
    this.assertAllowedOrigin(requestOrigin);
    await this.challengeStoreService.consumeChallenge('authentication', dto.challenge);

    const passkey = await this.passkeyAddressRepository.findByPassKeyId(dto.passKeyId);

    if (!passkey) {
      throw new NotFoundException('Passkey not found');
    }

    const verifiedResponse = await verifyAuthenticationResponse({
      response: dto.authenticationResponse,
      expectedChallenge: dto.challenge,
      expectedOrigin: this.origins,
      expectedRPID: this.rpId,
      authenticator: {
        credentialID: passkey.passKeyId,
        credentialPublicKey: new Uint8Array(Buffer.from(passkey.publicKey, 'hex')),
        counter: passkey.counter,
      },
    });

    if (!verifiedResponse.verified) {
      throw new BadRequestException('Passkey authentication verification failed');
    }

    await this.passkeyAddressRepository.updateCounter(dto.passKeyId, verifiedResponse.authenticationInfo.newCounter);

    return {
      isVerified: true,
    };
  }

  async getPasskeyInfo(passKeyId: string): Promise<{ passKeyId: string }> {
    const passkey = await this.passkeyAddressRepository.findByPassKeyId(passKeyId);

    if (!passkey) {
      throw new NotFoundException('Passkey not found');
    }

    return {
      passKeyId: passkey.passKeyId,
    };
  }

  private assertAllowedOrigin(requestOrigin?: string): void {
    if (!requestOrigin || !this.origins.includes(requestOrigin.trim())) {
      throw new BadRequestException('Invalid passkey origin');
    }
  }
}
