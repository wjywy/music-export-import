import {
  BadGatewayException, BadRequestException, ConflictException, Injectable, Logger,
  ServiceUnavailableException, UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { toDataURL } from 'qrcode';
import { Repository } from 'typeorm';
import { mapLimit } from '../common/concurrency';
import { PlatformCredential } from '../common/entities/platform-credential.entity';
import { PLATFORM_META } from '../common/platforms';
import type { ReportPushProgress } from '../common/push-progress';
import { TransferTracks } from '../common/transfer-tracks';
import { CredentialCipher } from '../platforms/credential-cipher.service';
import { scoreCandidate } from '../platforms/matching.service';
import type { PlaylistDetail } from '../playlists/playlists.service';
import type {
  AccountPushResult, AccountQr, AccountQrStatus, AccountStatus,
  QishuiQrVerification, TuneWeavePlatform,
} from './account.types';
import { chunkArray } from './account.utils';
import { isCallerCredential, TUNEWEAVE_PROVIDER, TuneWeaveClient, TuneWeaveError, TuneWeaveProvider } from './tuneweave.client';

const CHALLENGE_MS = 5 * 60_000;
const MAX_PENDING = 128;
const WRITE_TIMEOUT_MS = 130_000;
const WRITE_BATCH_SIZE = 100;
const VERIFY_DELAYS_MS = [0, 1_000, 2_000];
const VERIFY_TIMEOUT_MS = 8_000;
const SODA_PUBLIC_SEARCH_LIMIT = 4;
const SODA_PUBLIC_TIMEOUT_MS = 8_000;
const SODA_PUBLIC_MATCH_SCORE = 0.95;
const SODA_MATCH_CACHE_LIMIT = 5_000;
const SODA_MATCH_TTL_MS = 15 * 60_000;
const SODA_MISS_TTL_MS = 2 * 60_000;

type AccountRequestOptions = {
  credential: string;
  onCredential: (credential: string, expiresAt?: string | null) => Promise<void>;
};

interface ProviderChallenge {
  transaction_id: string;
  expires_at?: string | null;
  state?: string;
}

interface ProviderLogin {
  state?: string;
  caller_credential?: { value?: string; platform?: string; expires_at?: string | null };
  profile?: { platform: string; authenticated: boolean; user_id?: string; nickname?: string };
  verification?: {
    methods?: unknown;
    up_sms?: { destination?: string; message?: string };
  };
}

interface Challenge {
  key: string;
  upstreamId: string;
  expiresAt: Date;
  busy: boolean;
  verification?: QishuiQrVerification;
}

interface Session {
  credential: string;
  nickname: string | null;
  connectionId?: string;
}

interface ProviderTrack {
  id: string;
  platform: TuneWeaveProvider;
  name: string;
  artists: { name: string }[];
  duration_ms?: number | null;
}

interface ProviderPlaylist {
  id: string;
  ref: string;
  name: string;
  track_count: number | null;
  extensions?: { is_private?: boolean; library_section?: string };
}

interface ProviderWrite {
  playlist_ref: string;
  playlist?: ProviderPlaylist;
  cloud_track_count?: number;
  item_refs?: string[];
  extensions?: { confirmed?: boolean; visibility_verified?: boolean };
}

function trackId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) ? value : undefined;
}

function sourceTrackId(item: PlaylistDetail['items'][number], platform: TuneWeavePlatform): string | undefined {
  if (item.sourcePlatform !== platform || !item.sourceUrl) return undefined;
  try {
    const url = new URL(item.sourceUrl);
    return trackId(platform === 'qishui' ? url.searchParams.get('track_id')
      : url.pathname.match(/^\/play_detail\/(\d+)\/?$/)?.[1]);
  } catch {
    return undefined;
  }
}

function targetName(source: string, platform: TuneWeavePlatform): string {
  const base = source.replace(/\p{Cc}/gu, ' ').trim() || '歌单';
  const width = (character: string) => platform === 'qishui' ? character.length
    : character.length + Number(/^[\u4e00-\u9fa5]$/.test(character));
  const suffix = ' · 渡口';
  let budget = (platform === 'qishui' ? 30 : 40) - Array.from(suffix).reduce((sum, char) => sum + width(char), 0);
  let title = '';
  for (const char of base) {
    budget -= width(char);
    if (budget < 0) break;
    title += char;
  }
  return title.trimEnd() + suffix;
}

