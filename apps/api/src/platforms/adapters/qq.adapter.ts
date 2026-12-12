import { Injectable, Logger } from '@nestjs/common';
import { setTimeout as delay } from 'node:timers/promises';
import { PLATFORM_META } from '../../common/platforms';
import { PlatformError } from '../../common/platform-error';
import { fetchJson } from '../http';
import { searchQQCatalog } from '../qq-client';
import {
  ParsedRef,
  PlatformAdapter,
  RemotePlaylist,
  RemoteTrack,
  SearchHit,
  SearchOptions,
} from '../adapter.interface';

interface QQSong {
  title?: string;
  name?: string;
  songname?: string;
  mid?: string;
  songmid?: string;
  album?: { name?: string; title?: string };
  albumname?: string;
  interval?: number;
  singer?: { name?: string }[];
}

interface QQDirInfo {
  title?: string;
  picurl?: string;
  desc?: string;
  songnum?: number;
  nickname?: string;
}

interface QQMusicuPlaylist {
  code?: number;
  req_0?: {
    code?: number;
    data?: {
      code?: number;
      dirinfo?: {
        title?: string;
        picurl?: string;
        desc?: string;
        songnum?: number;
        nickname?: string;
      };
      songlist?: QQSong[];
    };
  };
}

interface QQSearchResponse {
  code?: number;
  data?: { song?: { list?: QQSong[] } };
}

const COMM = {
  g_tk: 5381,
  uin: 0,
  format: 'json',
  ct: 6,
  cv: 80600,
  platform: 'wk_v17',
};

const SEARCH_LIMIT = 4;
const SEARCH_COOLDOWN_MS = 30_000;
const SEARCH_UNAVAILABLE = 'QQ 音乐搜索暂时不可用，请稍后重试。已保存的匹配结果会保留。';

@Injectable()
export class QQAdapter implements PlatformAdapter {
  readonly platform = 'qq' as const;
  readonly meta = PLATFORM_META.qq;
  private readonly logger = new Logger('QQSearch');
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  private catalogUntil = 0;
  private failures = 0;
  private paused?: { until: number; error: PlatformError };

  private headers(): Record<string, string> {
    const cookie = process.env.QQ_COOKIE?.trim();
    return {
      referer: 'https://y.qq.com/',
      ...(cookie ? { cookie } : {}),
    };
  }

  parse(url: string): ParsedRef | null {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    if (!/(^|\.)qq\.com$/i.test(parsed.hostname)) return null;
    const id =
      parsed.searchParams.get('id') ??
      parsed.searchParams.get('disstid') ??
      parsed.pathname.match(/\/playlist\/(\d+)/)?.[1] ??
      parsed.pathname.match(/\/taoge\/(\d+)/)?.[1];
    if (!id || !/^\d+$/.test(id)) return null;
    return {
      platform: this.platform,
      kind: 'playlist',
      id,
      url: `https://y.qq.com/n/ryqq/playlist/${id}`,
    };
  }

  async fetchPlaylist(ref: ParsedRef): Promise<RemotePlaylist> {
    const pageSize = 1000;
    const songs: QQSong[] = [];
    let dirinfo: QQDirInfo | null = null;
    let total: number | null = null;
    let begin = 0;
    let partialError: unknown = null;

    for (let page = 0; page < 30; page += 1) {
      let response: QQMusicuPlaylist;
      try {
        response = await fetchJson<QQMusicuPlaylist>(
          'https://u.y.qq.com/cgi-bin/musicu.fcg',
          {
            method: 'POST',
            headers: {
              ...this.headers(),
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              req_0: {
                module: 'music.srfDissInfo.aiDissInfo',
                method: 'uniform_get_Dissinfo',
                param: {
                  disstid: Number(ref.id),
                  enc_host_uin: '',
                  tag: 1,
                  userinfo: 1,
                  song_begin: begin,
                  song_num: pageSize,
                },
              },
              comm: COMM,
            }),
          },
        );
      } catch (error) {
        if (page === 0) throw error;
        partialError = error;
        break;
      }

      const data = response.req_0?.data;
      if (!data?.dirinfo || data.code !== 0) {
        if (page === 0) {
          throw new PlatformError(
            'NOT_FOUND',
            '没有找到这个 QQ 音乐歌单，可能已删除、设为私密，或需要登录。',
          );
        }
        break;
      }

      if (page === 0) {
        dirinfo = data.dirinfo;
        total = data.dirinfo.songnum ?? null;
      }

      const pageSongs = data.songlist ?? [];
      songs.push(...pageSongs);
      if (pageSongs.length === 0) break;
      begin += pageSongs.length;
      if (total !== null && songs.length >= total) break;
      if (pageSongs.length < pageSize) break;
    }

    if (!dirinfo) {
      throw new PlatformError(
        'NOT_FOUND',
        '没有找到这个 QQ 音乐歌单，可能已删除、设为私密，或需要登录。',
      );
    }

    const warning =
      total !== null && songs.length < total
        ? `平台只返回了 ${songs.length} / ${total} 首${partialError ? '，后续分页读取失败' : ''}。`
        : undefined;

