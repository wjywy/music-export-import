import type { TrackIssue } from '../common/transfer-tracks';
import { Platform } from '../common/platforms';

export type AccountPlatform = Extract<Platform, 'netease' | 'qq' | 'kugou' | 'qishui' | 'kuwo'>;
export const ACCOUNT_PLATFORMS: AccountPlatform[] = ['netease', 'qq', 'kugou', 'qishui', 'kuwo'];
export type TuneWeavePlatform = Extract<AccountPlatform, 'qishui' | 'kuwo'>;

export function usesTuneWeave(platform: AccountPlatform): platform is TuneWeavePlatform {
  return platform === 'qishui' || platform === 'kuwo';
}

export function isAccountPlatform(value: unknown): value is AccountPlatform {
  return ACCOUNT_PLATFORMS.some((platform) => platform === value);
}

export interface AccountStatus {
  platform: AccountPlatform;
  connected: boolean;
  nickname: string | null;
  connectedAt: Date | null;
  h5Available?: boolean;
  available?: boolean;
}

export interface AccountQr {
  platform: AccountPlatform;
  key: string;
  image: string;
  url?: string | null;
  expiresAt: Date;
}

export type AccountQrState = 'waiting' | 'scanned' | 'verification_required' | 'authorized' | 'expired' | 'failed';

export interface QishuiQrVerification {
  maskedDestination?: string;
  resendAfterSeconds?: number;
  sms: boolean;
  outgoingSms?: { destination: string; message: string };
}

export type QishuiVerificationAction =
  | { action: 'send_sms' }
  | { action: 'submit_sms'; code: string }
  | { action: 'verify_up_sms' };

export interface AccountQrStatus {
  status: AccountQrState;
  nickname?: string | null;
  message?: string | null;
  verification?: QishuiQrVerification;
}

export interface AccountPushResult {
  platform: AccountPlatform;
  playlistId: string;
  name: string;
  url: string | null;
  added: number;
  skipped: number;
  failed: number;
  warning?: string;
  unverified?: number;
  trackIssues?: TrackIssue[];
}
