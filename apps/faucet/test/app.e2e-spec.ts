import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  Account,
  Message,
  Mnemonic,
  Transaction,
  TransactionComputer,
  UserSecretKey,
  UserVerifier,
} from '@multiversx/sdk-core';
import { NativeAuthClient } from '@multiversx/sdk-native-auth-client';
import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { REDIS_CLIENT_TOKEN } from '@multiversx/sdk-nestjs-redis';
import Redis from 'ioredis';
import * as request from 'supertest';
import { PublicAppModule } from '../src/public.app.module';
import { PrivateAppModule } from '../src/private.app.module';

describe('Faucet application (e2e)', () => {
  let publicApp: INestApplication;
  let privateApp: INestApplication;
  let gateway: Server;
  let apiUrl: string;
  const receivedTransactions: Transaction[] = [];
  const blockHash = 'a'.repeat(64);
  const timestamp = Math.floor(Date.now() / 1000);

  beforeAll(async () => {
    // Use only local fixture endpoints and ephemeral test-only credentials.
    // No real gateway or public-network transaction is used by this suite.
    process.env.NETWORK = 'custom';
    gateway = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      res.setHeader('content-type', 'application/json');
      let result: unknown;
      if (req.method === 'GET' && url.pathname === '/blocks/latest') {
        result = [{ hash: blockHash }];
      } else if (req.method === 'GET' && url.pathname === '/blocks') {
        result = [{ hash: blockHash, timestamp }];
      } else if (
        req.method === 'GET' &&
        url.pathname === `/blocks/${blockHash}`
      ) {
        result = timestamp;
      } else if (req.method === 'GET' && url.pathname === '/network/config') {
        result = {
          code: 'successful',
          data: {
            config: {
              erd_chain_id: 'T',
              erd_gas_per_data_byte: 1500,
              erd_top_up_factor: 1,
              erd_min_gas_limit: 50000,
              erd_min_gas_price: 1000000000,
              erd_extra_gas_limit_guarded_tx: 50000,
              erd_num_shards_without_meta: 3,
              erd_round_duration: 6000,
              erd_rounds_per_epoch: 1200,
              erd_start_time: timestamp,
            },
          },
        };
      } else if (req.method === 'GET' && url.pathname.startsWith('/address/')) {
        result = {
          code: 'successful',
          data: {
            account: {
              address: url.pathname.split('/')[2],
              nonce: 0,
              balance: '10000000000000000000000',
            },
          },
        };
      } else if (
        req.method === 'POST' &&
        url.pathname === '/transaction/send'
      ) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        receivedTransactions.push(
          Transaction.newFromPlainObject(
            JSON.parse(Buffer.concat(chunks).toString()),
          ),
        );
        result = { code: 'successful', data: { txHash: 'b'.repeat(64) } };
      } else {
        res.statusCode = 404;
        result = { error: 'Unexpected test endpoint' };
      }
      res.end(JSON.stringify(result));
    });
    await new Promise<void>((resolve, reject) => {
      gateway.once('error', reject);
      gateway.listen(0, '127.0.0.1', resolve);
    });
    apiUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
    process.env.API_URL = apiUrl;
    process.env.GATEWAY_URL = apiUrl;
    process.env.FAUCET_MNEMONIC = Mnemonic.generate().toString();
    const publicModule = await Test.createTestingModule({
      imports: [PublicAppModule],
    }).compile();
    publicApp = publicModule.createNestApplication();
    await publicApp.init();
    const privateModule = await Test.createTestingModule({
      imports: [PrivateAppModule],
    }).compile();
    privateApp = privateModule.createNestApplication();
    await privateApp.init();
  });

  afterAll(async () => {
    for (const app of [publicApp, privateApp]) {
      if (app) {
        const redis = app.get<Redis>(REDIS_CLIENT_TOKEN, { strict: false });
        await app.close();
        redis.disconnect();
      }
    }
    if (gateway) {
      gateway.closeAllConnections();
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
    }
    delete process.env.FAUCET_MNEMONIC;
  });

  it('serves /hello on the private module', async () => {
    await request
      .default(privateApp.getHttpServer())
      .get('/hello')
      .expect(200)
      .expect('hello');
  });

  it('does not expose the private health route on the public module', async () => {
    await request.default(publicApp.getHttpServer()).get('/hello').expect(404);
  });

  it('serves faucet settings on the public module', async () => {
    const response = await request
      .default(publicApp.getHttpServer())
      .get('/faucet/settings')
      .expect(200);
    expect(response.body.address).toMatch(/^erd1/);
    expect(response.body.amount).toMatch(/^\d+$/);
    expect(typeof response.body.recaptchaBypass).toBe('boolean');
  });

  it('rejects an unauthenticated funding request using the real guard', async () => {
    await request
      .default(publicApp.getHttpServer())
      .post('/faucet')
      .send({})
      .expect(403);
  });

  it('authenticates a synthetic account and sends one signed transaction to a loopback-only gateway', async () => {
    const account = new Account(UserSecretKey.generate());
    const address = account.address.toBech32();
    const origin = 'https://localhost:3005';
    const client = new NativeAuthClient({ origin, apiUrl, expirySeconds: 60 });
    const init = await client.initialize();
    const signature = await account.signMessage(
      new Message({
        data: Buffer.from(address + init),
        address: account.address,
      }),
    );
    const auth = client.getToken(
      address,
      init,
      Buffer.from(signature).toString('hex'),
    );
    const call = () =>
      request
        .default(publicApp.getHttpServer())
        .post('/faucet')
        .set('origin', origin)
        .set('authorization', `Bearer ${auth}`)
        .send({});
    await call().expect(201).expect({ status: 'success' });
    expect(receivedTransactions).toHaveLength(1);
    const tx = receivedTransactions[0];
    expect(tx.receiver.toBech32()).toBe(address);
    expect(
      await UserVerifier.fromAddress(tx.sender).verify(
        new TransactionComputer().computeBytesForVerifying(tx),
        tx.signature,
      ),
    ).toBe(true);
    // The real Redis cooldown must reject a duplicate without a second send.
    await call().expect(429);
    expect(receivedTransactions).toHaveLength(1);
  });
});