@Injectable()
export class TuneWeaveAccountService {
  private readonly pending = new Map<string, Challenge>();
  private readonly operations = new Set<string>();
  private readonly lastSms = new Map<string, number>();
  private readonly sodaMatches = new Map<string, { id?: string; expiresAt: number }>();

  constructor(
    private readonly client: TuneWeaveClient,
    @InjectRepository(PlatformCredential) private readonly credentials: Repository<PlatformCredential>,
    private readonly cipher: CredentialCipher,
  ) {}

  async status(userId: string, platform: TuneWeavePlatform): Promise<AccountStatus> {
    const row = await this.credentials.findOneBy({ userId, platform });
    const session = this.readSession(row);
    return {
      platform, available: this.client.available(TUNEWEAVE_PROVIDER[platform]), connected: Boolean(session),
      nickname: session?.nickname ?? null, connectedAt: session && row ? row.createdAt : null,
    };
  }

  async startQr(userId: string): Promise<AccountQr> {
    const slot = `${userId}:qishui`;
    return this.exclusive(slot, async () => {
      this.reserveChallenge(slot);
      const data = await this.client.request<ProviderChallenge & { url: string; image_data_url?: string }>('soda', '/v1/auth/qr', {
        body: { platform: 'soda', credential_mode: 'client' },
      });
      let image: string;
      if (typeof data.image_data_url === 'string' && data.image_data_url.length <= 100_000 &&
        /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(data.image_data_url)) {
        image = data.image_data_url;
      } else if (typeof data.url === 'string' && data.url && data.url.length <= 2_048) {
        image = await toDataURL(data.url);
      } else {
        throw new BadGatewayException('汽水音乐没有返回可用的二维码。');
      }
      const { key, expiresAt } = this.saveChallenge(slot, data);
      return { platform: 'qishui', key, image, expiresAt };
    });
  }

  async checkQr(userId: string, key: string): Promise<AccountQrStatus> {
    return this.continueQr(userId, key);
  }

  async verifyQr(userId: string, key: string): Promise<AccountQrStatus> {
    return this.continueQr(userId, key, true);
  }

  private async continueQr(userId: string, key: string, verifyOutgoingSms = false): Promise<AccountQrStatus> {
    const slot = `${userId}:qishui`;
    const challenge = this.getChallenge(slot, key);
    if (!challenge) return { status: 'expired' };
    const verification = challenge.verification;
    if (!verifyOutgoingSms && verification) return { status: 'verification_required', verification };
    if (!verifyOutgoingSms && challenge.busy) return { status: 'waiting' };
    if (verifyOutgoingSms && !verification) {
      throw new BadRequestException('这次扫码还未收到汽水的手动短信验证信息。');
    }
    return this.exclusive(slot, async () => {
      challenge.busy = true;
      try {
        const path = `/v1/auth/qr/${encodeURIComponent(challenge.upstreamId)}`;
        const data = verifyOutgoingSms
          ? await this.client.request<ProviderLogin>('soda', `${path}/verification`, { body: { action: 'verify_up_sms' } })
          : await this.client.request<ProviderLogin>('soda', path);
        if (data.state === 'verification_required') {
          const next = this.readVerification(data.verification);
          if (!next) {
            this.pending.delete(slot);
            return { status: 'failed', message: '这次扫码未提供手动短信验证。请在汽水音乐或抖音 App 完成账号验证后，再生成二维码。' };
          }
          challenge.verification = next;
          return { status: data.state, verification: challenge.verification };
        }
        if (data.state === 'waiting' || data.state === 'scanned') {
          delete challenge.verification;
          return { status: data.state };
        }
        this.pending.delete(slot);
        if (data.state === 'confirmed') return await this.authorize(userId, 'qishui', data);
        return { status: 'expired', message: '汽水扫码已失效，请重新生成二维码。' };
      } catch (error) {
        if (error instanceof TuneWeaveError) {
          if (error.challengeConsumed || error.providerCode === 'resource_not_found') {
            this.pending.delete(slot);
            return { status: 'expired', message: '这次汽水登录已结束，请重新扫码验证。' };
          }
        }
        throw error;
      } finally {
        challenge.busy = false;
      }
    });
  }

