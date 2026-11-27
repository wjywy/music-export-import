import { Injectable } from '@nestjs/common';
import { PLATFORM_META } from '../../common/platforms';
import { PlatformError } from '../../common/platform-error';
import { fetchJson } from '../http';
import { KuwoSessionService } from '../kuwo-session.service';
import {
  ParsedRef,
  PlatformAdapter,
  RemotePlaylist,
  RemoteTrack,
  SearchHit,
} from '../adapter.interface';

interface KuwoSearchSong {
  NAME?: string;
  SONGNAME?: string;
  ARTIST?: string;
  ALBUM?: string;
  DURATION?: string | number;
  MUSICRID?: string;
  DC_TARGETID?: string | number;
  web_albumpic_short?: string;
}

interface KuwoSearchResponse {
  TOTAL?: string;
  abslist?: KuwoSearchSong[];
}

interface KuwoSong {
  name?: string;
  artist?: string;
  album?: string;
  duration?: number;
  rid?: string | number;
  musicrid?: string;
  albumpic?: string;
}

interface KuwoPlaylistResponse {
  code?: number;
  data?: {
    name?: string;
    userName?: string;
    img700?: string;
    img500?: string;
    img?: string;
    desc?: string;
    total?: string | number;
    musicList?: KuwoSong[];
  };
}

const PLAYLIST_API = 'https://wapi.kuwo.cn/api/www/playlist/playListInfo';
const PAGE_SIZE = 100;
const MAX_PAGES = 100;

@Injectable()
export class KuwoAdapter implements PlatformAdapter {
  readonly platform = 'kuwo' as const;
  readonly meta = PLATFORM_META.kuwo;

  constructor(private readonly session: KuwoSessionService) {}

  private async headers(): Promise<Record<string, string>> {
    return {
      referer: 'https://www.kuwo.cn/',
      accept: 'application/json',
      ...(await this.session.cookieHeader()),
    };
  }

  parse(url: string): ParsedRef | null {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    if (!/(^|\.)kuwo\.cn$/i.test(parsed.hostname) || !/^https?:$/.test(parsed.protocol)) return null;
    const fromPath = parsed.pathname.match(/\/(?:playlist_detail|playlist)\/(\d+)\/?$/i)?.[1];
    const fromQuery = /\/(?:playlist(?:_detail)?|playlist\/index|playlist\/playListInfo)\/?$/i.test(parsed.pathname)
      ? parsed.searchParams.get('pid') ?? parsed.searchParams.get('playlistId') ?? parsed.searchParams.get('id')
      : null;
    const id = fromPath ?? fromQuery;
    if (!id || !/^\d{1,20}$/.test(id)) return null;
    return {
      platform: this.platform,
      kind: 'playlist',
      id,
      url: `https://www.kuwo.cn/playlist_detail/${id}`,
    };
  }

  async fetchPlaylist(ref: ParsedRef): Promise<RemotePlaylist> {
    const first = await this.fetchPlaylistPage(ref.id, 1);
    if (!first?.musicList?.length) {
      throw new PlatformError('NOT_FOUND', '没有找到可读取的酷我歌单，请确认歌单已公开。');
    }
    const total = Number(first.total);
    const songs = [...first.musicList];
    const pages = Math.ceil(total / PAGE_SIZE);
    if (!Number.isSafeInteger(total) || total < songs.length || pages > MAX_PAGES) {
      throw new PlatformError('UNAVAILABLE', '酷我音乐未返回可读取的歌单页数。');
    }
    for (let page = 2; page <= pages; page += 1) {
      const result = await this.fetchPlaylistPage(ref.id, page);
      if (!result?.musicList?.length) {
        throw new PlatformError('UNAVAILABLE', `酷我音乐第 ${page} 页读取失败，请稍后重试。`);
      }
      songs.push(...result.musicList);
    }
    const tracks = songs.map((song) => this.toTrack(song)).filter((track): track is RemoteTrack => track !== null);
    if (!tracks.length) {
      throw new PlatformError('NOT_FOUND', '这个酷我歌单没有可读取的曲目。');
    }
    return {
      name: this.decode(first.name ?? '') || '酷我音乐歌单',
      description: first.desc ? this.decode(first.desc) : null,
      coverUrl: first.img700 ?? first.img500 ?? first.img ?? null,
      creator: first.userName ? this.decode(first.userName) : null,
      tracks,
      warning: tracks.length < total ? `酷我公开数据提供了 ${tracks.length} / ${total} 首曲目。` : undefined,
    };
  }

  private async fetchPlaylistPage(id: string, page: number) {
    const params = new URLSearchParams({ pid: id, pn: String(page), rn: String(PAGE_SIZE) });
    const result = await fetchJson<KuwoPlaylistResponse>(`${PLAYLIST_API}?${params}`, {
      headers: { referer: 'https://www.kuwo.cn/' },
    });
    return result.code === 200 ? result.data : undefined;
  }

  async search(query: string, limit: number): Promise<SearchHit[]> {
    const response = await fetchJson<KuwoSearchResponse>(
      `https://www.kuwo.cn/search/searchMusicBykeyWord?vipver=1&client=kt&ft=music&cluster=0&strategy=2012&encoding=utf8&rformat=json&mobi=1&issubtitle=1&show_copyright_off=1&pn=0&rn=${limit}&all=${encodeURIComponent(query)}`,
      { headers: await this.headers() },
    );
    return (response.abslist ?? []).map((song) => this.toSearchTrack(song));
  }

  searchUrl(query: string): string {
    return `https://www.kuwo.cn/search/list?key=${encodeURIComponent(query)}`;
  }

  private toSearchTrack(song: KuwoSearchSong): SearchHit {
    const seconds = Number(song.DURATION);
    const rid =
      song.DC_TARGETID ??
      song.MUSICRID?.replace(/^MUSIC_/, '') ??
      null;
    return {
      title: song.SONGNAME ?? song.NAME ?? '未知曲目',
      artist: song.ARTIST ?? '',
      album: song.ALBUM || null,
      durationMs: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null,
      coverUrl: null,
      sourceUrl: rid ? `https://www.kuwo.cn/play_detail/${rid}` : null,
      sourceId: rid ? String(rid) : null,
    };
  }

  private toTrack(song: KuwoSong): RemoteTrack | null {
    const title = this.decode(song.name ?? '').trim();
    if (!title) return null;
    const rid = song.rid ?? song.musicrid?.replace(/^MUSIC_/, '');
    return {
      title,
      artist: this.decode(song.artist ?? ''),
      album: song.album ? this.decode(song.album) : null,
      durationMs: song.duration && song.duration > 0 ? song.duration * 1000 : null,
      coverUrl: song.albumpic ?? null,
      sourceUrl: rid ? `https://www.kuwo.cn/play_detail/${rid}` : null,
      sourceId: rid ? String(rid) : null,
    };
  }

  private decode(value: string): string {
    return value
      .replace(/\\u([0-9a-fA-F]{4})/g, (_match, code: string) =>
        String.fromCharCode(parseInt(code, 16)),
      )
      .replace(/&#39;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/&nbsp;/g, ' ')
      .trim();
  }
}
