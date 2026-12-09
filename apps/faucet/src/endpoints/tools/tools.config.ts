import {
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';

@Injectable()
export class ToolsConfig {
  readonly databaseUrl = process.env.TOOLS_DATABASE_URL;
  readonly origin = process.env.TOOLS_PASSKEY_ORIGIN;
  readonly rpId = process.env.TOOLS_PASSKEY_RP_ID;
  readonly network = process.env.NETWORK;

  constructor() {
    if (!this.databaseUrl) return;
    if (!this.network || !this.origin || !this.rpId) {
      throw new Error(
        'Tools API requires NETWORK, TOOLS_PASSKEY_ORIGIN and TOOLS_PASSKEY_RP_ID.',
      );
    }
    const url = new URL(this.origin);
    if (
      url.protocol !== 'https:' ||
      url.origin !== this.origin ||
      !(url.hostname === this.rpId || url.hostname.endsWith('.' + this.rpId))
    ) {
      throw new Error(
        'Tools API requires an exact HTTPS wallet origin and matching relying party ID.',
      );
    }
  }

  passkey(requestOrigin?: string): { origin: string; rpId: string } {
    if (!this.databaseUrl || !this.origin || !this.rpId) {
      throw new ServiceUnavailableException('Passkey service not configured.');
    }
    if (requestOrigin && requestOrigin !== this.origin) {
      throw new ForbiddenException('Wallet origin is not configured.');
    }
    return { origin: this.origin, rpId: this.rpId };
  }

  networkId(): string {
    if (!this.databaseUrl || !this.network) {
      throw new ServiceUnavailableException('Tools API not configured.');
    }
    return this.network;
  }
}