  private readVerification(value: ProviderLogin['verification']): QishuiQrVerification | undefined {
    if (!Array.isArray(value?.methods) || !value.methods.includes('up_sms')) return undefined;
    const destination = value?.up_sms?.destination;
    const message = value?.up_sms?.message;
    if (typeof destination !== 'string' || destination.length > 32 || !/^\+?\d+$/.test(destination) ||
      typeof message !== 'string' || message.length === 0 || Buffer.byteLength(message) > 256) return undefined;
    return { outgoingSms: { destination, message } };
  }

  async startSms(userId: string, phone: string, allowAccountCreation: boolean) {
    if (!allowAccountCreation) throw new BadRequestException('请先确认允许酷我为未注册的号码创建账号。');
    const slot = `${userId}:kuwo`;
    return this.exclusive(slot, async () => {
      const now = Date.now();
      for (const [user, sentAt] of this.lastSms) {
        if (now - sentAt >= 60_000) this.lastSms.delete(user);
      }
      if (this.lastSms.has(userId)) throw new TuneWeaveError(429);
      this.reserveChallenge(slot);
      this.lastSms.set(userId, now);
      const data = await this.client.request<ProviderChallenge>('kuwo', '/v1/auth/challenges', {
        body: {
          platform: 'kuwo', credential_mode: 'client', method: 'sms', backend: 'standard',
          principal: phone, country_code: '86', allow_account_creation: true,
        },
      });
      if (data.state !== 'waiting') throw new BadGatewayException('酷我音乐没有确认发送验证码。');
      const { key, expiresAt } = this.saveChallenge(slot, data);
      return { key, expiresAt };
    });
  }

  async verifySms(userId: string, key: string, code: string): Promise<AccountQrStatus> {
    const slot = `${userId}:kuwo`;
    return this.exclusive(slot, async () => {
      const challenge = this.getChallenge(slot, key);
      if (!challenge) throw new BadRequestException('短信验证已失效，请重新发送验证码。');
      this.pending.delete(slot);
      let data: ProviderLogin;
      try {
        data = await this.client.request<ProviderLogin>('kuwo',
          `/v1/auth/challenges/${encodeURIComponent(challenge.upstreamId)}/verify`, { body: { code } });
      } catch (error) {
        if (error instanceof TuneWeaveError && [401, 502].includes(error.getStatus())) {
          throw new BadRequestException('酷我音乐未能验证这条短信，请重新获取验证码。');
        }
        throw error;
      }
      if (data.state !== 'confirmed') throw new BadRequestException('酷我音乐未确认登录，请重新发送验证码。');
      return this.authorize(userId, 'kuwo', data);
    });
  }

  async disconnect(userId: string, platform: TuneWeavePlatform): Promise<{ ok: true }> {
    const slot = `${userId}:${platform}`;
    return this.exclusive(slot, async () => {
      this.pending.delete(slot);
      await this.credentials.delete({ userId, platform });
      if (platform === 'qishui') this.clearSodaMatches(userId);
      return { ok: true };
    });
  }

