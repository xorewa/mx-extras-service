import { BadRequestException } from '@nestjs/common';
import { ChallengeStoreService } from './challenge-store.service';

describe('ChallengeStoreService', () => {
  const cacheService = {
    setRemote: jest.fn(),
    getRemote: jest.fn(),
    deleteRemote: jest.fn(),
  };
  const appConfigService = {
    config: {
      passkeys: {
        challengeTtlSeconds: 300,
      },
    },
  };

  let service: ChallengeStoreService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new ChallengeStoreService(cacheService as any, appConfigService as any);
  });

  it('stores challenges in remote cache with configured TTL', async () => {
    await service.storeChallenge('registration', 'challenge-1');

    expect(cacheService.setRemote).toHaveBeenCalledWith('passkeys:registration:challenge-1', true, 300);
  });

  it('consumes and deletes a valid remote challenge', async () => {
    cacheService.getRemote.mockResolvedValue(true);

    await service.consumeChallenge('authentication', 'challenge-2');

    expect(cacheService.getRemote).toHaveBeenCalledWith('passkeys:authentication:challenge-2');
    expect(cacheService.deleteRemote).toHaveBeenCalledWith('passkeys:authentication:challenge-2');
  });

  it('rejects missing or expired challenges', async () => {
    cacheService.getRemote.mockResolvedValue(undefined);

    await expect(service.consumeChallenge('registration', 'missing')).rejects.toThrow(BadRequestException);
    expect(cacheService.deleteRemote).not.toHaveBeenCalled();
  });
});
