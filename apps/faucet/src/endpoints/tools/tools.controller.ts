import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Headers,
  Ip,
  NotFoundException,
  Param,
  ParseIntPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { Address } from '@multiversx/sdk-core';
import { NativeAuth, NativeAuthGuard } from '@multiversx/sdk-nestjs-auth';
import { PasskeysService } from './passkeys.service';
import { ToolsConfig } from './tools.config';
import { ToolsStore } from './tools.store';

@Controller('passkeys')
export class PasskeysController {
  constructor(private readonly passkeys: PasskeysService) {}

  @Get('challenge')
  @Header('Cache-Control', 'no-store')
  challenge(@Headers('origin') origin: string | undefined, @Ip() ip: string) {
    return this.passkeys.challenge(origin, ip);
  }

  @Post('register/verify')
  @Header('Cache-Control', 'no-store')
  register(
    @Body() body: Parameters<PasskeysService['register']>[0],
    @Headers('origin') origin: string | undefined,
  ) {
    return this.passkeys.register(body, origin);
  }

  @Post('authentication/verify')
  @Header('Cache-Control', 'no-store')
  authenticate(
    @Body() body: Parameters<PasskeysService['authenticate']>[0],
    @Headers('origin') origin: string | undefined,
  ) {
    return this.passkeys.authenticate(body, origin);
  }
}

@Controller('multisig/contract')
@UseGuards(NativeAuthGuard)
export class MultiSigController {
  constructor(
    private readonly store: ToolsStore,
    private readonly config: ToolsConfig,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@NativeAuth('address') address: string) {
    return this.store.listBoards(this.config.networkId(), address);
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  save(
    @NativeAuth('address') address: string,
    @Body('contract') contract: string,
  ) {
    let parsed: Address;
    try {
      if (typeof contract !== 'string') throw new Error('Invalid contract');
      parsed = Address.newFromBech32(contract);
      if (
        !parsed.isSmartContract() ||
        parsed.equals(Address.Zero()) ||
        parsed.getHrp() !== Address.newFromBech32(address).getHrp()
      ) {
        throw new Error('Invalid contract');
      }
    } catch {
      throw new BadRequestException('Invalid smart contract address.');
    }
    return this.store.saveBoard(
      this.config.networkId(),
      address,
      parsed.toBech32(),
    );
  }

  @Delete(':id')
  @Header('Cache-Control', 'no-store')
  async remove(
    @NativeAuth('address') address: string,
    @Param('id', ParseIntPipe) id: number,
  ) {
    if (id <= 0 || id > 2147483647)
      throw new BadRequestException('Invalid board ID.');
    if (!(await this.store.removeBoard(this.config.networkId(), address, id)))
      throw new NotFoundException('Board not found.');
    return { status: 'success' };
  }
}