  async push(
    userId: string,
    platform: TuneWeavePlatform,
    detail: PlaylistDetail,
    name?: string,
    confirmPublic = false,
    report?: ReportPushProgress,
    resumeEmpty = false,
  ): Promise<AccountPushResult> {
    if (platform === 'kuwo' && !confirmPublic) {
      throw new BadRequestException('当前酷我音乐只能创建公开歌单，请先确认公开。');
    }
    return this.exclusive(`${userId}:${platform}`, async () => {
      const row = await this.credentials.findOneBy({ userId, platform });
      const session = this.readSession(row);
      const label = PLATFORM_META[platform].name;
      if (!row || !session) throw new UnauthorizedException(`请先连接${label}。`);
      const provider = TUNEWEAVE_PROVIDER[platform];
      const onCredential = async (credential: string, expiresAt?: string | null) => {
        if (credential === session.credential) return;
        const encryptedToken = this.cipher.encrypt(JSON.stringify({ ...session, credential }));
        const deadline = Date.parse(expiresAt ?? '');
        const update = await this.credentials.update({ id: row.id, encryptedToken: row.encryptedToken }, {
          encryptedToken, ...(Number.isFinite(deadline) ? { tokenExpiresAt: new Date(deadline) }
            : expiresAt === null ? { tokenExpiresAt: null } : {}),
        });
        if (!update.affected) throw new ConflictException('账号连接已变更，请核对目标歌单。');
        row.encryptedToken = encryptedToken;
        session.credential = credential;
      };
      const options = () => ({ credential: session.credential, onCredential });

      let transfer: TransferTracks;
      try {
        const cacheScope = platform === 'qishui' ? `${userId}:${row.id}:${session.connectionId ?? ''}:` : undefined;
        transfer = await this.matchTracks(platform, detail.items, options, report, cacheScope);
      } catch (error) {
        if (error instanceof TuneWeaveError && error.getStatus() === 401) {
          await this.credentials.delete({ id: row.id, encryptedToken: row.encryptedToken });
        }
        throw error;
      }
      const tracks = transfer.targets;
      const playlistName = targetName(name ?? detail.title, platform);
      if (!tracks.size) return {
        platform, playlistId: '', name: playlistName, url: null, added: 0,
        skipped: detail.items.length, failed: 0, warning: `没有匹配到可写入的${label}曲目。`,
        ...transfer.details(),
      };
      report?.('creating', 0, 1);
      const unknownKuwoPlaylist = (): AccountPushResult => {
        // A missing create receipt is never permission to add songs to a same-named playlist.
        transfer.mark(tracks.keys(), 'not_written');
        return {
          platform, playlistId: '', name: playlistName, url: null, added: 0,
          skipped: detail.items.length - tracks.size, failed: tracks.size,
          warning: `酷我未确认是否已创建「${playlistName}」，本次没有提交歌曲。请先在酷我 App 查看是否已有同名歌单，避免重复创建。`,
          ...transfer.details(),
        };
      };
      let created: ProviderWrite;
      try {
        if (platform === 'qishui' && resumeEmpty) {
          const playlist = await this.findEmptySodaPlaylist(playlistName, options);
          created = { playlist_ref: `soda:${playlist.id}`, playlist };
        } else {
          created = await this.client.request<ProviderWrite>(provider, '/v1/playlists', {
            ...options(), write: true, timeout: WRITE_TIMEOUT_MS,
            body: { platform: provider, name: playlistName, kind: 'normal', visibility: platform === 'kuwo' ? 'public' : 'private' },
          });
        }
      } catch (error) {
        if (error instanceof TuneWeaveError && error.getStatus() === 401) {
          await this.credentials.delete({ id: row.id, encryptedToken: row.encryptedToken });
        }
        if (platform === 'kuwo' && error instanceof TuneWeaveError && error.unconfirmed && error.getStatus() === 502) {
          return unknownKuwoPlaylist();
        }
        throw error;
      }
      const playlistId = trackId(created?.playlist?.id);
      if (!playlistId || created.playlist_ref !== `${provider}:${playlistId}` ||
        created.playlist?.name !== playlistName || created.playlist.track_count !== 0) {
        if (platform === 'kuwo') return unknownKuwoPlaylist();
        throw new TuneWeaveError(502, undefined, true);
      }
      report?.('creating', 1, 1);
      const result: AccountPushResult = {
        platform, playlistId, name: playlistName, url: null, added: 0,
        skipped: detail.items.length - tracks.size, failed: 0,
      };
      if (platform === 'kuwo') result.url = `https://www.kuwo.cn/playlist_detail/${playlistId}`;
      if (platform === 'qishui') {
        try {
          const path = `/v1/playlists/${created.playlist_ref}`;
          const read = () => this.client.request<ProviderPlaylist>(provider, path, options());
          let actual = resumeEmpty && created.playlist ? created.playlist : await read();
          const sameEmpty = (value: ProviderPlaylist) =>
            value.id === playlistId && value.ref === created.playlist_ref &&
            value.name === playlistName && value.track_count === 0;
          if (sameEmpty(actual) && actual.extensions?.is_private === false && !resumeEmpty) {
            await this.client.request(provider, `${path}/visibility`, {
              ...options(), method: 'PUT', body: { visibility: 'private' }, write: true, timeout: WRITE_TIMEOUT_MS,
            });
            actual = await read();
          }
          if (!sameEmpty(actual) || actual.extensions?.is_private !== true) {
            throw new BadGatewayException('未能核验这是一张私密空歌单。');
          }
        } catch (error) {
          if (error instanceof TuneWeaveError && error.getStatus() === 401) {
            await this.credentials.delete({ id: row.id, encryptedToken: row.encryptedToken });
          }
          result.failed = tracks.size;
          transfer.mark(tracks.keys(), 'privacy_unconfirmed');
          result.warning = `未能确认「${playlistName}」是一张私密空歌单，歌曲尚未提交。`;
          return { ...result, ...transfer.details() };
        }
      }
      report?.('writing', 0, tracks.size);
      const targetRefs = [...tracks.keys()];
      for (const refs of chunkArray(targetRefs, WRITE_BATCH_SIZE)) {
        try {
          const written = await this.client.request<ProviderWrite>(provider, `/v1/playlists/${provider}:${playlistId}/tracks`, {
            ...options(), body: { refs }, write: true, timeout: WRITE_TIMEOUT_MS,
          });
          if (written.playlist_ref !== created.playlist_ref || written.cloud_track_count !== result.added + refs.length ||
            !Array.isArray(written.item_refs) || written.item_refs.length !== refs.length ||
            written.item_refs.some((ref, index) => ref !== refs[index])) {
            throw new TuneWeaveError(502, undefined, true);
          }
          result.added += refs.length;
          report?.('writing', result.added, tracks.size);
        } catch (error) {
          const batchStart = result.added;
          const uncertain = !(error instanceof TuneWeaveError) || error.unconfirmed;
          let authExpired = error instanceof TuneWeaveError && error.getStatus() === 401;
          let remaining = refs;
          const rateLimited = error instanceof TuneWeaveError && error.getStatus() === 429;
          if (uncertain && !authExpired && !rateLimited) {
            report?.('verifying', batchStart, tracks.size);
            const verification = await this.verifyBatch(provider, created.playlist_ref, refs, batchStart, options);
            authExpired = verification.authExpired;
            remaining = refs.filter((ref) => !verification.confirmed.has(ref));
            result.added += verification.confirmed.size;
            report?.('verifying', result.added, tracks.size);
            new Logger('WriteVerification').log(
              `write_check platform=${platform} outcome=${remaining.length ? 'unverified' : 'confirmed'}` +
              ` confirmed=${verification.confirmed.size} total=${refs.length} via=${verification.via}`,
            );
            if (!remaining.length) continue;
          }
          result.unverified = uncertain ? remaining.length : 0;
          result.failed = tracks.size - result.added - result.unverified;
          transfer.mark(remaining, result.unverified ? 'unverified' : 'write_failed');
          transfer.mark(targetRefs.slice(batchStart + refs.length), 'not_written');
          result.warning = result.unverified
            ? `有 ${result.unverified} 首歌曲的写入结果暂未确认。请到${label} App 核对「${playlistName}」。`
            : `歌单已创建，写入中途停止。请到${label} App 核对「${playlistName}」。`;
          if (authExpired) {
            await this.credentials.delete({ id: row.id, encryptedToken: row.encryptedToken });
          }
          break;
        }
      }
      if (platform === 'kuwo' && result.added === tracks.size && tracks.size > 1) {
        report?.('verifying', 0, 1);
        const refs = targetRefs;
        try {
          const order = await this.client.request<{ playlist_ref: string; track_refs: string[] }>(
            provider, `/v1/playlists/${created.playlist_ref}/tracks/order`, {
              ...options(), method: 'PUT', body: { refs }, write: true, timeout: WRITE_TIMEOUT_MS,
            },
          );
          if (order.playlist_ref !== created.playlist_ref || !Array.isArray(order.track_refs) ||
            order.track_refs.length !== refs.length || order.track_refs.some((ref, index) => ref !== refs[index])) {
            throw new TuneWeaveError(502, undefined, true);
          }
          report?.('verifying', 1, 1);
        } catch (error) {
          if (error instanceof TuneWeaveError && error.getStatus() === 401) {
            await this.credentials.delete({ id: row.id, encryptedToken: row.encryptedToken });
          }
          result.warning = '歌曲已写入。酷我未能确认原歌曲顺序，请打开目标歌单查看。';
        }
      }
      return { ...result, ...transfer.details() };
    });
  }

