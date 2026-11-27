import { BadGatewayException, BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { toDataURL } from 'qrcode';
import { Repository } from 'typeorm';
import { PlatformCredential } from '../common/entities/platform-credential.entity';
import type { ReportPushProgress } from '../common/push-progress';
import { TransferTracks } from '../common/transfer-tracks';
import { CredentialCipher } from '../platforms/credential-cipher.service';
import { kugouKeyFromUrl, kugouTrackKey } from '../platforms/kugou-track-key';
import type { PlaylistDetail } from '../playlists/playlists.service';
import type { AccountPushResult, AccountQr, AccountQrStatus, AccountStatus } from './account.types';
import { chunkArray, compactPlaylistName, cookieValue, normalizeCookie } from './account.utils';

type KugouOperation = 'login_qr_key' | 'login_qr_check' | 'login_token' |
  'user_detail' | 'playlist_add' | 'playlist_tracks_add' | 'playlist_track_all_new';
type KugouRequest = (params: Record<string, unknown>) => Promise<{
  body?: { status?: number; data?: Record<string, unknown> }; cookie?: string[];
}>;

const sdk = require('kugoumusicapi') as Record<Exclude<KugouOperation, 'login_token'> | 'createRequest', KugouRequest>;
const loginToken = require('kugoumusicapi/module/login_token') as (
  params: Record<string, unknown>, request: KugouRequest,
) => ReturnType<KugouRequest>;
const { appid, calculateMid } = require('kugoumusicapi/util') as {
  appid: number;
  calculateMid(guid: string): string;
};
const QR_TTL_MS = 3 * 60_000;
const UPSTREAM_TIMEOUT_MS = 15_000;
const BATCH_SIZE = 50;
const READ_SIZE = 100;
const DEVICE_COOKIES = ['KUGOU_API_GUID', 'KUGOU_API_MID', 'KUGOU_API_DEV', 'KUGOU_API_MAC', 'dfid'];

interface KugouSession {
  cookie: string;
  userid: string;
  nickname: string | null;
}

interface PendingQr {
  id: string;
  upstreamKey: string;
  cookie: string;
  expiresAt: Date;
  poll?: Promise<AccountQrStatus>;
}

function deviceCookie(headers: string[] = []): string {
  return headers.map((header) => header.split(';', 1)[0]).filter((entry) =>
    DEVICE_COOKIES.includes(entry.split('=', 1)[0]),
  ).join('; ');
}

function sdkCookie(cookie: string): Record<string, string> {
  const entries: [string, string][] = [];
  for (const part of cookie.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 1) continue;
    const key = part.slice(0, separator).trim();
    if (key) entries.push([key, part.slice(separator + 1).trim()]);
  }
  return Object.fromEntries(entries);
}

function usableToken(value: unknown): value is string {
  return typeof value === 'string' && /^[\x21-\x3a\x3c-\x7e]{1,16384}$/.test(value) &&
    value !== 'null' && value !== 'undefined';
}

@Injectable()
export class KugouAccountService {
  private readonly pending = new Map<string, PendingQr>();

  constructor(
    @InjectRepository(PlatformCredential) private readonly credentials: Repository<PlatformCredential>,
    private readonly cipher: CredentialCipher,
  ) {}

  async status(userId: string): Promise<AccountStatus> {
    const row = await this.credentials.findOneBy({ userId, platform: 'kugou' });
    const session = this.parseSession(row);
    return {
      platform: 'kugou',
      connected: Boolean(session),
      nickname: session?.nickname ?? null,
      connectedAt: session && row ? row.updatedAt : null,
    };
  }

  async startQr(userId: string): Promise<AccountQr> {
    for (const [id, qr] of this.pending) {
      if (qr.expiresAt.getTime() <= Date.now() && !qr.poll) this.pending.delete(id);
    }
    const guid = randomUUID().replaceAll('-', '');
    const device = `KUGOU_API_DEV=${guid.toUpperCase()}; KUGOU_API_GUID=${guid}; KUGOU_API_MID=${calculateMid(guid)}`;
    const response = await this.call('login_qr_key', { cookie: device });
    const upstreamKey = response.body?.data?.qrcode;
    if (response.body?.status !== 1 || typeof upstreamKey !== 'string' || !upstreamKey) {
      throw new BadGatewayException('酷狗音乐没有返回可用的登录二维码。');
    }
    const url = new URL('https://h5.kugou.com/apps/loginQRCode/html/index.html');
    url.searchParams.set('appid', String(appid));
    url.searchParams.set('qrcode', upstreamKey);
    const image = await toDataURL(url.href);
    const qr: PendingQr = {
      id: randomUUID(), upstreamKey, cookie: normalizeCookie([device, deviceCookie(response.cookie)]),
      expiresAt: new Date(Date.now() + QR_TTL_MS),
    };
    const previous = this.pending.get(userId);
    this.pending.set(userId, qr);
    await previous?.poll?.catch(() => undefined);
    return { platform: 'kugou', key: qr.id, image, url: url.href, expiresAt: qr.expiresAt };
  }

