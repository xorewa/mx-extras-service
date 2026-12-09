import { BadRequestException, Injectable } from '@nestjs/common';
import { Address } from '@multiversx/sdk-core';
import {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { createHash, randomBytes } from 'crypto';
import { ToolsConfig } from './tools.config';
import { ToolsStore } from './tools.store';

interface PasskeyRequest {
  challenge: string;
  passKeyId: string;
  registrationResponse?: RegistrationResponseJSON;
  authenticationResponse?: AuthenticationResponseJSON;
}

const isEncodedId = (id: unknown): id is string =>
  typeof id === 'string' &&
  id.length > 0 &&
  id.length <= 2048 &&
  /^[A-Za-z0-9_-]+$/.test(id);

@Injectable()
export class PasskeysService {
  constructor(
    private readonly config: ToolsConfig,
    private readonly store: ToolsStore,
  ) {}

  async challenge(
    origin: string | undefined,
    ip: string,
  ): Promise<{ challenge: string }> {
    const settings = this.config.passkey(origin);
    const challenge = randomBytes(32).toString('base64url');
    const clientKey = createHash('sha256').update(ip).digest('hex');
    await this.store.createChallenge(challenge, settings.origin, clientKey);
    return { challenge };
  }

  private validate(body: PasskeyRequest): string {
    if (
      !body ||
      typeof body.challenge !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(body.challenge) ||
      typeof body.passKeyId !== 'string'
    ) {
      throw new BadRequestException('Invalid passkey verification request.');
    }
    try {
      const address = Address.newFromBech32(body.passKeyId);
      if (
        address.equals(Address.Zero()) ||
        address.isSmartContract() ||
        address.toBech32() !== body.passKeyId ||
        address.getHrp() !== Address.Zero().getHrp()
      ) {
        throw new Error('Invalid account');
      }
      return address.toBech32();
    } catch {
      throw new BadRequestException('Invalid account address.');
    }
  }

  async register(
    body: PasskeyRequest,
    requestOrigin?: string,
  ): Promise<{ isVerified: boolean }> {
    const settings = this.config.passkey(requestOrigin);
    const address = this.validate(body);
    const response = body.registrationResponse;
    if (!response || !isEncodedId(response.id)) return { isVerified: false };
    if (!(await this.store.consumeChallenge(body.challenge, settings.origin)))
      return { isVerified: false };

    // The SDK deliberately strips the PRF extension results before posting.
    // Verify only the standard WebAuthn public response, never store raw
    // assertions or allow them to stand in for blockchain Native Auth.
    let result: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
    try {
      result = await verifyRegistrationResponse({
        response,
        expectedChallenge: body.challenge,
        expectedOrigin: settings.origin,
        expectedRPID: settings.rpId,
        requireUserVerification: true,
        requireUserPresence: true,
        supportedAlgorithmIDs: [-7, -257],
      });
    } catch {
      return { isVerified: false };
    }
    if (!result.verified || !result.registrationInfo)
      return { isVerified: false };
    const credential = result.registrationInfo.credential;
    return {
      isVerified: await this.store.registerCredential(settings.rpId, {
        id: credential.id,
        publicKey: new Uint8Array(credential.publicKey),
        counter: credential.counter,
        address,
      }),
    };
  }

  async authenticate(
    body: PasskeyRequest,
    requestOrigin?: string,
  ): Promise<{ isVerified: boolean }> {
    const settings = this.config.passkey(requestOrigin);
    const address = this.validate(body);
    const response = body.authenticationResponse;
    if (!response || !isEncodedId(response.id)) return { isVerified: false };
    if (!(await this.store.consumeChallenge(body.challenge, settings.origin)))
      return { isVerified: false };
    const credential = await this.store.readCredential(
      settings.rpId,
      response.id,
    );
    if (!credential || credential.address !== address)
      return { isVerified: false };
    let result: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
    try {
      result = await verifyAuthenticationResponse({
        response,
        expectedChallenge: body.challenge,
        expectedOrigin: settings.origin,
        expectedRPID: settings.rpId,
        requireUserVerification: true,
        credential: {
          id: credential.id,
          publicKey: new Uint8Array(credential.publicKey),
          counter: credential.counter,
        },
      });
    } catch {
      return { isVerified: false };
    }
    if (!result.verified) return { isVerified: false };
    return {
      isVerified: await this.store.updateCounter(
        settings.rpId,
        credential.id,
        credential.counter,
        result.authenticationInfo.newCounter,
      ),
    };
  }
}
