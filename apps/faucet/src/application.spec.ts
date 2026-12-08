import { HttpException } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { NestFactory } from '@nestjs/core';
import { Transport, ClientProxyFactory } from '@nestjs/microservices';
import { SwaggerModule } from '@nestjs/swagger';
import {
  ConfigurationLoader,
  LoggerInitializer,
} from '@multiversx/sdk-nestjs-common';
import { CacheModule } from '@multiversx/sdk-nestjs-cache';
import { ApiModule } from '@multiversx/sdk-nestjs-http';
import { LibraryConfig } from '@multiversx/sdk-core/out';
import { AppConfigService } from './config/app-config.service';
import { FaucetController } from './endpoints/faucet/faucet.controller';
import { FaucetSettings } from './endpoints/faucet/entities/faucet.settings';
import { PublicAppModule } from './public.app.module';
import { PrivateAppModule } from './private.app.module';
import {
  CommonConfigService,
  DynamicModuleUtils,
  NetworkConfigService,
  SdkNestjsConfigServiceImpl,
  ApiMetricsService,
  ApiMetricsController,
  HealthCheckController,
  PubSubListenerModule,
  CacheInfo,
  QueryPagination,
} from '@libs/common';
import { PubSubListenerController } from '@libs/common/pubsub/pub.sub.listener.controller';
import { ElasticMetricType } from '@libs/common/metrics/entities/elastic.metric.type';
import { ServicesModule } from '@libs/services';
import * as entities from '@libs/entities';

jest.mock('dotenv', () => ({ config: jest.fn() }));

const common = {
  network: 'custom',
  urls: { api: 'http://127.0.0.1:9999' },
  nativeAuth: {
    acceptedOrigins: ['https://localhost:3005'],
    maxExpirySeconds: 600,
  },
  security: { admins: ['fixture-admin'] },
  redis: { host: '127.0.0.1', port: 6379 },
  keepAliveTimeout: { downstream: 2000 },
  keepAliveAgent: { enabled: true },
};
const faucet = { port: 3001, hrp: 'erd' };

