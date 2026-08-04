import { Mnemonic } from '@multiversx/sdk-wallet';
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
    deleteRemote: jest.fn(),
  };

  const buildService = () => {
    const apiConfigService = {
      config: {
        gatewayUrl: 'https://example-gateway.invalid',
        jwtSecret: '',
        hrp: 'erd',
        faucetPrivateKeyMode: 'mnemonic',
        faucetMnemonic: Mnemonic.generate().toString(),
        faucetAmount: '5000000000000000000',
        faucetToken: '',
        faucetCooldownSameAddressInSec: 600,
        faucetRecaptchaBypass: true,
      },
    };
    const apiService = { post: jest.fn() };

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
      ChainID: 'T',
      MinGasLimit: 50000,
      MinGasPrice: 1000000000,
    });
    (service.provider as any).sendTransaction = jest.fn().mockResolvedValue('txhash');
    (service.provider as any).getAccount = jest.fn().mockResolvedValue({
      nonce: nonce++,
      balance: '0',
    });

    return service;
  };

  beforeEach(() => {
    jest.clearAllMocks();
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

  it('only the caller that wins the atomic claim (order === 1) sends funds; the loser is rejected without sending', async () => {
    const service = buildService();
    // Simulates two concurrent requests for the same address: Redis INCR
    // guarantees exactly one caller observes 1.
    cachingService.incrementRemote
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(2);

    const address = 'erd1qyu5wthldzr8wx5c9ucg8kjagg0jfs53s8nr3zpz3hypefsdd8ssycr6th';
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
    (service.provider as any).sendTransaction = jest.fn().mockRejectedValue(sendError);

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
});
