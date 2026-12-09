import {
  Injectable,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import { ToolsConfig } from './tools.config';

export interface CredentialRecord {
  id: string;
  publicKey: Uint8Array;
  counter: number;
  address: string;
}

export interface BoardRecord {
  id: number;
  address: string;
  contract: string;
}

// Version-one additive migration. All identities are scoped to their RP/network;
// nothing in these tables contains a wallet key or a passkey PRF secret.
export const TOOLS_SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS tools_passkey_challenges (
  challenge TEXT PRIMARY KEY,
  origin TEXT NOT NULL,
  client_key TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS tools_passkey_challenges_expiry ON tools_passkey_challenges(expires_at);
CREATE INDEX IF NOT EXISTS tools_passkey_challenges_client ON tools_passkey_challenges(client_key);
CREATE TABLE IF NOT EXISTS tools_passkey_credentials (
  rp_id TEXT NOT NULL,
  id TEXT NOT NULL,
  public_key BYTEA NOT NULL,
  counter BIGINT NOT NULL CHECK(counter >= 0 AND counter <= 4294967295),
  address TEXT NOT NULL,
  PRIMARY KEY(rp_id, id)
);
CREATE TABLE IF NOT EXISTS tools_multisig_boards (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  network TEXT NOT NULL,
  address TEXT NOT NULL,
  contract TEXT NOT NULL,
  UNIQUE(network, address, contract)
);
`;

@Injectable()
export class ToolsStore implements OnModuleInit, OnModuleDestroy {
  private pool?: Pool;

  constructor(config: ToolsConfig) {
    if (config.databaseUrl) {
      this.pool = new Pool({ connectionString: config.databaseUrl });
    }
  }

  async onModuleInit(): Promise<void> {
    if (this.pool) {
      await this.transaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1)', [1830740312]);
        await client.query(TOOLS_SCHEMA_V1);
      });
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool?.end();
  }

  private connection(): Pool {
    if (!this.pool)
      throw new ServiceUnavailableException('Tools database not configured.');
    return this.pool;
  }

  private async transaction<T>(
    operation: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.connection().connect();
    try {
      await client.query('BEGIN');
      const result = await operation(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async createChallenge(
    challenge: string,
    origin: string,
    clientKey: string,
  ): Promise<void> {
    await this.transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [
        clientKey,
      ]);
      await client.query(
        'DELETE FROM tools_passkey_challenges WHERE expires_at <= now()',
      );
      const { rows } = await client.query(
        'SELECT count(*)::integer AS count FROM tools_passkey_challenges WHERE client_key = $1',
        [clientKey],
      );
      if (rows[0].count >= 20) {
        throw new HttpException(
          'Too many pending passkey challenges.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      await client.query(
        "INSERT INTO tools_passkey_challenges(challenge, origin, client_key, expires_at) VALUES($1, $2, $3, now() + interval '2 minutes')",
        [challenge, origin, clientKey],
      );
    });
  }

  async consumeChallenge(challenge: string, origin: string): Promise<boolean> {
    const result = await this.connection().query(
      'DELETE FROM tools_passkey_challenges WHERE challenge = $1 AND origin = $2 AND expires_at > now() RETURNING challenge',
      [challenge, origin],
    );
    return result.rowCount === 1;
  }

  async registerCredential(
    rpId: string,
    record: CredentialRecord,
  ): Promise<boolean> {
    const result = await this.connection().query(
      'INSERT INTO tools_passkey_credentials(rp_id, id, public_key, counter, address) VALUES($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING',
      [
        rpId,
        record.id,
        Buffer.from(record.publicKey),
        record.counter,
        record.address,
      ],
    );
    return result.rowCount === 1;
  }

  async readCredential(
    rpId: string,
    id: string,
  ): Promise<CredentialRecord | undefined> {
    const { rows } = await this.connection().query(
      'SELECT id, public_key, counter, address FROM tools_passkey_credentials WHERE rp_id = $1 AND id = $2',
      [rpId, id],
    );
    const row = rows[0];
    if (!row) return undefined;
    return {
      id: row.id,
      publicKey: new Uint8Array(row.public_key),
      counter: Number(row.counter),
      address: row.address,
    };
  }

  async updateCounter(
    rpId: string,
    id: string,
    previous: number,
    next: number,
  ): Promise<boolean> {
    const result = await this.connection().query(
      'UPDATE tools_passkey_credentials SET counter = $4 WHERE rp_id = $1 AND id = $2 AND counter = $3',
      [rpId, id, previous, next],
    );
    return result.rowCount === 1;
  }

  async listBoards(network: string, address: string): Promise<BoardRecord[]> {
    const { rows } = await this.connection().query<BoardRecord>(
      'SELECT id, address, contract FROM tools_multisig_boards WHERE network = $1 AND address = $2 ORDER BY id',
      [network, address],
    );
    return rows;
  }

  async saveBoard(
    network: string,
    address: string,
    contract: string,
  ): Promise<BoardRecord> {
    const { rows } = await this.connection().query<BoardRecord>(
      'INSERT INTO tools_multisig_boards(network, address, contract) VALUES($1, $2, $3) ON CONFLICT(network, address, contract) DO UPDATE SET contract = EXCLUDED.contract RETURNING id, address, contract',
      [network, address, contract],
    );
    return rows[0];
  }

  async removeBoard(
    network: string,
    address: string,
    id: number,
  ): Promise<boolean> {
    const result = await this.connection().query(
      'DELETE FROM tools_multisig_boards WHERE network = $1 AND address = $2 AND id = $3',
      [network, address, id],
    );
    return result.rowCount === 1;
  }
}