  private async verifyBatch(
    provider: TuneWeaveProvider,
    playlistRef: string,
    refs: string[],
    offset: number,
    options: () => AccountRequestOptions,
  ): Promise<{ confirmed: Set<string>; authExpired: boolean; via: 'account' | 'public' }> {
    // Soda appends. Kuwo controls insertion order, so look at both ends of the new playlist.
    // A count or a partial page is never evidence that any missing ID was written.
    const offsets = provider === 'kuwo' && offset > 0 ? [0, offset] : [offset];
    const limit = provider === 'kuwo' ? WRITE_BATCH_SIZE : refs.length;
    const expected = new Set(refs);
    let confirmed = new Set<string>();
    let via: 'account' | 'public' = 'account';
    let usePublic = false;
    for (const wait of VERIFY_DELAYS_MS) {
      if (wait) await delay(wait);
      via = usePublic ? 'public' : 'account';
      const observed = new Set<string>();
      try {
        for (const start of offsets) {
          const path = `/v1/playlists/${playlistRef}/tracks?limit=${limit}&offset=${start}`;
          const tracks = await this.client.request<(Pick<ProviderTrack, 'id' | 'platform'> & { ref: string })[]>(
            provider, path, { ...(usePublic ? {} : options()), timeout: VERIFY_TIMEOUT_MS },
          );
          if (!Array.isArray(tracks)) continue;
          for (const track of tracks) {
            if (track?.platform === provider && trackId(track.id) &&
                track.ref === `${provider}:${track.id}` && expected.has(track.ref)) observed.add(track.ref);
          }
          confirmed = observed;
          if (confirmed.size === refs.length) return { confirmed, authExpired: false, via };
        }
      } catch (error) {
        if (error instanceof TuneWeaveError && error.getStatus() === 401) {
          return { confirmed, authExpired: !usePublic, via };
        }
        if (error instanceof ConflictException || (error instanceof TuneWeaveError && error.getStatus() === 429)) break;
        // Kuwo creation requires explicit public consent. Without a credential TuneWeave reads
        // the same ID through its public catalog, independent of the account snapshot that failed.
        if (provider === 'kuwo' && error instanceof TuneWeaveError && error.getStatus() === 502 &&
          (error.providerCode === 'upstream_error' || error.providerCode === 'upstream_timeout')) usePublic = true;
      }
    }
    return { confirmed, authExpired: false, via };
  }

