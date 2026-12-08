import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ServiceUnavailableException } from '@nestjs/common';
import {
  ErrNetworkProvider,
  Mnemonic,
  Transaction,
  TransactionComputer,
  UserVerifier,
  UserPem,
  UserSigner,
} from '@multiversx/sdk-core';
import { FaucetService } from './faucet.service';

// Exercises the real FaucetService.retrieveFunds() -- only the CacheService
// (Redis) and ProxyNetworkProvider (chain RPC) boundaries are mocked, so
// these tests prove the actual claim/send/release ordering that closes the
// concurrent-request race described in the audit, not a re-implementation
// of it. A freshly generated mnemonic is used to construct a real signer
// (needed because the constructor derives `faucetAddress` from it) -- never
// a hardcoded key.
describe('FaucetService.retrieveFunds (cooldown lock)', () => {
  const cachingService = {
    get: jest.fn(),
    set: jest.fn(),
    incrementRemote: jest.fn(),
    setTtlRemote: jest.fn(),
    decrementRemote: jest.fn(),
    deleteRemote: jest.fn(),
  };

  const apiService = { post: jest.fn() };
  const recipient =
    'erd1qyu5wthldzr8wx5c9ucg8kjagg0jfs53s8nr3zpz3hypefsdd8ssycr6th';
  const buildService = (
    faucetToken = '',
    faucetTokenAmount = '',
    overrides = {},
  ) => {
    const apiConfigService = {
      config: {
        gatewayUrl: 'https://example-gateway.invalid',
        jwtSecret: '',
        hrp: 'erd',
        faucetPrivateKeyMode: 'mnemonic',
        faucetMnemonic: Mnemonic.generate().toString(),
        faucetAmount: '5000000000000000000',
        faucetToken,
        faucetTokenAmount,
        faucetCooldownSameAddressInSec: 600,
        faucetRecaptchaBypass: true,
        ...overrides,
      },
    };

    const service = new FaucetService(
      cachingService as any,
      apiConfigService as any,
      apiService as any,
    );

    // Replace the real ProxyNetworkProvider's network-hitting methods with
    // in-memory fakes -- everything else on FaucetService (signer, address
    // derivation, the lock/send/release logic under test) stays real.
    let nonce = 0;
    (service.provider as any).getNetworkConfig = jest.fn().mockResolvedValue({
      chainID: 'T',
      minGasLimit: BigInt(50000),
      minGasPrice: BigInt(1000000000),
    });
    (service.provider as any).sendTransaction = jest
      .fn()
      .mockResolvedValue('txhash');
    (service.provider as any).getAccount = jest.fn().mockResolvedValue({
      nonce: BigInt(nonce++),
      balance: BigInt(0),
    });

    return service;
  };

  beforeEach(() => {
    jest.resetAllMocks();
    cachingService.incrementRemote.mockResolvedValue(1);
  });

  // cachingService.set is also used by the unrelated nonce-caching path
  // (getNonce()), so assertions about the cooldown write specifically must
  // filter for its key shape (`faucet:...`, from CacheInfo.FaucetAddress)
  // rather than counting every `set` call.
  const cooldownWriteCalls = () =>
    cachingService.set.mock.calls.filter(([key]: [string]) =>
      key.startsWith('faucet:'),
    );

  it('does not touch the network provider at all when the cooldown slot is already claimed', async () => {
    const service = buildService();
    cachingService.incrementRemote.mockResolvedValue(2); // someone else already holds the slot

    const result = await service.retrieveFunds(
      'erd1qyu5wthldzr8wx5c9ucg8kjagg0jfs53s8nr3zpz3hypefsdd8ssycr6th',
      undefined,
      '127.0.0.1',
      '',
    );

    expect(result).toBe(false);
    expect(service.provider?.sendTransaction).not.toHaveBeenCalled();
    expect(cachingService.set).not.toHaveBeenCalled();
  });

  // Regression test for a sliding-expiration bug: incrementRemote(key, ttl)
  // used to be called with cooldownTtlSeconds on every attempt, including
  // rejected retries. RedisCacheService.increment() runs EXPIRE on every
  // call it's given a ttl for, not just the one that creates the key -- so
  // an address that kept retrying while already locked out would keep
  // resetting its own cooldown window, potentially never seeing it expire.
  // The fix moves the TTL write to a separate setTtlRemote() call, gated on
  // claimOrder === 1, so only the request that actually creates the lock
  // sets its expiry.
  it('does not refresh the cooldown lock TTL on a rejected (already-claimed) retry', async () => {
    const service = buildService();
    cachingService.incrementRemote.mockResolvedValue(2); // already locked

    await service.retrieveFunds(
      'erd1qyu5wthldzr8wx5c9ucg8kjagg0jfs53s8nr3zpz3hypefsdd8ssycr6th',
      undefined,
      '127.0.0.1',
      '',
    );

    expect(cachingService.incrementRemote).toHaveBeenCalledWith(
      expect.stringContaining('faucetLock:'),
    );
    expect(cachingService.setTtlRemote).not.toHaveBeenCalled();
  });

  it('sets the cooldown lock TTL exactly once, only for the request that creates it', async () => {
    const service = buildService();
    cachingService.incrementRemote.mockResolvedValue(1); // first/winning claim

    await service.retrieveFunds(
      'erd1qyu5wthldzr8wx5c9ucg8kjagg0jfs53s8nr3zpz3hypefsdd8ssycr6th',
      undefined,
      '127.0.0.1',
      '',
    );

    expect(cachingService.setTtlRemote).toHaveBeenCalledTimes(1);
    expect(cachingService.setTtlRemote).toHaveBeenCalledWith(
      expect.stringContaining('faucetLock:'),
      600,
    );
  });

  it('only the caller that wins the atomic claim (order === 1) sends funds; the loser is rejected without sending', async () => {
    const service = buildService();
    // Simulates two concurrent requests for the same address: Redis INCR
    // guarantees exactly one caller observes 1.
    cachingService.incrementRemote
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(2);

    const address =
      'erd1qyu5wthldzr8wx5c9ucg8kjagg0jfs53s8nr3zpz3hypefsdd8ssycr6th';
    const [first, second] = await Promise.all([
      service.retrieveFunds(address, undefined, '127.0.0.1', ''),
      service.retrieveFunds(address, undefined, '127.0.0.1', ''),
    ]);

    const results = [first, second].sort();
    expect(results).toEqual([false, true]);
    expect(service.provider?.sendTransaction).toHaveBeenCalledTimes(1);
    // The winner's cooldown-expiry write for display purposes still happens
    // exactly once, matching the pre-existing getCooldownRemainingSeconds
    // contract.
    expect(cooldownWriteCalls()).toHaveLength(1);
  });

  it('preserves the pre-existing self-faucet-address bypass (no lock claimed or checked)', async () => {
    const service = buildService();

    await service.retrieveFunds(
      service.faucetAddress,
      undefined,
      '127.0.0.1',
      '',
    );

    expect(cachingService.incrementRemote).not.toHaveBeenCalled();
    expect(service.provider?.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it('releases the claimed lock if sending fails, and still surfaces the original error', async () => {
    const service = buildService();
    cachingService.incrementRemote.mockResolvedValue(1);
    const sendError = new Error('network provider unreachable');
    (service.provider as any).sendTransaction = jest
      .fn()
      .mockRejectedValue(sendError);

    await expect(
      service.retrieveFunds(
        'erd1qyu5wthldzr8wx5c9ucg8kjagg0jfs53s8nr3zpz3hypefsdd8ssycr6th',
        undefined,
        '127.0.0.1',
        '',
      ),
    ).rejects.toThrow(sendError);

    expect(cachingService.deleteRemote).toHaveBeenCalledTimes(1);
    // The failed send must never have recorded a cooldown for the caller.
    expect(cooldownWriteCalls()).toHaveLength(0);
  });

  it('reports the faucet running out of funds as a clear, user-facing 503 instead of a raw 500', async () => {
    const service = buildService();
    cachingService.incrementRemote.mockResolvedValue(1);
    // Real ErrNetworkProvider, shaped exactly like what
    // ProxyNetworkProvider.handleApiError throws for a real gateway
    // rejection -- not a generic mocked Error.
    const insufficientFundsError = new ErrNetworkProvider(
      'transaction/send',
      'transaction generation failed: insufficient funds for address erd1qyu5wthldzr8wx5c9ucg8kjagg0jfs53s8nr3zpz3hypefsdd8ssycr6th',
    );
    (service.provider as any).sendTransaction = jest
      .fn()
      .mockRejectedValue(insufficientFundsError);

    const call = service.retrieveFunds(
      'erd1qyu5wthldzr8wx5c9ucg8kjagg0jfs53s8nr3zpz3hypefsdd8ssycr6th',
      undefined,
      '127.0.0.1',
      '',
    );

    await expect(call).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(call).rejects.toThrow(
      'The faucet is temporarily out of funds. Please try again later.',
    );
    // The lock must still be released so a legitimate retry later isn't
    // blocked by this failed attempt.
    expect(cachingService.deleteRemote).toHaveBeenCalledTimes(1);
    // Regression test: the nonce this attempt drew from the shared cached
    // counter must be given back on failure. Without this, the counter
    // drifts permanently ahead of the real on-chain nonce with every failed
    // send -- confirmed live in this exact deployment, where it reached 14
    // while the faucet account's real nonce was still 0, silently breaking
    // every subsequent send until the counter was manually reset.
    expect(cachingService.decrementRemote).toHaveBeenCalledTimes(1);
  });

  it('does not reclassify other ErrNetworkProvider failures as out-of-funds', async () => {
    const service = buildService();
    cachingService.incrementRemote.mockResolvedValue(1);
    const otherGatewayError = new ErrNetworkProvider(
      'transaction/send',
      'transaction generation failed: nonce too low',
    );
    (service.provider as any).sendTransaction = jest
      .fn()
      .mockRejectedValue(otherGatewayError);

    await expect(
      service.retrieveFunds(
        'erd1qyu5wthldzr8wx5c9ucg8kjagg0jfs53s8nr3zpz3hypefsdd8ssycr6th',
        undefined,
        '127.0.0.1',
        '',
      ),
    ).rejects.toBe(otherGatewayError);
  });

  it('preserves exact EGLD transfer fields and verifies the SDK 16 signature', async () => {
    const service = buildService();
    cachingService.incrementRemote.mockResolvedValue(1);
    const recipient =
      'erd1qyu5wthldzr8wx5c9ucg8kjagg0jfs53s8nr3zpz3hypefsdd8ssycr6th';
    await service.retrieveFunds(recipient, 7, '127.0.0.1', '');
    const transaction = (service.provider?.sendTransaction as jest.Mock).mock
      .calls[0][0] as Transaction;
    expect(transaction.nonce).toBe(BigInt(7));
    expect(transaction.value).toBe(BigInt('5000000000000000000'));
    expect(transaction.gasLimit).toBe(BigInt(50000));
    expect(transaction.gasPrice).toBe(BigInt(1000000000));
    expect(transaction.chainID).toBe('T');
    expect(transaction.sender.toBech32()).toBe(service.faucetAddress);
    expect(transaction.receiver.toBech32()).toBe(recipient);
    expect(
      await UserVerifier.fromAddress(transaction.sender).verify(
        new TransactionComputer().computeBytesForVerifying(transaction),
        transaction.signature,
      ),
    ).toBe(true);
  });

  it.each([
    ['TOK-abcdef', false],
    ['TOK-abcdef-01', true],
  ])(
    'preserves token transfer destination and payload for %s',
    async (token, nft) => {
      const service = buildService(token, '2');
      const recipient =
        'erd1qyu5wthldzr8wx5c9ucg8kjagg0jfs53s8nr3zpz3hypefsdd8ssycr6th';
      cachingService.incrementRemote
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(2);
      cachingService.get.mockResolvedValue(0);
      await service.retrieveFunds(recipient, undefined, '127.0.0.1', '');
      const transactions = (
        service.provider?.sendTransaction as jest.Mock
      ).mock.calls.map(([tx]) => tx as Transaction);
      expect(transactions).toHaveLength(2);
      expect(transactions.map((tx) => tx.nonce)).toEqual([
        BigInt(1),
        BigInt(2),
      ]);
      const transfer = transactions[1];
      const identifier = Buffer.from('TOK-abcdef').toString('hex');
      expect(Buffer.from(transfer.data).toString()).toBe(
        nft
          ? `ESDTNFTTransfer@${identifier}@01@02@${transactions[0].receiver.toHex()}`
          : `ESDTTransfer@${identifier}@02`,
      );
      expect(transfer.receiver.toBech32()).toBe(
        nft ? service.faucetAddress : recipient,
      );
      expect(transfer.gasLimit).toBe(BigInt(500000));
      expect(
        await UserVerifier.fromAddress(transfer.sender).verify(
          new TransactionComputer().computeBytesForVerifying(transfer),
          transfer.signature,
        ),
      ).toBe(true);
    },
  );

  it('rejects a network nonce that cannot be represented safely by the existing cache contract', async () => {
    const service = buildService();
    (service.provider?.getAccount as jest.Mock).mockResolvedValue({
      nonce: BigInt(Number.MAX_SAFE_INTEGER) + BigInt(1),
    });
    await expect(service.getLatestNonce()).rejects.toThrow(
      'cannot be represented safely',
    );
  });

  it('derives the configured PEM account and default HRP', () => {
    const key = Mnemonic.generate().deriveKey();
    const address = new UserSigner(key).getAddress('erd');
    const dir = mkdtempSync(join(tmpdir(), 'faucet-test-'));
    try {
      const path = join(dir, 'account.pem');
      writeFileSync(path, new UserPem(address.toBech32(), key).toText(), {
        mode: 0o600,
      });
      const service = buildService('', '', {
        faucetPrivateKeyMode: 'pem',
        faucetPemPath: path,
        hrp: undefined,
      });
      expect(service.faucetAddress).toBe(address.toBech32());
      expect(service.isFaucetEnabled()).toBe(true);
      expect(service.getSettings()).toEqual({
        address: address.toBech32(),
        amount: '5000000000000000000',
        token: undefined,
        tokenAmount: undefined,
        recaptchaBypass: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['enabled', false, 'Faucet not enabled'],
    ['signer', undefined, 'No signer initialized'],
    ['provider', undefined, 'No provider initialized'],
  ])(
    'rejects an unavailable %s before claiming cooldown',
    async (field, value, message) => {
      const service = buildService();
      Object.assign(service, { [field as string]: value });
      await expect(
        service.retrieveFunds(recipient, undefined, '127.0.0.1', ''),
      ).rejects.toThrow(message as string);
      expect(cachingService.incrementRemote).not.toHaveBeenCalled();
    },
  );

  it('rejects an invalid recipient and unavailable network configuration', async () => {
    const service = buildService();
    await expect(
      service.retrieveFunds('invalid-address', undefined, '127.0.0.1', ''),
    ).rejects.toThrow('Invalid bech32 address');
    (service.provider?.getNetworkConfig as jest.Mock).mockResolvedValue(
      undefined,
    );
    await expect(
      service.retrieveFunds(recipient, undefined, '127.0.0.1', ''),
    ).rejects.toThrow('Network config could not be fetched');
    expect(service.provider?.sendTransaction).not.toHaveBeenCalled();
    expect(cachingService.incrementRemote).not.toHaveBeenCalled();
  });

  it.each([false, undefined, null])(
    'rejects unsuccessful captcha verification (%s)',
    async (success) => {
      const service = buildService('', '', { faucetRecaptchaBypass: false });
      apiService.post.mockResolvedValue({ data: { success } });
      await expect(
        service.retrieveFunds(
          recipient,
          undefined,
          '127.0.0.1',
          'fixture-response',
        ),
      ).rejects.toThrow('Failed captcha check');
      expect(cachingService.incrementRemote).not.toHaveBeenCalled();
      expect(service.provider?.sendTransaction).not.toHaveBeenCalled();
    },
  );

  it('rejects failed captcha service requests, then accepts successful verification', async () => {
    const service = buildService('TOK-abcdef-01', '16', {
      faucetRecaptchaBypass: false,
    });
    apiService.post
      .mockRejectedValueOnce(new Error('offline fixture'))
      .mockResolvedValueOnce({ data: { success: true } });
    await expect(
      service.retrieveFunds(
        recipient,
        undefined,
        '127.0.0.1',
        'fixture-response',
      ),
    ).rejects.toThrow('Failed captcha check');
    await expect(
      service.retrieveFunds(recipient, 7, '127.0.0.1', 'fixture-response'),
    ).resolves.toBe(true);
    expect(service.provider?.sendTransaction).toHaveBeenCalledTimes(1);
    expect(service.getSettings()).toMatchObject({
      token: 'TOK-abcdef',
      tokenAmount: '16',
      recaptchaBypass: false,
    });
  });

  it('computes the remaining cooldown in whole seconds and handles missing or expired entries', async () => {
    const service = buildService();
    const now = jest.spyOn(Date, 'now').mockReturnValue(100000);
    try {
      for (const [cached, expected] of [
        [undefined, 0],
        ['invalid', 0],
        [99000, 0],
        ['101001', 2],
      ]) {
        cachingService.get.mockResolvedValue(cached);
        await expect(
          service.getCooldownRemainingSeconds(recipient),
        ).resolves.toBe(expected);
      }
      expect(service.provider?.getNetworkConfig).toHaveBeenCalledTimes(1);
    } finally {
      now.mockRestore();
    }
  });

  it('preserves the original send failure even if cache cleanup fails', async () => {
    const service = buildService();
    const original = new Error('original failure');
    (service.provider?.sendTransaction as jest.Mock).mockRejectedValue(
      original,
    );
    cachingService.decrementRemote.mockRejectedValue(
      new Error('cache unavailable'),
    );
    cachingService.deleteRemote.mockRejectedValue(
      new Error('cache unavailable'),
    );
    await expect(
      service.retrieveFunds(recipient, undefined, '127.0.0.1', ''),
    ).rejects.toBe(original);
    expect(cachingService.decrementRemote).toHaveBeenCalledTimes(1);
    expect(cachingService.deleteRemote).toHaveBeenCalledTimes(1);
  });

  it('does not roll back explicitly supplied nonces', async () => {
    const service = buildService();
    const original = new Error('original failure');
    (service.provider?.sendTransaction as jest.Mock).mockRejectedValue(
      original,
    );
    await expect(
      service.retrieveFunds(recipient, 9, '127.0.0.1', ''),
    ).rejects.toBe(original);
    expect(cachingService.decrementRemote).not.toHaveBeenCalled();
    expect(cachingService.deleteRemote).toHaveBeenCalledTimes(1);
  });

  it('uses an existing chain-scoped cached nonce and preserves the exact amount', async () => {
    const service = buildService('TOK-abcdef', '16');
    cachingService.get.mockResolvedValue(8);
    cachingService.incrementRemote
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(9)
      .mockResolvedValueOnce(10);
    await service.retrieveFunds(recipient, undefined, '127.0.0.1', '');
    const transactions = (
      service.provider?.sendTransaction as jest.Mock
    ).mock.calls.map(([tx]) => tx as Transaction);
    expect(transactions.map((tx) => tx.nonce)).toEqual([BigInt(9), BigInt(10)]);
    expect(Buffer.from(transactions[1].data).toString()).toBe(
      'ESDTTransfer@544f4b2d616263646566@10',
    );
    expect(service.provider?.getAccount).not.toHaveBeenCalled();
  });

  it('requires an initialized account and provider for nonce retrieval', async () => {
    const service = buildService();
    service.faucetAccount = undefined;
    await expect(service.getLatestNonce()).rejects.toThrow(
      'No faucet account initialized',
    );
    const another = buildService();
    another.provider = undefined;
    await expect(another.getLatestNonce()).rejects.toThrow(
      'No provider initialized',
    );
  });
});
