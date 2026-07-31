import { Body, Controller, Get, Headers, Param, Post } from '@nestjs/common';
import { PasskeyAuthenticationDto, PasskeyRegistrationDto } from './passkey.dto';
import { PasskeysService } from './passkeys.service';

@Controller('/passkeys')
export class PasskeysController {
  constructor(
    private readonly passkeysService: PasskeysService,
  ) { }

  @Get('/register/options')
  async registerOptions() {
    return await this.passkeysService.registerOptions();
  }

  @Post('/register/verify')
  async registerVerify(
    @Body() body: PasskeyRegistrationDto,
    @Headers('origin') origin?: string,
  ) {
    return await this.passkeysService.registerVerify(body, origin);
  }

  @Get('/authentication/options')
  async authenticationOptions() {
    return await this.passkeysService.authenticationOptions();
  }

  @Post('/authentication/verify')
  async authenticationVerify(
    @Body() body: PasskeyAuthenticationDto,
    @Headers('origin') origin?: string,
  ) {
    return await this.passkeysService.authenticationVerify(body, origin);
  }

  @Get('/:passKeyId')
  async getPasskeyInfo(
    @Param('passKeyId') passKeyId: string,
  ) {
    return await this.passkeysService.getPasskeyInfo(passKeyId);
  }
}
