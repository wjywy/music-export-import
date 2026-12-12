import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Headers,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { respondToPush } from '../common/push-progress';
import { AuthUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AppleMusicService } from './apple-music.service';
import { AppleAuthorizeDto } from './apple.dto';
import { SoundiizService } from './soundiiz.service';

@Controller('platforms/apple')
@UseGuards(JwtAuthGuard)
export class AppleController {
  constructor(
    private readonly apple: AppleMusicService,
    private readonly soundiiz: SoundiizService,
  ) {}

  @Get('config')
  @Header('Cache-Control', 'no-store, max-age=0')
  config(@CurrentUser() user: AuthUser) {
    return this.apple.config(user.sub);
  }

  @Post('authorize')
  authorize(@CurrentUser() user: AuthUser, @Body() dto: AppleAuthorizeDto) {
    return this.apple.authorize(user.sub, dto.musicUserToken, dto.storefront);
  }

  @Delete('authorize')
  disconnect(@CurrentUser() user: AuthUser) {
    return this.apple.disconnect(user.sub);
  }

  @Post('playlists/:id/push')
  push(@CurrentUser() user: AuthUser, @Param('id') id: string,
    @Headers('accept') accept: string | undefined, @Res() response: Response) {
    return respondToPush(response, accept, (report) => this.apple.pushPlaylist(user.sub, id, report), 'apple');
  }

  @Post('playlists/:id/soundiiz')
  soundiizLinks(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.soundiiz.createLinks(user.sub, id);
  }
}
