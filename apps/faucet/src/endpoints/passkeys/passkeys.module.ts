import { PasskeyAddress, PasskeyAddressSchema } from '@libs/entities';
import { PasskeyAddressRepository } from '@libs/services';
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { CommonConfigModule, CommonConfigService } from '@libs/common';
import { AppConfigModule } from '../../config/app-config.module';
import { ChallengeStoreService } from './challenge-store.service';
import { PasskeysController } from './passkeys.controller';
import { PasskeysService } from './passkeys.service';

@Module({
  imports: [
    AppConfigModule,
    MongooseModule.forRootAsync({
      imports: [CommonConfigModule],
      useFactory: (configService: CommonConfigService) => ({
        uri: `mongodb://${configService.config.database.host}:${configService.config.database.port}`,
        dbName: configService.config.database.name,
        user: configService.config.database.username,
        pass: configService.config.database.password,
        tlsAllowInvalidCertificates: configService.config.database.tlsAllowInvalidCertificates,
        lazyConnection: true,
      }),
      inject: [CommonConfigService],
    }),
    MongooseModule.forFeature([
      { name: PasskeyAddress.name, schema: PasskeyAddressSchema },
    ]),
  ],
  providers: [
    ChallengeStoreService,
    PasskeyAddressRepository,
    PasskeysService,
  ],
  controllers: [
    PasskeysController,
  ],
})
export class PasskeysModule { }
