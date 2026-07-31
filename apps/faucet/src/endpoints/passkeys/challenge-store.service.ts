import { CacheService } from '@multiversx/sdk-nestjs-cache';
import { BadRequestException, Injectable } from '@nestjs/common';
import { AppConfigService } from '../../config/app-config.service';

export type PasskeyChallengePurpose = 'registration' | 'authentication';

@Injectable()
export class ChallengeStoreService {
  private readonly ttlSeconds: number;

  constructor(
    private readonly cacheService: CacheService,
    private readonly appConfigService: AppConfigService,
  ) {
    this.ttlSeconds = this.appConfigService.config.passkeys.challengeTtlSeconds;
  }

  async storeChallenge(purpose: PasskeyChallengePurpose, challenge: string): Promise<void> {
    await this.cacheService.setRemote(this.getCacheKey(purpose, challenge), true, this.ttlSeconds);
  }

  async consumeChallenge(purpose: PasskeyChallengePurpose, challenge: string): Promise<void> {
    const key = this.getCacheKey(purpose, challenge);
    const exists = await this.cacheService.getRemote<boolean>(key);

    if (!exists) {
      throw new BadRequestException('Invalid or expired passkey challenge');
    }

    await this.cacheService.deleteRemote(key);
  }

  private getCacheKey(purpose: PasskeyChallengePurpose, challenge: string): string {
    return `passkeys:${purpose}:${challenge}`;
  }
}
