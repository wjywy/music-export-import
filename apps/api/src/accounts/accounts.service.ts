import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import type { ReportPushProgress } from '../common/push-progress';
import { PlatformError } from '../common/platform-error';
import { PlaylistsService } from '../playlists/playlists.service';
import {
  AccountPlatform,
  AccountPushResult,
  AccountQr,
  AccountQrStatus,
  AccountStatus,
  isAccountPlatform,
  usesTuneWeave,
} from './account.types';
import { NeteaseAccountService } from './netease-account.service';
import { QqAccountService } from './qq-account.service';
import { KugouAccountService } from './kugou-account.service';
import { TuneWeaveAccountService } from './tuneweave-account.service';
import { kugouTrackKey, kugouKeyFromUrl } from '../platforms/kugou-track-key';
import { neteaseIdFromUrl, qqMidFromUrl } from './account.utils';

@Injectable()
export class AccountsService {
  private readonly inFlight = new Set<string>();
  constructor(
    private readonly netease: NeteaseAccountService,
    private readonly qq: QqAccountService,
    private readonly playlists: PlaylistsService,
    private readonly kugou: KugouAccountService,
    private readonly tuneweave: TuneWeaveAccountService,
  ) {}

  async status(userId: string): Promise<{ accounts: AccountStatus[] }> {
    const accounts = await Promise.all([
      this.netease.status(userId),
      this.qq.status(userId),
      this.kugou.status(userId),
      this.tuneweave.status(userId, 'qishui'),
      this.tuneweave.status(userId, 'kuwo'),
    ]);
    return { accounts };
  }

  async startQr(platform: AccountPlatform, userId: string): Promise<AccountQr> {
    if (platform === 'qishui') return this.tuneweave.startQr(userId);
    if (platform === 'kuwo') throw new BadRequestException('请用短信验证码连接酷我音乐。');
    if (platform === 'netease') return this.netease.startQr(userId);
    if (platform === 'kugou') return this.kugou.startQr(userId);
    return this.qq.startQr();
  }

  async checkQr(
    userId: string,
    platform: AccountPlatform,
    key: string,
  ): Promise<AccountQrStatus> {
    if (platform === 'qishui') return this.tuneweave.checkQr(userId, key);
    if (platform === 'kuwo') throw new BadRequestException('请用短信验证码连接酷我音乐。');
    if (platform === 'netease') return this.netease.checkQr(userId, key);
    if (platform === 'kugou') return this.kugou.checkQr(userId, key);
    return this.qq.checkQr(userId, key);
  }

  disconnect(userId: string, platform: AccountPlatform): Promise<{ ok: true }> {
    if (usesTuneWeave(platform)) return this.tuneweave.disconnect(userId, platform);
    if (platform === 'netease') return this.netease.disconnect(userId);
    if (platform === 'kugou') return this.kugou.disconnect(userId);
    return this.qq.disconnect(userId);
  }

  async connectWithCookie(
    userId: string,
    platform: AccountPlatform,
    cookie: string,
  ): Promise<AccountStatus> {
    if (platform === 'netease') {
      return this.netease.connectWithCookie(userId, cookie);
    }
    if (platform === 'kuwo') throw new BadRequestException('请用短信验证码连接酷我音乐。');
    throw new BadRequestException('请使用扫码连接这个平台。');
  }

  async push(
    userId: string,
    playlistId: string,
    platform: AccountPlatform,
    name?: string,
    report?: ReportPushProgress,
    confirmPublic = false,
    resumeEmpty = false,
  ): Promise<AccountPushResult> {
    if (!isAccountPlatform(platform)) {
      throw new BadRequestException('请选择支持账号写入的目标平台。');
    }
    if (resumeEmpty && platform !== 'qishui') {
      throw new BadRequestException('续写同名空歌单仅适用于汽水音乐。');
    }
    const lock = `${userId}:${playlistId}:${platform}`;
    if (this.inFlight.has(lock)) throw new ConflictException('这张歌单正在写入，请等待当前迁移完成。');
    this.inFlight.add(lock);
    try {
      let detail = await this.playlists.getDetail(playlistId, userId);
      if (detail.items.length === 0) {
        throw new BadRequestException('这张歌单还没有曲目，无法写入。');
      }
      if (usesTuneWeave(platform)) {
        return await this.tuneweave.push(userId, platform, detail, name, confirmPublic, report, resumeEmpty);
      }
      const kugou = platform === 'kugou' ? this.kugou : undefined;
      if (kugou) await kugou.requireSession(userId);

      const usableMatchId = (value: string | null): boolean => {
        if (platform === 'netease') return Boolean(value && /^\d+$/.test(value) && Number(value) > 0);
        if (platform === 'kugou') return Boolean(kugouTrackKey(value));
        return Boolean(value && value !== '0');
      };
      const ready = (item: typeof detail.items[number]): boolean => {
        const match = item.matches.find(
          (entry) => entry.platform === platform && entry.status === 'matched',
        );
        if (usableMatchId(match?.remoteId ?? null)) return true;
        if (item.sourcePlatform === platform) {
          const sourceId = platform === 'netease' ? neteaseIdFromUrl(item.sourceUrl)
            : platform === 'kugou' ? kugouKeyFromUrl(item.sourceUrl) : qqMidFromUrl(item.sourceUrl);
          if (usableMatchId(sourceId)) return true;
        }
        return false;
      };
      const pending = (item: typeof detail.items[number]): boolean => !ready(item) &&
        !item.matches.some((entry) => entry.platform === platform && entry.status === 'missing');
      const pendingItems = detail.items.filter(pending);
      if (pendingItems.length) {
        const search = platform === 'qq' ? await this.qq.searchOptions(userId) : undefined;
        report?.('matching', 0, pendingItems.length);
        try {
          await this.playlists.match(playlistId, userId, platform, undefined, {
            search,
            itemIds: pendingItems.map((item) => item.id),
            onProgress: (completed, total) => report?.('matching', completed, total),
          });
        } catch (error) {
          if (!(error instanceof PlatformError) || !detail.items.some(ready)) throw error;
        }
        detail = await this.playlists.getDetail(playlistId, userId);
      }

      const result = platform === 'netease'
        ? await this.netease.push(userId, detail, name, report)
        : kugou ? await kugou.push(userId, detail, name, report) : await this.qq.push(userId, detail, name, report);
      const pendingIds = new Set(pendingItems.map((item) => item.id));
      const retryable = detail.items.filter((item) => pendingIds.has(item.id) && pending(item));
      if (retryable.length) {
        result.warning = `${result.warning ?? ''}${retryable.length} 首曲目查询暂时失败，已跳过，可稍后重新匹配。`;
        const positions = new Set(retryable.map((item) => item.position));
        for (const issue of result.trackIssues ?? []) {
          if (issue.reason === 'unmatched' && positions.has(issue.position)) issue.reason = 'match_error';
        }
      }
      return result;
    } finally {
      this.inFlight.delete(lock);
    }
  }
}
