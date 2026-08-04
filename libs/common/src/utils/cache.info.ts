import { Constants } from "@multiversx/sdk-nestjs-common";

export class CacheInfo {
  key: string = "";
  ttl: number = Constants.oneSecond() * 6;

  static LastProcessedNonce(shardId: number): CacheInfo {
    return {
      key: `lastProcessedNonce:${shardId}`,
      ttl: Constants.oneMonth(),
    };
  }

  static Examples: CacheInfo = {
    key: "examples",
    ttl: Constants.oneHour(),
  };

  // Cooldown keys are scoped by chain so multiple faucet extras instances that
  // share one Redis (e.g. devnet + ldevnet on :6379) don't collide: a request
  // on one network must not block or mis-report the same address on another.
  static FaucetAddress(address: string, chainId?: string): CacheInfo {
    return {
      key: chainId ? `faucet:${chainId}:${address}` : `faucet:${address}`,
      ttl: Constants.oneHour(),
    };
  }

  // Separate from FaucetAddress above -- this key exists purely as an atomic
  // mutex (claimed via CacheService.incrementRemote, i.e. Redis INCR) to
  // close the race between checking an address's cooldown and recording it.
  // It is never read for display; FaucetAddress still holds the human
  // readable cooldown-expiry timestamp getCooldownRemainingSeconds() uses.
  static FaucetLock(address: string, chainId?: string): CacheInfo {
    return {
      key: chainId ? `faucetLock:${chainId}:${address}` : `faucetLock:${address}`,
      ttl: Constants.oneHour(),
    };
  }

  // Scoped by the faucet's own sending address (and chain, matching
  // FaucetAddress above) so rotating the faucet mnemonic can't inherit a
  // stale nonce cached for the previous sending address — that mismatch
  // caused real sends to be rejected as "veryHighNonceInTx".
  static FaucetNonce(faucetAddress: string, chainId?: string): CacheInfo {
    return {
      key: chainId
        ? `faucetNonce:${chainId}:${faucetAddress}`
        : `faucetNonce:${faucetAddress}`,
      ttl: Constants.oneMonth(),
    };
  }
}