  async checkQr(userId: string, key: string): Promise<AccountQrStatus> {
    const qr = this.pending.get(userId);
    if (!qr || qr.id !== key || qr.expiresAt.getTime() <= Date.now()) return { status: 'expired' };
    qr.poll ??= this.pollQr(userId, qr).finally(() => { delete qr.poll; });
    return qr.poll;
  }

  private async pollQr(userId: string, qr: PendingQr): Promise<AccountQrStatus> {
    const response = await this.call('login_qr_check', { key: qr.upstreamKey, cookie: qr.cookie });
    const data = response.body?.data;
    if (this.pending.get(userId) !== qr) return { status: 'expired' };
    const failed = (message: string): AccountQrStatus => {
      if (this.pending.get(userId) === qr) this.pending.delete(userId);
      return { status: 'failed', message };
    };
    if (Number(data?.status) === 1) return { status: 'waiting' };
    if (Number(data?.status) === 2) return { status: 'scanned' };
    if (Number(data?.status) === 0) {
      this.pending.delete(userId);
      return { status: 'expired' };
    }
    const token = data?.token;
    const userid = String(data?.userid ?? '');
    if (Number(data?.status) !== 4 || !usableToken(token) || !/^[1-9]\d*$/.test(userid)) {
      return failed('酷狗未确认这次扫码。请查看手机提示，再生成二维码。');
    }
    const device = normalizeCookie([qr.cookie, deviceCookie(response.cookie)]);
    const qrCookie = normalizeCookie([device, `token=${token}`, `userid=${userid}`]);
    const exchanged = await this.call('login_token', { cookie: qrCookie }).catch(() => null);
    if (this.pending.get(userId) !== qr) return { status: 'expired' };
    const credential = exchanged?.body?.data;
    if (exchanged?.body?.status !== 1 || String(credential?.userid) !== userid || !usableToken(credential?.token)) {
      return failed('扫码已确认，但酷狗未签发已核验的登录凭证。请重新扫码。');
    }
    const cookie = normalizeCookie([device, deviceCookie(exchanged.cookie), `token=${credential.token}`, `userid=${userid}`]);
    const profile = await this.call('user_detail', { cookie }).catch(() => null);
    if (this.pending.get(userId) !== qr) return { status: 'expired' };
    const user = profile?.body?.data;
    if (profile?.body?.status !== 1 || !user || (user.userid !== undefined && String(user.userid) !== userid)) {
      return failed('扫码已确认，但酷狗未能校验账号资料。请重新扫码。');
    }
    const nickname = user.nickname;
    const session: KugouSession = { cookie, userid, nickname: typeof nickname === 'string' ? nickname : null };
    await this.credentials.upsert({
      userId, platform: 'kugou', encryptedToken: this.cipher.encrypt(JSON.stringify(session)), tokenExpiresAt: null,
    }, ['userId', 'platform']);
    if (this.pending.get(userId) === qr) this.pending.delete(userId);
    return { status: 'authorized', nickname: session.nickname };
  }

  async disconnect(userId: string): Promise<{ ok: true }> {
    const qr = this.pending.get(userId);
    this.pending.delete(userId);
    await qr?.poll?.catch(() => undefined);
    await this.credentials.delete({ userId, platform: 'kugou' });
    return { ok: true };
  }

  async requireSession(userId: string): Promise<KugouSession> {
    const row = await this.credentials.findOneBy({ userId, platform: 'kugou' });
    const session = this.parseSession(row);
    if (!session) throw new UnauthorizedException('请先扫码连接酷狗音乐。');
    return session;
  }