  private async matchTracks(
    platform: TuneWeavePlatform,
    items: PlaylistDetail['items'],
    options: () => AccountRequestOptions,
    report?: ReportPushProgress,
    cacheScope?: string,
  ): Promise<TransferTracks> {
    const provider = TUNEWEAVE_PROVIDER[platform];
    const ids = new Array<string | undefined>(items.length);
    const groups = new Map<string, number[]>();
    const deadline = Date.now() + 10 * 60_000;
    let completed = 0;
    report?.('matching', 0, items.length);
    for (const [index, item] of items.entries()) {
      const match = item.matches.find((entry) => entry.platform === platform && entry.status === 'matched');
      const id = trackId(match?.remoteId) ?? sourceTrackId(item, platform);
      if (id) {
        ids[index] = id;
        completed += 1;
        continue;
      }
      const key = JSON.stringify([item.title, item.artist, item.durationMs]);
      if (cacheScope) {
        const cached = this.sodaMatches.get(cacheScope + key);
        if (cached && cached.expiresAt > Date.now()) {
          ids[index] = cached.id;
          completed += 1;
          continue;
        }
        if (cached) this.sodaMatches.delete(cacheScope + key);
      }
      const indices = groups.get(key);
      if (indices) indices.push(index);
      else groups.set(key, [index]);
    }
    if (completed) report?.('matching', completed, items.length);

    const complete = (indices: number[], id?: string) => {
      for (const index of indices) ids[index] = id;
      completed += indices.length;
      report?.('matching', completed, items.length);
    };
    const lookup = (indices: number[], request?: AccountRequestOptions | { timeout: number }) => {
      if (Date.now() > deadline) throw new ServiceUnavailableException('曲库匹配超时，请缩小歌单后重试。');
      return this.searchTrack(platform, items[indices[0]], request);
    };

    const pending = [...groups.entries()];
    if (platform === 'qishui') {
      // Public lookups can overlap. The account fallback must see each accepted credential rotation.
      let accountSearch = Promise.resolve();
      let failure: { error: unknown } | undefined;
      await mapLimit(pending, SODA_PUBLIC_SEARCH_LIMIT, async ([key, indices]) => {
        if (failure) return;
        let candidate;
        try {
          candidate = await lookup(indices, { timeout: SODA_PUBLIC_TIMEOUT_MS });
        } catch {
          // An unavailable public catalog does not imply a song is unavailable on the account.
        }
        if (candidate && candidate.score >= SODA_PUBLIC_MATCH_SCORE) {
          if (cacheScope) this.rememberSodaMatch(cacheScope + key, candidate.id);
          complete(indices, candidate.id);
          return;
        }
        accountSearch = accountSearch.then(async () => {
          if (failure) return;
          try {
            const id = (await lookup(indices, options()))?.id;
            if (cacheScope) this.rememberSodaMatch(cacheScope + key, id);
            complete(indices, id);
          } catch (error) {
            failure = { error };
          }
        });
      });
      await accountSearch;
      if (failure) throw failure.error;
    } else {
      // Only public Kuwo search GETs can be replayed. A timed-out write may have succeeded.
      for (const [, indices] of pending) {
        let candidate;
        try {
          candidate = await lookup(indices);
        } catch (error) {
          if (!(error instanceof TuneWeaveError) || error.getStatus() !== 502 ||
            error.providerCode !== 'upstream_timeout' || error.retryable === false) throw error;
          new Logger('KuwoSearch').warn('kuwo_search action=retry code=upstream_timeout');
          await delay(350);
          candidate = await lookup(indices);
        }
        complete(indices, candidate?.id);
      }
    }

    const transfer = new TransferTracks();
    for (const [index, item] of items.entries()) {
      const id = ids[index];
      transfer.add(item, id && `${provider}:${id}`);
    }
    return transfer;
  }