    return {
      name: dirinfo.title ?? '未命名歌单',
      warning,
      description: dirinfo.desc ?? null,
      coverUrl: dirinfo.picurl ?? null,
      creator: dirinfo.nickname ?? null,
      tracks: songs.map((song) => this.toTrack(song)),
    };
  }

  async search(query: string, limit: number, options?: SearchOptions): Promise<SearchHit[]> {
    // The singleton bounds traffic across simultaneous playlists and the manual search box.
    if (this.active < SEARCH_LIMIT) this.active++;
    else {
      if (this.waiting.length >= 32) throw new PlatformError('RATE_LIMITED', 'QQ 音乐查询繁忙，请稍后重试。');
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    try {
      this.checkCooldown();
      const hits = await this.lookup(query, limit, options);
      this.failures = 0;
      return hits;
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }

  private checkCooldown() {
    if (this.paused && Date.now() < this.paused.until) throw this.paused.error;
  }

  private pause(code: 'RATE_LIMITED' | 'UNAVAILABLE', status?: number): never {
    const error = new PlatformError(code, code === 'RATE_LIMITED'
      ? 'QQ 音乐搜索过于频繁，已暂停查询，请稍后重试。' : SEARCH_UNAVAILABLE, status);
    this.paused = { until: Date.now() + SEARCH_COOLDOWN_MS, error };
    this.failures = 0;
    this.logger.warn(`qq_search action=pause code=${code} upstream=${status ?? 0}`);
    throw error;
  }

  private async lookup(query: string, limit: number, options?: SearchOptions): Promise<SearchHit[]> {
    for (let attempt = 0; attempt < 2 && Date.now() >= this.catalogUntil; attempt++) {
      this.checkCooldown();
      try {
        return await this.webSearch(query, limit);
      } catch (error) {
        if (!(error instanceof PlatformError)) throw error;
        if (error.code === 'RATE_LIMITED') this.pause('RATE_LIMITED', 429);
        if (error.code !== 'UNAVAILABLE') throw error;
        const status = error.upstreamStatus;
        if (status && status < 500 && status !== 408) throw error;
        if (attempt === 0 && status && status >= 500) {
          await delay(200 + Math.floor(Math.random() * 200));
          continue;
        }
        if (Date.now() >= this.catalogUntil) {
          this.catalogUntil = Date.now() + SEARCH_COOLDOWN_MS;
          this.logger.warn(`qq_search action=fallback code=UNAVAILABLE upstream=${status ?? 0}`);
        }
      }
    }

    // The SDK already retries transient read-only failures. Never wrap writes in this policy.
    this.checkCooldown();
    const catalog = options?.qqCatalog ?? searchQQCatalog;
    const response = await catalog(query, limit).catch(() => null);
    const status = response?.status;
    if (status === 429) this.pause('RATE_LIMITED', status);
    if (status === 401 || status === 403) {
      throw new PlatformError('AUTH_REQUIRED', 'QQ 音乐搜索需要重新授权，请重新连接 QQ 音乐。', status);
    }
    if (response && status === 200 && response.body?.code === 200) {
      const hits = this.searchHits(response.body.items);
      if (hits) return hits;
    }
    // Avoid issuing hundreds of retries during a sustained outage of both endpoints.
    if (++this.failures >= 3) this.pause('UNAVAILABLE', status);
    throw new PlatformError('UNAVAILABLE', SEARCH_UNAVAILABLE, status);
  }

  private async webSearch(query: string, limit: number): Promise<SearchHit[]> {
    const response = await fetchJson<QQSearchResponse>(
      `https://c.y.qq.com/soso/fcgi-bin/search_for_qq_cp?w=${encodeURIComponent(query)}&format=json&n=${limit}&p=1&remoteplace=txt.yqq.song&t=0&aggr=1&cr=1&catZhida=1&lossless=0&flag_qc=0&g_tk=5381&loginUin=0&hostUin=0&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0`,
      { headers: this.headers(), timeoutMs: 6_000 },
    );
    if (response?.code === 429) throw new PlatformError('RATE_LIMITED', 'QQ 音乐搜索过于频繁。', 429);
    const hits = response?.code === 0 ? this.searchHits(response.data?.song?.list) : null;
    if (!hits) throw new PlatformError('UNAVAILABLE', SEARCH_UNAVAILABLE);
    return hits;
  }

  private searchHits(songs: unknown): SearchHit[] | null {
    // Only a valid empty array is a true miss. Invalid results must remain retryable.
    if (!Array.isArray(songs)) return null;
    const hits = songs.filter((song: QQSong) =>
      typeof (song?.title ?? song?.name ?? song?.songname) === 'string' &&
      typeof (song.mid ?? song.songmid) === 'string' &&
      (!song.singer || Array.isArray(song.singer)))
      .map((song) => this.toTrack(song))
      .filter((track) => Boolean(track.sourceId));
    return songs.length && !hits.length ? null : hits;
  }

  searchUrl(query: string): string {
    return `https://y.qq.com/n/ryqq/search?w=${encodeURIComponent(query)}&t=song&remoteplace=txt.yqq.top`;
  }

  private toTrack(song: QQSong): RemoteTrack {
    const mid = song.mid ?? song.songmid ?? null;
    const validMid = mid && mid !== '0' ? mid : null;
    return {
      title: song.title ?? song.name ?? song.songname ?? '未知曲目',
      artist: (song.singer ?? []).map((s) => s?.name).filter(Boolean).join(' / '),
      album: song.album?.name ?? song.album?.title ?? song.albumname ?? null,
      durationMs: song.interval ? song.interval * 1000 : null,
      sourceUrl: validMid ? `https://y.qq.com/n/ryqq/songDetail/${validMid}` : null,
      sourceId: validMid,
    };
  }
}