  async push(userId: string, detail: PlaylistDetail, name?: string, report?: ReportPushProgress): Promise<AccountPushResult> {
    const { cookie, userid } = await this.requireSession(userId);
    const transfer = new TransferTracks();
    const tracks = new Map<string, string>();
    for (const item of detail.items) {
      const match = item.matches.find((entry) => entry.platform === 'kugou' && entry.status === 'matched');
      const key = kugouTrackKey(match?.remoteId) ?? kugouTrackKey(item.sourcePlatform === 'kugou' ? kugouKeyFromUrl(item.sourceUrl) : null);
      if (!transfer.add(item, key?.hash) || !key) continue;
      const title = (match?.remoteTitle ?? item.title).replace(/[,|\r\n]/g, ' ').trim() || '曲目';
      tracks.set(key.hash, `${title}|${key.hash}|${key.albumId}|${key.audioId}`);
    }
    const playlistName = compactPlaylistName(name ?? detail.title, 30);
    if (!tracks.size) return {
      platform: 'kugou', playlistId: '', name: playlistName, url: null, added: 0,
      skipped: detail.items.length, failed: 0, warning: '没有匹配到可写入的酷狗曲目。', ...transfer.details(),
    };
    report?.('creating', 0, 1);
    const created = await this.call('playlist_add', {
      cookie, type: 0, name: playlistName, list_create_userid: userid, list_create_listid: 0, is_pri: 1,
    }).catch(() => {
      throw new BadGatewayException('酷狗未确认新建歌单。请先查看酷狗账号，再决定是否重试。');
    });
    const playlistId = String(created.body?.data?.listid ?? '');
    if (created.body?.status !== 1 || !/^\d+$/.test(playlistId) || playlistId === '0') {
      throw new BadGatewayException('酷狗未确认新建歌单。请先查看酷狗账号，再决定是否重试。');
    }
    const submitted = new Set<string>();
    const rejected = new Set<string>();
    let interrupted = false;
    report?.('writing', 0, tracks.size);
    for (const batch of chunkArray([...tracks], BATCH_SIZE)) {
      for (const [hash] of batch) submitted.add(hash);
      try {
        const result = await this.call('playlist_tracks_add', {
          cookie, listid: playlistId, data: batch.map(([, value]) => value).join(','),
        });
        if (result.body?.status !== 1) for (const [hash] of batch) rejected.add(hash);
      } catch {
        interrupted = true;
        break;
      }
      report?.('writing', submitted.size, tracks.size);
    }

    report?.('verifying', 0, submitted.size);
    const verified = new Set<string>();
    try {
      for (let page = 1; page <= Math.ceil(submitted.size / READ_SIZE); page += 1) {
        const result = await this.call('playlist_track_all_new', { cookie, listid: playlistId, page, pagesize: READ_SIZE });
        const data = result.body?.data;
        if (result.body?.status !== 1 || !Array.isArray(data?.info)) break;
        for (const entry of data.info) {
          const value = entry?.hash ?? entry?.Hash ?? entry?.FileHash;
          const hash = typeof value === 'string' ? value.toLowerCase() : '';
          if (submitted.has(hash)) verified.add(hash);
        }
        report?.('verifying', verified.size, submitted.size);
        if (data.info.length < READ_SIZE) break;
      }
    } catch {
      interrupted = true;
    }

    const added = verified.size;
    const unconfirmed = [...submitted].filter((hash) => !verified.has(hash) && !rejected.has(hash));
    const unverified = unconfirmed.length;
    const failed = tracks.size - added - unverified;
    transfer.mark(unconfirmed, 'unverified');
    transfer.mark([...rejected].filter((hash) => !verified.has(hash)), 'write_failed');
    transfer.mark([...tracks.keys()].filter((hash) => !submitted.has(hash)), 'not_written');
    return {
      platform: 'kugou', playlistId, name: playlistName, url: null,
      added, failed, skipped: detail.items.length - tracks.size, unverified,
      warning: unverified || interrupted ? '歌单已建好，请到酷狗音乐的「我创建的歌单」核对曲目后再重试。' : undefined,
      ...transfer.details(),
    };
  }

  private parseSession(row: PlatformCredential | null): KugouSession | null {
    if (!row) return null;
    try {
      const value = JSON.parse(this.cipher.decrypt(row.encryptedToken)) as KugouSession;
      return typeof value.cookie === 'string' && cookieValue(value.cookie, 'token') && /^\d+$/.test(value.userid) ? value : null;
    } catch {
      return null;
    }
  }

  private async call(operation: KugouOperation, params: Record<string, unknown>) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('upstream timeout')), UPSTREAM_TIMEOUT_MS);
      });
      // The SDK's string parser keeps whitespace in names and truncates values at '='.
      const input = typeof params.cookie === 'string' ? { ...params, cookie: sdkCookie(params.cookie) } : params;
      const request = operation === 'login_token'
        ? loginToken(input, (options) =>
          sdk.createRequest({ ...options, baseURL: 'https://gateway.kugou.com', url: '/login.user/v5/login_by_token' }))
        : sdk[operation](input);
      return await Promise.race([request, timeout]);
    } catch (error) {
      if (typeof error === 'object' && error && 'body' in error) {
        const failure = error as { body?: { status?: number; error_code?: number } };
        if (failure.body?.status === 0 && typeof failure.body.error_code === 'number') {
          return { body: { status: 0 } };
        }
      }
      throw new BadGatewayException('酷狗音乐暂时无法连接，请稍后重试。');
    } finally {
      clearTimeout(timer);
    }
  }
}