describe('Extras application configuration and endpoints', () => {
  afterEach(() => jest.restoreAllMocks());

  it('loads the real application and common configuration through the SDK loader', () => {
    const loader = jest
      .spyOn(ConfigurationLoader, 'getConfiguration')
      .mockReturnValue({ libs: { common }, apps: { faucet } });
    expect(new AppConfigService().config).toEqual(faucet);
    const config = new CommonConfigService();
    expect(config.config).toEqual(common);
    expect(loader).toHaveBeenCalledWith(
      expect.objectContaining({
        configPath: expect.stringMatching(/config\/config.yaml$/),
        schemaPath: expect.stringMatching(/config\/schema.yaml$/),
      }),
    );
    const sdk = new SdkNestjsConfigServiceImpl(config);
    expect(sdk.getSecurityAdmins()).toEqual(common.security.admins);
    expect(sdk.getJwtSecret()).toBe('');
    expect(sdk.getApiUrl()).toBe(common.urls.api);
    expect(sdk.getNativeAuthMaxExpirySeconds()).toBe(600);
    expect(sdk.getNativeAuthAcceptedOrigins()).toEqual(
      common.nativeAuth.acceptedOrigins,
    );
    for (const [network, chainID] of [
      ['custom', 'T'],
      ['devnet', 'D'],
      ['testnet', 'T'],
      ['mainnet', '1'],
    ]) {
      loader.mockReturnValue({ libs: { common: { network } } });
      expect(new NetworkConfigService().config).toEqual({ chainID });
    }
  });

  it('constructs the SDK HTTP and Redis module options with configured values and defaults', () => {
    const cache = jest.spyOn(CacheModule, 'forRootAsync');
    const api = jest.spyOn(ApiModule, 'forRootAsync');
    DynamicModuleUtils.getCachingModule();
    DynamicModuleUtils.getApiModule();
    const config = { config: common } as unknown as CommonConfigService;
    const cacheOptions = cache.mock.calls[0][0].useFactory(config);
    expect(cacheOptions).toBeDefined();
    expect(api.mock.calls[0][0].useFactory(config)).toMatchObject({
      axiosTimeout: 2000,
      serverTimeout: 2000,
      useKeepAliveAgent: true,
    });
    expect(
      api.mock.calls[0][0].useFactory({
        config: { ...common, keepAliveTimeout: {} },
      }),
    ).toMatchObject({ axiosTimeout: 61000, serverTimeout: 60000 });
    const create = jest
      .spyOn(ClientProxyFactory, 'create')
      .mockReturnValue({} as any);
    const provider = DynamicModuleUtils.getPubSubService() as any;
    provider.useFactory(config);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        transport: Transport.REDIS,
        options: expect.objectContaining(common.redis),
      }),
    );
    expect((create.mock.calls[0][0] as any).options.retryStrategy()).toBe(1000);
    expect(PubSubListenerModule.forRoot().controllers).toContain(
      PubSubListenerController,
    );
    expect(DynamicModuleUtils.getNestJsApiConfigService()).toMatchObject({
      useClass: SdkNestjsConfigServiceImpl,
    });
  });

  it('keeps the cache keys isolated by chain and account and preserves legacy keys', async () => {
    expect(new CacheInfo().ttl).toBe(6);
    expect(CacheInfo.LastProcessedNonce(2).key).toBe('lastProcessedNonce:2');
    expect(CacheInfo.FaucetAddress('account', 'T').key).toBe(
      'faucet:T:account',
    );
    expect(CacheInfo.FaucetAddress('account').key).toBe('faucet:account');
    expect(CacheInfo.FaucetLock('account', 'D').key).toBe(
      'faucetLock:D:account',
    );
    expect(CacheInfo.FaucetLock('account').key).toBe('faucetLock:account');
    expect(CacheInfo.FaucetNonce('account', 'T').key).toBe(
      'faucetNonce:T:account',
    );
    expect(CacheInfo.FaucetNonce('account').key).toBe('faucetNonce:account');
    const cache = { deleteLocal: jest.fn().mockResolvedValue(undefined) };
    await new PubSubListenerController(cache as any).deleteCacheKey([
      'one',
      'two',
    ]);
    expect(cache.deleteLocal.mock.calls).toEqual([['one'], ['two']]);
  });

  it('exposes health, metrics, default pagination and module declarations', async () => {
    expect(new HealthCheckController().getHello()).toBe('hello');
    const metrics = {
      getMetrics: jest.fn().mockResolvedValue('base_metric 1'),
    };
    const a = new ApiMetricsService(metrics as any);
    const b = new ApiMetricsService(metrics as any);
    a.setLastProcessedNonce(2, 123);
    expect(await new ApiMetricsController(b).getMetrics()).toContain(
      'last_processed_nonce{shardId="2"} 123',
    );
    expect(await b.getMetrics()).toContain('base_metric 1');
    expect(new QueryPagination()).toEqual({ from: 0, size: 25 });
    expect(ElasticMetricType.count).toBe('count');
    expect(ServicesModule).toBeDefined();
    expect(entities).toBeDefined();
    expect(new FaucetSettings()).toMatchObject({ address: '', amount: '' });
  });

  it('returns the correct success, unavailable, captcha and cooldown HTTP outcomes', async () => {
    const service = {
      isFaucetEnabled: jest.fn().mockReturnValue(false),
      shouldBypassCaptchaCheck: jest.fn().mockReturnValue(false),
      retrieveFunds: jest.fn().mockResolvedValue(true),
      getCooldownRemainingSeconds: jest.fn().mockResolvedValue(17),
      getSettings: jest.fn().mockReturnValue({ amount: '1' }),
    };
    const controller = new FaucetController(service as any);
    await expect(
      controller.retrieveFunds('account', '127.0.0.1', {}),
    ).rejects.toMatchObject({ status: 404 });
    service.isFaucetEnabled.mockReturnValue(true);
    await expect(
      controller.retrieveFunds('account', '127.0.0.1', {}),
    ).rejects.toMatchObject({ status: 400 });
    expect(service.retrieveFunds).not.toHaveBeenCalled();
    await expect(
      controller.retrieveFunds('account', '127.0.0.1', { captcha: 'fixture' }),
    ).resolves.toEqual({ status: 'success' });
    expect(service.retrieveFunds).toHaveBeenCalledWith(
      'account',
      undefined,
      '127.0.0.1',
      'fixture',
    );
    service.shouldBypassCaptchaCheck.mockReturnValue(true);
    service.retrieveFunds.mockResolvedValue(false);
    try {
      await controller.retrieveFunds('account', '127.0.0.1', {});
      throw new Error('Expected cooldown response');
    } catch (error) {
      expect(error).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus()).toBe(429);
      expect((error as HttpException).getResponse()).toEqual({
        message: 'Funds already received',
        remainingSeconds: 17,
      });
    }
    expect(controller.getFaucetSettings()).toEqual({ amount: '1' });
  });

  it('extracts the authenticated identity and client IP from Nest request metadata', () => {
    const params = Object.values(
      Reflect.getMetadata(
        ROUTE_ARGS_METADATA,
        FaucetController,
        'retrieveFunds',
      ),
    ) as any[];
    const identity = params.find((param) => param.index === 0);
    const ip = params.find((param) => param.index === 1);
    const ctx = (request: object) => ({
      switchToHttp: () => ({ getRequest: () => request }),
    });
    const claims = { address: 'fixture-account' };
    expect(identity.factory('address', ctx({ jwt: claims }))).toBe(
      claims.address,
    );
    expect(identity.factory('address', ctx({ nativeAuth: claims }))).toBe(
      claims.address,
    );
    expect(identity.factory(undefined, ctx({ nativeAuth: claims }))).toEqual(
      claims,
    );
    expect(identity.factory('address', ctx({}))).toBeUndefined();
    expect(ip.factory(undefined, ctx({ clientIp: '127.0.0.1' }))).toBe(
      '127.0.0.1',
    );
  });

  it('bootstraps actual modules with configured CORS, port, Redis and HRP without opening sockets', async () => {
    const port = process.env.PORT;
    const previousHrp = LibraryConfig.DefaultAddressHrp;
    delete process.env.PORT;
    try {
      const publicApp = {
        use: jest.fn(),
        useLogger: jest.fn(),
        enableCors: jest.fn(),
        useGlobalInterceptors: jest.fn(),
        useGlobalPipes: jest.fn(),
        listen: jest.fn().mockResolvedValue(undefined),
        get: jest.fn((token) =>
          token === AppConfigService
            ? { config: faucet }
            : token === CommonConfigService
              ? { config: common }
              : {},
        ),
      };
      const privateApp = { get: jest.fn().mockReturnValue({}) };
      const pubSubApp = {
        get: jest.fn(),
        useLogger: jest.fn(),
        listen: jest.fn().mockResolvedValue(undefined),
      };
      const create = jest
        .spyOn(NestFactory, 'create')
        .mockResolvedValueOnce(publicApp as any)
        .mockResolvedValueOnce(privateApp as any);
      const microservice = jest
        .spyOn(NestFactory, 'createMicroservice')
        .mockResolvedValue(pubSubApp as any);
      jest.spyOn(SwaggerModule, 'createDocument').mockReturnValue({} as any);
      jest.spyOn(SwaggerModule, 'setup').mockImplementation(() => undefined);
      jest
        .spyOn(LoggerInitializer, 'initialize')
        .mockImplementation(() => undefined);
      require('./main');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(create.mock.calls.map((call) => call[0])).toEqual([
        PublicAppModule,
        PrivateAppModule,
      ]);
      expect(publicApp.enableCors).toHaveBeenCalledWith({
        origin: common.nativeAuth.acceptedOrigins,
      });
      expect(publicApp.listen).toHaveBeenCalledWith(3001);
      expect(publicApp.useGlobalInterceptors.mock.calls[0]).toHaveLength(2);
      expect(publicApp.useGlobalPipes).toHaveBeenCalledTimes(1);
      expect(LibraryConfig.DefaultAddressHrp).toBe('erd');
      expect(microservice.mock.calls[0][1]).toMatchObject({
        transport: Transport.REDIS,
        options: common.redis,
      });
      expect(
        (microservice.mock.calls[0][1] as any).options.retryStrategy(),
      ).toBe(1000);
      expect(pubSubApp.listen).toHaveBeenCalledTimes(1);
    } finally {
      if (port === undefined) delete process.env.PORT;
      else process.env.PORT = port;
      LibraryConfig.DefaultAddressHrp = previousHrp;
    }
  });
});
