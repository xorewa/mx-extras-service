import { Module } from '@nestjs/common';
import { DynamicModuleUtils } from '@libs/common';
import { FaucetModule } from './faucet/faucet.module';
import { ToolsModule } from './tools/tools.module';

@Module({
  imports: [
    DynamicModuleUtils.getApiModule(),
    DynamicModuleUtils.getCachingModule(),
    FaucetModule,
    ToolsModule,
  ],
  providers: [
    DynamicModuleUtils.getNestJsApiConfigService(),
  ],
})

export class EndpointsModule {}
