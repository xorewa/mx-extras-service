import { Module } from '@nestjs/common';
import { NativeAuthGuard } from '@multiversx/sdk-nestjs-auth';
import { CacheModule } from '@multiversx/sdk-nestjs-cache';
import { CommonConfigModule, DynamicModuleUtils } from '@libs/common';
import { ToolsStore } from './tools.store';
import { ToolsConfig } from './tools.config';
import { PasskeysService } from './passkeys.service';
import { MultiSigController, PasskeysController } from './tools.controller';

@Module({
  imports: [CacheModule, CommonConfigModule],
  providers: [
    DynamicModuleUtils.getNestJsApiConfigService(),
    NativeAuthGuard,
    ToolsConfig,
    ToolsStore,
    PasskeysService,
  ],
  controllers: [MultiSigController, PasskeysController],
})
export class ToolsModule {}
