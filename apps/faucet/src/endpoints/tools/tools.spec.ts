import { Address } from '@multiversx/sdk-core';
import { encodeCBOR, CBORType } from '@levischuck/tiny-cbor';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from 'crypto';
import { Pool } from 'pg';
import { ToolsConfig } from './tools.config';
import { ToolsStore } from './tools.store';
import { PasskeysService } from './passkeys.service';
import { MultiSigController, PasskeysController } from './tools.controller';

const origin = 'https://wallet.example.test';
const rpId = 'example.test';
const account = Address.newFromHex(randomBytes(32).toString('hex')).toBech32();
const other = Address.newFromHex(randomBytes(32).toString('hex')).toBech32();
const contract = Address.newFromHex(
  '00000000000000000500' + '01'.repeat(22),
).toBech32();
const db = process.env.TOOLS_TEST_DATABASE_URL;
const env = { ...process.env };
const encode = (value: Uint8Array) => Buffer.from(value).toString('base64url');
const digest = (value: string | Buffer) =>
  createHash('sha256').update(value).digest();

afterEach(() => {
  process.env = { ...env };
});

describe('Tools configuration', () => {
  it('does not enable an unconfigured database', async () => {
    delete process.env.TOOLS_DATABASE_URL;
    const config = new ToolsConfig();
    const store = new ToolsStore(config);
    await store.onModuleInit();
    expect(() => config.networkId()).toThrow('not configured');
    expect(() => config.passkey()).toThrow('not configured');
    await expect(store.listBoards('test', account)).rejects.toThrow(
      'not configured',
    );
    await store.onModuleDestroy();
  });

  it('validates HTTPS and relying party settings', () => {
    process.env.TOOLS_DATABASE_URL = 'postgresql://localhost/tools_test';
    delete process.env.TOOLS_PASSKEY_ORIGIN;
    expect(() => new ToolsConfig()).toThrow('requires NETWORK');
    process.env.NETWORK = 'tools-test';
    process.env.TOOLS_PASSKEY_RP_ID = rpId;
    for (const invalid of [
      'http://wallet.example.test',
      'https://another.test',
      origin + '/path',
    ]) {
      process.env.TOOLS_PASSKEY_ORIGIN = invalid;
      expect(() => new ToolsConfig()).toThrow('exact HTTPS');
    }
    process.env.TOOLS_PASSKEY_ORIGIN = origin;
    const config = new ToolsConfig();
    expect(config.passkey()).toEqual({ origin, rpId });
    expect(() => config.passkey('https://another.test')).toThrow(
      'not configured',
    );
  });
});

