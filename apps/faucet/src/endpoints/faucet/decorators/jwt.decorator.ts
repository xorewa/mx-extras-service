import { createParamDecorator } from '@nestjs/common';

export const Jwt = createParamDecorator((data, req) => {
  const jwt = req.switchToHttp().getRequest().jwt ?? req.switchToHttp().getRequest().nativeAuth;

  return jwt && data ? jwt[data] : jwt;
});
