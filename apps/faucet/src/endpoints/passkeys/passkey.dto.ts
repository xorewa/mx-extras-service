import { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/types';
import { IsNotEmpty, IsObject, IsString } from 'class-validator';

export class PasskeyRegistrationDto {
  @IsObject()
  registrationResponse!: RegistrationResponseJSON;

  @IsString()
  @IsNotEmpty()
  challenge!: string;
}

export class PasskeyAuthenticationDto {
  @IsObject()
  authenticationResponse!: AuthenticationResponseJSON;

  @IsString()
  @IsNotEmpty()
  challenge!: string;

  @IsString()
  @IsNotEmpty()
  passKeyId!: string;
}
