import { Body, Controller, Delete, ForbiddenException, Get, Param, Post, Request, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ApiKeysService } from './api-keys.service';

@Controller('api/v1/api-keys')
@UseGuards(JwtAuthGuard)
export class ApiKeysController {
  constructor(private readonly apiKeysService: ApiKeysService) {}

  private allowedOrigins() {
    return [process.env.FRONTEND_URL || 'http://localhost:3000', ...(process.env.FRONTEND_URLS || '').split(',')]
      .map((origin) => origin.trim())
      .filter((origin, index, origins) => origin && origins.indexOf(origin) === index);
  }

  private checkOrigin(req: any) {
    const origin = req.headers?.origin;
    if (origin && !this.allowedOrigins().includes(origin)) {
      throw new ForbiddenException('Invalid request origin');
    }
  }

  @Get()
  async list(@Request() req: any) {
    return this.apiKeysService.list(req.user.id);
  }

  @Post()
  async create(@Request() req: any, @Body() body: any) {
    this.checkOrigin(req);
    return this.apiKeysService.create(req.user.id, body?.label);
  }

  @Delete(':id')
  async revoke(@Request() req: any, @Param('id') id: string) {
    this.checkOrigin(req);
    return this.apiKeysService.revoke(req.user.id, id);
  }
}
