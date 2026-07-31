import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { PasskeysService } from './passkeys.service';

jest.mock('@simplewebauthn/server', () => ({
  generateAuthenticationOptions: jest.fn(),
  generateRegistrationOptions: jest.fn(),
  verifyAuthenticationResponse: jest.fn(),
  verifyRegistrationResponse: jest.fn(),
}));

describe('PasskeysService', () => {
  const repository = {
    create: jest.fn(),
    findByPassKeyId: jest.fn(),
    updateCounter: jest.fn(),
  };
  const challengeStore = {
    storeChallenge: jest.fn(),
    consumeChallenge: jest.fn(),
  };
  const appConfigService = {
    config: {
      passkeys: {
        rpId: 'localhost',
        rpName: 'MultiversX Wallet',
        origins: ['http://localhost:3000'],
        challengeTtlSeconds: 300,
      },
    },
  };

  let service: PasskeysService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new PasskeysService(repository as any, appConfigService as any, challengeStore as any);
  });

  it('stores registration option challenges server-side', async () => {
    (generateRegistrationOptions as jest.Mock).mockResolvedValue({ challenge: 'registration-challenge' });

    const options = await service.registerOptions();

    expect(options).toEqual({ challenge: 'registration-challenge' });
    expect(challengeStore.storeChallenge).toHaveBeenCalledWith('registration', 'registration-challenge');
  });

  it('stores authentication option challenges server-side', async () => {
    (generateAuthenticationOptions as jest.Mock).mockResolvedValue({ challenge: 'authentication-challenge' });

    const options = await service.authenticationOptions();

    expect(options).toEqual({ challenge: 'authentication-challenge' });
    expect(challengeStore.storeChallenge).toHaveBeenCalledWith('authentication', 'authentication-challenge');
  });

  it('rejects registration from an origin outside the configured allow-list', async () => {
    await expect(service.registerVerify({} as any, 'https://evil.example')).rejects.toThrow(BadRequestException);
    expect(challengeStore.consumeChallenge).not.toHaveBeenCalled();
    expect(verifyRegistrationResponse).not.toHaveBeenCalled();
  });

  it('registers the verified credential returned by SimpleWebAuthn', async () => {
    (verifyRegistrationResponse as jest.Mock).mockResolvedValue({
      verified: true,
      registrationInfo: {
        userVerified: true,
        credentialID: 'credential-id',
        credentialPublicKey: new Uint8Array([1, 2, 3]),
        counter: 7,
      },
    });

    const result = await service.registerVerify({
      challenge: 'challenge',
      registrationResponse: {} as any,
    }, 'http://localhost:3000');

    expect(challengeStore.consumeChallenge).toHaveBeenCalledWith('registration', 'challenge');
    expect(verifyRegistrationResponse).toHaveBeenCalledWith(expect.objectContaining({
      expectedChallenge: 'challenge',
      expectedOrigin: ['http://localhost:3000'],
      expectedRPID: 'localhost',
    }));
    expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({
      passKeyId: 'credential-id',
      publicKey: '010203',
      counter: 7,
    }));
    expect(result).toEqual({
      isVerified: true,
      passKeyId: 'credential-id',
    });
  });

  it('rejects authentication when SimpleWebAuthn returns unverified', async () => {
    repository.findByPassKeyId.mockResolvedValue({
      passKeyId: 'credential-id',
      publicKey: '010203',
      counter: 7,
    });
    (verifyAuthenticationResponse as jest.Mock).mockResolvedValue({
      verified: false,
      authenticationInfo: {
        newCounter: 8,
      },
    });

    await expect(service.authenticationVerify({
      challenge: 'challenge',
      passKeyId: 'credential-id',
      authenticationResponse: {} as any,
    }, 'http://localhost:3000')).rejects.toThrow(BadRequestException);

    expect(repository.updateCounter).not.toHaveBeenCalled();
  });

  it('updates the authenticator counter after verified authentication', async () => {
    repository.findByPassKeyId.mockResolvedValue({
      passKeyId: 'credential-id',
      publicKey: '010203',
      counter: 7,
    });
    (verifyAuthenticationResponse as jest.Mock).mockResolvedValue({
      verified: true,
      authenticationInfo: {
        newCounter: 8,
      },
    });

    const result = await service.authenticationVerify({
      challenge: 'challenge',
      passKeyId: 'credential-id',
      authenticationResponse: {} as any,
    }, 'http://localhost:3000');

    expect(challengeStore.consumeChallenge).toHaveBeenCalledWith('authentication', 'challenge');
    expect(verifyAuthenticationResponse).toHaveBeenCalledWith(expect.objectContaining({
      expectedChallenge: 'challenge',
      expectedOrigin: ['http://localhost:3000'],
      expectedRPID: 'localhost',
      authenticator: {
        credentialID: 'credential-id',
        credentialPublicKey: new Uint8Array([1, 2, 3]),
        counter: 7,
      },
    }));
    expect(repository.updateCounter).toHaveBeenCalledWith('credential-id', 8);
    expect(result).toEqual({ isVerified: true });
  });

  it('returns not found for unknown passkeys', async () => {
    repository.findByPassKeyId.mockResolvedValue(null);

    await expect(service.getPasskeyInfo('missing')).rejects.toThrow(NotFoundException);
  });
});