  private rememberSodaMatch(key: string, id?: string) {
    if (this.sodaMatches.size >= SODA_MATCH_CACHE_LIMIT) {
      const oldest = this.sodaMatches.keys().next().value;
      if (oldest !== undefined) this.sodaMatches.delete(oldest);
    }
    this.sodaMatches.set(key, { id, expiresAt: Date.now() + (id ? SODA_MATCH_TTL_MS : SODA_MISS_TTL_MS) });
  }

  private clearSodaMatches(userId: string) {
    for (const key of this.sodaMatches.keys()) {
      if (key.startsWith(`${userId}:`)) this.sodaMatches.delete(key);
    }
  }

  private async searchTrack(
    platform: TuneWeavePlatform,
    item: PlaylistDetail['items'][number],
    options?: AccountRequestOptions | { timeout: number },
  ): Promise<{ id: string; score: number } | undefined> {
    const provider = TUNEWEAVE_PROVIDER[platform];
    const query = new URLSearchParams({
      platform: provider, [platform === 'kuwo' ? 'kind' : 'type']: 'track',
      q: `${item.title} ${item.artist}`.trim(), limit: '8',
    });
    const hits = await this.client.request<{ type: string; data: ProviderTrack }[]>(
      provider, `/v1/search?${query}`, options,
    );
    if (!Array.isArray(hits)) throw new BadGatewayException('目标平台没有返回有效的曲库结果。');
    let best: { id: string; score: number } | undefined;
    for (const hit of hits) {
      const track = hit.data;
      if (hit.type !== 'track' || !track || track.platform !== provider || !trackId(track.id) ||
        typeof track.name !== 'string' || !Array.isArray(track.artists)) continue;
      const score = scoreCandidate(item, {
        title: track.name, artist: track.artists.map((artist) => artist?.name).filter(Boolean).join(' / '),
        durationMs: track.duration_ms,
      }, platform);
      if (score > (best?.score ?? 0.77)) best = { id: track.id, score };
    }
    return best;
  }

