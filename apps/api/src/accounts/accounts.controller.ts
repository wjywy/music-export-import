import {
  BadRequestException,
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
import { NeteaseOpenApiAccountService } from './netease-openapi-account.service';
import { AccountsService } from './accounts.service';
import { TuneWeaveAccountService } from './tuneweave-account.service';
import { CompleteNeteaseOAuthDto, StartNeteaseOAuthDto, ConnectCookieDto, PushPlaylistDto,
  QishuiQrVerificationDto, StartKuwoSmsDto, VerifyKuwoSmsDto } from './accounts.dto';
import { isAccountPlatform } from './account.types';

@Controller('accounts')
@UseGuards(JwtAuthGuard)
export class AccountsController {
  constructor(private readonly accounts: AccountsService,
    private readonly netease: NeteaseOpenApiAccountService,
    private readonly tuneweave: TuneWeaveAccountService) {}

  @Post('kuwo/sms')
  @Header('Cache-Control', 'no-store')
  startKuwoSms(@CurrentUser() user: AuthUser, @Body() dto: StartKuwoSmsDto) {
    return this.tuneweave.startSms(user.sub, dto.phone, dto.allowAccountCreation);
  }

  @Post('kuwo/sms/:key/verify')
  @Header('Cache-Control', 'no-store')
  verifyKuwoSms(@CurrentUser() user: AuthUser, @Param('key') key: string, @Body() dto: VerifyKuwoSmsDto) {
    return this.tuneweave.verifySms(user.sub, key, dto.code);
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  status(@CurrentUser() user: AuthUser) {
    return this.accounts.status(user.sub);
  }

  @Post('qishui/qr/:key/verification')
  @Header('Cache-Control', 'no-store')
  verifyQishuiQr(@CurrentUser() user: AuthUser, @Param('key') key: string, @Body() dto: QishuiQrVerificationDto) {
    if (dto.action === 'submit_sms') {
      if (!dto.code) throw new BadRequestException('请输入 6 位短信验证码。');
      return this.tuneweave.verifyQr(user.sub, key, { action: dto.action, code: dto.code });
    }
    if (dto.code !== undefined) throw new BadRequestException('当前操作不需要验证码。');
    return this.tuneweave.verifyQr(user.sub, key, { action: dto.action });
  }

  @Post('netease/oauth/start')
  startOAuth(@CurrentUser() user: AuthUser, @Body() dto: StartNeteaseOAuthDto) {
    return this.netease.startOAuth(user.sub, dto.returnTo);
  }

  @Post('netease/oauth/complete')
  completeOAuth(@CurrentUser() user: AuthUser, @Body() dto: CompleteNeteaseOAuthDto) {
    return this.netease.completeOAuth(user.sub, dto.state, dto.code);
  }

  @Post(':platform/qr')
  @Header('Cache-Control', 'no-store')
  start(@CurrentUser() user: AuthUser, @Param('platform') platform: string) {
    if (!isAccountPlatform(platform)) {
      throw new BadRequestException('请选择支持账号写入的目标平台。');
    }
    return this.accounts.startQr(platform, user.sub);
  }

  @Post(':platform/cookie')
  connectCookie(
    @CurrentUser() user: AuthUser,
    @Param('platform') platform: string,
    @Body() dto: ConnectCookieDto,
  ) {
    if (!isAccountPlatform(platform)) {
      throw new BadRequestException('请选择支持账号写入的目标平台。');
    }
    return this.accounts.connectWithCookie(user.sub, platform, dto.cookie);
  }

  @Get(':platform/qr/:key')
  @Header('Cache-Control', 'no-store')
  check(
    @CurrentUser() user: AuthUser,
    @Param('platform') platform: string,
    @Param('key') key: string,
  ) {
    if (!isAccountPlatform(platform)) {
      throw new BadRequestException('请选择支持账号写入的目标平台。');
    }
    return this.accounts.checkQr(user.sub, platform, key);
  }

  @Delete(':platform')
  disconnect(
    @CurrentUser() user: AuthUser,
    @Param('platform') platform: string,
  ) {
    if (!isAccountPlatform(platform)) {
      throw new BadRequestException('请选择支持账号写入的目标平台。');
    }
    return this.accounts.disconnect(user.sub, platform);
  }
}

@Controller('playlists')
@UseGuards(JwtAuthGuard)
export class PushController {
  constructor(private readonly accounts: AccountsService) {}

  @Post(':id/push')
  push(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: PushPlaylistDto,
    @Headers('accept') accept: string | undefined,
    @Res() response: Response,
  ) {
    return respondToPush(response, accept, (report) =>
      this.accounts.push(user.sub, id, dto.platform, dto.name, report, dto.confirmPublic, dto.resumeEmpty));
  }
}
