import { IsBoolean, IsIn, Matches, IsOptional, IsString, MaxLength, MinLength, ValidateIf } from 'class-validator';
import { ACCOUNT_PLATFORMS, AccountPlatform } from './account.types';

export class PushPlaylistDto {
  @IsIn(ACCOUNT_PLATFORMS, { message: '请选择支持账号写入的目标平台。' })
  platform: AccountPlatform;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  name?: string;

  @IsOptional()
  @IsBoolean()
  confirmPublic?: boolean;

  @IsOptional()
  @IsBoolean()
  resumeEmpty?: boolean;
}

export class StartKuwoSmsDto {
  @Matches(/^1\d{10}$/, { message: '请输入 11 位中国大陆手机号。' })
  phone: string;

  @IsBoolean()
  allowAccountCreation: boolean;
}

export class VerifyKuwoSmsDto {
  @Matches(/^\d{5}$/, { message: '请输入 5 位短信验证码。' })
  code: string;
}

export class QishuiQrVerificationDto {
  @IsIn(['send_sms', 'submit_sms', 'verify_up_sms'])
  action: 'send_sms' | 'submit_sms' | 'verify_up_sms';

  @ValidateIf((dto: QishuiQrVerificationDto) => dto.action === 'submit_sms' || dto.code !== undefined)
  @Matches(/^\d{6}$/, { message: '请输入 6 位短信验证码。' })
  code?: string;
}

export class ConnectCookieDto {
  @IsString()
  @MinLength(10, { message: 'Cookie 太短了，请复制完整的 Cookie。' })
  @MaxLength(8000, { message: 'Cookie 太长了，只要 MUSIC_U 和 __csrf 这几个字段。' })
  cookie: string;
}


export class StartNeteaseOAuthDto {
  @IsOptional()
  @IsString()
  @Matches(/^\/app(?:\/playlists\/[a-f\d-]{36})?$/i)
  returnTo?: string;
}

export class CompleteNeteaseOAuthDto {
  @IsString()
  @Matches(/^[a-zA-Z0-9]{30}$/)
  state: string;

  @IsString()
  @MinLength(1)
  @MaxLength(2048)
  code: string;
}