  private async findEmptySodaPlaylist(
    name: string,
    options: () => AccountRequestOptions,
  ): Promise<ProviderPlaylist> {
    let found: ProviderPlaylist | undefined;
    for (let offset = 0; offset < 10_000; offset += 100) {
      const page = await this.client.request<ProviderPlaylist[]>(
        'soda', `/v1/account/playlists?platform=soda&limit=100&offset=${offset}`, options(),
      );
      for (const item of page) {
        if (item.name !== name || item.extensions?.library_section !== 'created' || !trackId(item.id)) continue;
        const ref = `soda:${item.id}`;
        const detail = await this.client.request<ProviderPlaylist>('soda', `/v1/playlists/${ref}`, options());
        if (detail.id !== item.id || detail.ref !== ref || detail.name !== name) {
          throw new BadGatewayException('汽水未确认同名歌单的身份。');
        }
        if (detail.track_count !== 0) continue;
        if (found) throw new BadRequestException('有多张同名空歌单，无法确定续写哪一张。');
        found = detail;
      }
      if (page.length < 100) {
        if (!found) throw new BadRequestException('没有找到同名的自建空歌单。');
        return found;
      }
    }
    throw new BadGatewayException('未能完整核对汽水歌单目录。');
  }

  private async exclusive<T>(slot: string, callback: () => Promise<T>): Promise<T> {
    if (this.operations.has(slot)) throw new ConflictException('当前账号有操作正在进行，请稍后再试。');
    this.operations.add(slot);
    try {
      return await callback();
    } finally {
      this.operations.delete(slot);
    }
  }

  private reserveChallenge(slot: string) {
    const now = Date.now();
    for (const [key, pending] of this.pending) {
      if (!pending.busy && pending.expiresAt.getTime() <= now) this.pending.delete(key);
    }
    if (!this.pending.has(slot) && this.pending.size >= MAX_PENDING) {
      throw new ServiceUnavailableException('当前连接人数较多，请稍后再试。');
    }
    this.pending.delete(slot);
  }

  private saveChallenge(slot: string, data: ProviderChallenge): Challenge {
    if (typeof data.transaction_id !== 'string' || !data.transaction_id || data.transaction_id.length > 256) {
      throw new BadGatewayException('账号连接服务没有返回有效的事务。');
    }
    const deadline = Date.parse(data.expires_at ?? '');
    const expiresAt = new Date(Math.min(Number.isFinite(deadline) ? deadline : Infinity, Date.now() + CHALLENGE_MS));
    const challenge = { key: randomUUID(), upstreamId: data.transaction_id, expiresAt, busy: false };
    this.pending.set(slot, challenge);
    return challenge;
  }

  private getChallenge(slot: string, key: string): Challenge | undefined {
    const challenge = this.pending.get(slot);
    if (challenge?.key === key && challenge.expiresAt.getTime() > Date.now()) return challenge;
    return undefined;
  }

  private async authorize(userId: string, platform: TuneWeavePlatform, data: ProviderLogin): Promise<AccountQrStatus> {
    const credential = data.caller_credential;
    const provider = TUNEWEAVE_PROVIDER[platform];
    if (credential?.platform !== provider || !isCallerCredential(credential.value) ||
      data.profile?.platform !== provider || data.profile.authenticated !== true || !data.profile.user_id) {
      throw new BadGatewayException('账号连接服务没有返回有效凭证，请重新连接。');
    }
    const nickname = data.profile.nickname ?? null;
    const expiresAt = Date.parse(credential.expires_at ?? '');
    await this.credentials.upsert({
      userId, platform, storefront: 'cn',
      encryptedToken: this.cipher.encrypt(JSON.stringify({
        credential: credential.value, nickname, ...(platform === 'qishui' ? { connectionId: randomUUID() } : {}),
      })),
      tokenExpiresAt: Number.isFinite(expiresAt) ? new Date(expiresAt) : null,
    }, ['userId', 'platform']);
    if (platform === 'qishui') this.clearSodaMatches(userId);
    return { status: 'authorized', nickname };
  }

  private readSession(row: PlatformCredential | null): Session | null {
    if (!row || (row.tokenExpiresAt && row.tokenExpiresAt.getTime() <= Date.now())) return null;
    try {
      const data = JSON.parse(this.cipher.decrypt(row.encryptedToken)) as Session;
      return isCallerCredential(data.credential) ? data : null;
    } catch {
      return null;
    }
  }
}