(db ? describe : describe.skip)('PostgreSQL Tools integration', () => {
  let store: ToolsStore;
  let passkeys: PasskeysController;
  let boards: MultiSigController;
  let pool: Pool;
  const ip = 'fixture-' + randomUUID();
  const fresh = () => passkeys.challenge(origin, ip);
  const credentials = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const id = randomBytes(32);
  const key = credentials.publicKey.export({ format: 'jwk' });

  const authenticatorData = (flags: number, counter: number) => {
    const data = Buffer.alloc(37);
    digest(rpId).copy(data);
    data[32] = flags;
    data.writeUInt32BE(counter, 33);
    return data;
  };
  const clientData = (type: string, challenge: string, walletOrigin = origin) =>
    Buffer.from(
      JSON.stringify({
        type,
        challenge,
        origin: walletOrigin,
        crossOrigin: false,
      }),
    );
  const registerBody = (challenge: string, walletOrigin = origin) => {
    const size = Buffer.alloc(2);
    size.writeUInt16BE(id.length);
    const cose = encodeCBOR(
      new Map<number, CBORType>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(key.x!, 'base64url')],
        [-3, Buffer.from(key.y!, 'base64url')],
      ]),
    );
    const authData = Buffer.concat([
      authenticatorData(0x45, 0),
      Buffer.alloc(16),
      size,
      id,
      cose,
    ]);
    const attestation = encodeCBOR(
      new Map<string, CBORType>([
        ['fmt', 'none'],
        ['authData', authData],
        ['attStmt', new Map()],
      ]),
    );
    return {
      challenge,
      passKeyId: account,
      registrationResponse: {
        id: encode(id),
        rawId: encode(id),
        type: 'public-key' as const,
        clientExtensionResults: {},
        response: {
          clientDataJSON: encode(
            clientData('webauthn.create', challenge, walletOrigin),
          ),
          attestationObject: encode(attestation),
        },
      },
    };
  };
  const authBody = (
    challenge: string,
    counter: number,
    walletOrigin = origin,
  ) => {
    const client = clientData('webauthn.get', challenge, walletOrigin);
    const data = authenticatorData(0x05, counter);
    const signature = sign(
      'sha256',
      Buffer.concat([data, digest(client)]),
      credentials.privateKey,
    );
    return {
      challenge,
      passKeyId: account,
      authenticationResponse: {
        id: encode(id),
        rawId: encode(id),
        type: 'public-key' as const,
        clientExtensionResults: {},
        response: {
          clientDataJSON: encode(client),
          authenticatorData: encode(data),
          signature: encode(signature),
        },
      },
    };
  };

  beforeAll(async () => {
    const url = new URL(db!);
    expect(['127.0.0.1', 'localhost']).toContain(url.hostname);
    expect(url.pathname).toBe('/tools_test');
    expect(url.search).toBe('');
    pool = new Pool({ connectionString: db });
    process.env.TOOLS_DATABASE_URL = db;
    process.env.NETWORK = 'tools-test';
    process.env.TOOLS_PASSKEY_ORIGIN = origin;
    process.env.TOOLS_PASSKEY_RP_ID = rpId;
    const config = new ToolsConfig();
    store = new ToolsStore(config);
    await store.onModuleInit();
    passkeys = new PasskeysController(new PasskeysService(config, store));
    boards = new MultiSigController(store, config);
  });

  afterAll(async () => {
    await store?.onModuleDestroy();
    await pool?.end();
  });

  it('isolates board records by user and network, with durable idempotent saves', async () => {
    const record = await boards.save(account, contract);
    expect(await boards.save(account, contract)).toEqual(record);
    expect(await boards.list(account)).toEqual([record]);
    expect(await boards.list(other)).toEqual([]);
    expect(await store.listBoards('another-network', account)).toEqual([]);
    await expect(boards.remove(other, record.id)).rejects.toThrow('not found');
    expect(() => boards.save(account, other)).toThrow('Invalid smart contract');
    expect(() => boards.save(account, undefined as unknown as string)).toThrow(
      'Invalid smart contract',
    );
    await expect(boards.remove(account, 0)).rejects.toThrow('Invalid board ID');
    expect(await boards.remove(account, record.id)).toEqual({
      status: 'success',
    });
    expect(await boards.list(account)).toEqual([]);
  });

  it('verifies real P-256 registrations and signatures, rejects replays and wrong origins', async () => {
    const challenge = (await fresh()).challenge;
    expect(await passkeys.register(registerBody(challenge), origin)).toEqual({
      isVerified: true,
    });
    expect(await passkeys.register(registerBody(challenge), origin)).toEqual({
      isVerified: false,
    });
    expect(
      await passkeys.register(registerBody((await fresh()).challenge), origin),
    ).toEqual({ isVerified: false });
    expect(
      await passkeys.register(
        registerBody((await fresh()).challenge, 'https://other.test'),
        origin,
      ),
    ).toEqual({ isVerified: false });
    const body = authBody((await fresh()).challenge, 1);
    const results = await Promise.all([
      passkeys.authenticate(body, origin),
      passkeys.authenticate(body, origin),
    ]);
    expect(results.map((r) => r.isVerified).sort()).toEqual([false, true]);
    expect(
      await passkeys.authenticate(
        authBody((await fresh()).challenge, 1),
        origin,
      ),
    ).toEqual({ isVerified: false });
    expect(
      await passkeys.authenticate(
        { ...authBody((await fresh()).challenge, 2), passKeyId: other },
        origin,
      ),
    ).toEqual({ isVerified: false });
    expect(
      await passkeys.authenticate(
        authBody((await fresh()).challenge, 2, 'https://other.test'),
        origin,
      ),
    ).toEqual({ isVerified: false });
    const second = authBody((await fresh()).challenge, 2);
    expect(await passkeys.authenticate(second, origin)).toEqual({
      isVerified: true,
    });
    expect((await store.readCredential(rpId, encode(id)))?.counter).toBe(2);
    expect(
      await store.readCredential('other.test', encode(id)),
    ).toBeUndefined();
  });

  it('rejects malformed, expired and flooded challenge requests', async () => {
    await expect(passkeys.challenge('https://other.test', ip)).rejects.toThrow(
      'not configured',
    );
    await expect(
      passkeys.register({ challenge: 'malformed', passKeyId: account }, origin),
    ).rejects.toThrow('Invalid passkey');
    await expect(
      passkeys.authenticate(
        { challenge: (await fresh()).challenge, passKeyId: contract },
        origin,
      ),
    ).rejects.toThrow('Invalid account');
    expect(
      await passkeys.register(
        { challenge: (await fresh()).challenge, passKeyId: account },
        origin,
      ),
    ).toEqual({ isVerified: false });
    expect(
      await passkeys.authenticate(
        { challenge: (await fresh()).challenge, passKeyId: account },
        origin,
      ),
    ).toEqual({ isVerified: false });
    const expired = (await fresh()).challenge;
    await pool.query(
      "UPDATE tools_passkey_challenges SET expires_at = now() - interval '1 second' WHERE challenge = $1",
      [expired],
    );
    expect(await passkeys.authenticate(authBody(expired, 3), origin)).toEqual({
      isVerified: false,
    });
    const limited = 'fixture-' + randomUUID();
    await Promise.all(
      Array.from({ length: 20 }, () => passkeys.challenge(origin, limited)),
    );
    await expect(passkeys.challenge(origin, limited)).rejects.toThrow(
      'Too many pending',
    );
  });
});
