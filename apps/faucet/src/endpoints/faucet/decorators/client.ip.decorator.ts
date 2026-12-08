import { createParamDecorator } from '@nestjs/common';

export const ClientIp = createParamDecorator((_, req) => {
  return req.switchToHttp().getRequest().clientIp;
});
