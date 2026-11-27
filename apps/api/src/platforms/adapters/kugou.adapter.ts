import { Injectable } from '@nestjs/common';
import { PLATFORM_META } from '../../common/platforms';
import { PlatformError } from '../../common/platform-error';
import { kugouTrackKey } from '../kugou-track-key';
import { fetchJson, fetchText, readRedirectLocation } from '../http';
import {
  ParsedRef,
  PlatformAdapter,
  RemotePlaylist,
  RemoteTrack,
  SearchHit,
} from '../adapter.interface';

interface KugouSong {
  filename?: string;
  songname?: string;
  singername?: string;
  album_name?: string;
  albumname?: string;
  duration?: number;
  hash?: string;
  album_id?: string | number;
  album_audio_id?: string | number;
}

interface KugouSongs {
  status?: number;
  errcode?: number;
  data?: { info?: KugouSong[]; total?: number };
}

interface KugouSearch {
  status?: number;
  data?: { info?: KugouSong[] };
}

interface KugouShare {
  info?: {
    listinfo?: {
      name?: string;
      intro?: string;
      pic?: string;
      list_create_username?: string;
      count?: number;
    };
    songs?: {
      name?: string;
      singerinfo?: { name?: string }[];
      albuminfo?: { name?: string };
      timelen?: number;
      hash?: string;
    }[];
  };
}

interface KugouSpecialInfo {
  name?: string;
  intro?: string;
  image?: string;
  nickname?: string;
}

const MOBILE_ORIGIN = 'https://m.kugou.com';
const WEB_ORIGIN = 'https://www.kugou.com';
const SHORT_HOST = /^t\d{0,2}\.kugou\.com$/;
const SHARE_ID = /^gcid_[a-z0-9]{1,80}$/i;
const COLLECTION_ID = /^collection_(?:\d+_){2,4}\d+$/i;
const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

function parseUrl(url: string, base?: string): URL | null {
  try {
    return new URL(url, base);
  } catch {
    return null;
  }
}

function parseJson<T>(value?: string): T | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

function coverUrl(value?: string): string | null {
  return value?.replace(/^http:/i, 'https:').replace('{size}', '400') || null;
}

@Injectable()
export class KugouAdapter implements PlatformAdapter {
  readonly platform = 'kugou' as const;
  readonly meta = PLATFORM_META.kugou;

  parse(url: string): ParsedRef | null {
    const link = parseUrl(url);
    if (!link || !/^https?:$/.test(link.protocol) || !/(^|\.)kugou\.com$/i.test(link.hostname)) return null;

    const shareMatch = link.pathname.match(/^\/songlist\/([^/]+)\/?$/i)?.[1];
    if (shareMatch && SHARE_ID.test(shareMatch)) {
      return { platform: this.platform, kind: 'playlist', id: shareMatch, url: `${MOBILE_ORIGIN}/songlist/${shareMatch}/` };
    }

    const pathId = link.pathname.match(/\/(?:special\/single|plist\/list)\/([a-z0-9_]+)(?:[-.][^/]*)?\/?$/i)?.[1];
    const queryId = /\/(?:plist(?:\/list)?|zlist\.html)\/?$/i.test(link.pathname)
      ? link.searchParams.get('global_collection_id') ?? link.searchParams.get('specialid') ?? link.searchParams.get('id')
      : link.searchParams.get('specialid');
    const id = pathId ?? queryId;
    if (!id || !(/^\d{1,20}$/.test(id) || COLLECTION_ID.test(id))) return null;
    return {
      platform: this.platform,
      kind: 'playlist',
      id,
      url: `${WEB_ORIGIN}/yy/special/single/${id}.html`,
    };
  }

  async resolveShortLink(url: string): Promise<ParsedRef | null> {
    let link = parseUrl(url);
    if (!link || !SHORT_HOST.test(link.hostname)) return null;

    for (let hop = 0; hop < 4; hop += 1) {
      if (!link || !/^https?:$/.test(link.protocol) || link.port || !SHORT_HOST.test(link.hostname)) break;
      const shortUrl: string = `https://${link.hostname}${link.pathname}${link.search}`;
      const location = await readRedirectLocation(shortUrl);
      link = location ? parseUrl(location, shortUrl) : null;
      const ref = link ? this.parse(link.href) : null;
      if (ref) return ref;
    }
    throw new PlatformError('UNSUPPORTED_LINK', '这个酷狗短链接没有指向公开歌单，请重新复制歌单分享链接。');
  }

  async fetchPlaylist(ref: ParsedRef): Promise<RemotePlaylist> {
    if (SHARE_ID.test(ref.id)) return this.fetchSharePlaylist(ref);
    if (COLLECTION_ID.test(ref.id)) return this.fetchWebCollection(ref);

    const songsUrl = `http://mobilecdn.kugou.com/api/v3/special/song?specialid=${ref.id}&page=1&pagesize=1000&version=9108`;
    const pageUrl = `https://www.kugou.com/yy/special/single/${ref.id}.html`;

    const [songs, page] = await Promise.all([
      fetchJson<KugouSongs>(songsUrl, { headers: { referer: 'http://m.kugou.com/' } }),
      fetchText(pageUrl, {
        headers: { referer: 'https://www.kugou.com/' },
        timeoutMs: 9000,
      }).catch(() => ''),
    ]);

    const list = songs.data?.info ?? [];
    if (!list.length) {
      throw new PlatformError(
        'NOT_FOUND',
        '没有找到这个酷狗歌单，或歌单里没有可读取的曲目。',
      );
    }

    const title = page.match(/<title>([^<]+)<\/title>/)?.[1] ?? '';
    const name = this.decode(title.split('_')[0]?.trim() || '未命名歌单');
    const description =
      page.match(/<meta\s+name="description"\s+content="([^"]*)"/i)?.[1] ?? null;
    const coverPath = page.match(/pic\\?\/softhead\\?\/\{size\}\\?\/([^"'\\]+)/)?.[1];
    const coverUrl = coverPath
      ? `https://imge.kugou.com/softhead/400/${coverPath.replace(/\\\//g, '/')}`
      : null;

    return {
      name,
      description: description ? this.decode(description) : null,
      coverUrl,
      creator: null,
      tracks: list.map((song) => this.toTrack(song)),
      warning: songs.data?.total && list.length < songs.data.total
        ? `酷狗公开数据提供了 ${list.length} / ${songs.data.total} 首曲目。`
        : undefined,
    };
  }

  private async fetchSharePlaylist(ref: ParsedRef): Promise<RemotePlaylist> {
    const html = await fetchText(`${MOBILE_ORIGIN}/songlist/${ref.id}/`, {
      headers: { referer: `${MOBILE_ORIGIN}/`, 'user-agent': MOBILE_UA },
    });
    const data = parseJson<KugouShare>(
      html.match(/<script\b[^>]*>\s*window\.\$output\s*=\s*(\{[\s\S]*?\})\s*;\s*<\/script>/i)?.[1],
    )?.info;
    const metadata = data?.listinfo;
    const songs = Array.isArray(data?.songs) ? data.songs : [];
    const tracks = songs.filter((song) => song.name?.trim()).map((song) => this.toTrack({
      filename: song.name,
      singername: song.singerinfo?.map((artist) => artist.name).filter(Boolean).join(' / ') || undefined,
      album_name: song.albuminfo?.name,
      duration: song.timelen ? song.timelen / 1000 : undefined,
      hash: song.hash,
    }));
    if (!tracks.length) {
      throw new PlatformError('NOT_FOUND', '酷狗分享页没有公开曲目，请检查歌单的分享权限。');
    }
    const total = metadata?.count ?? tracks.length;
    return {
      name: metadata?.name?.trim() || '酷狗音乐歌单',
      description: metadata?.intro || null,
      creator: metadata?.list_create_username || null,
      coverUrl: coverUrl(metadata?.pic),
      tracks,
      warning: tracks.length < total ? `酷狗分享页只公开了 ${tracks.length} / ${total} 首预览曲目。` : undefined,
    };
  }

  private async fetchWebCollection(ref: ParsedRef): Promise<RemotePlaylist> {
    const html = await fetchText(`${WEB_ORIGIN}/yy/special/single/${ref.id}.html`);
    const metadata = parseJson<KugouSpecialInfo>(html.match(/\bvar\s+specialInfo\s*=\s*(\{[^\r\n]*\})\s*;/)?.[1]);
    const songs = parseJson<KugouSong[]>(html.match(/\bvar\s+data\s*=\s*(\[[^\r\n]*\])\s*,\s*specialData\s*=/)?.[1]);
    if (!songs?.length) {
      throw new PlatformError('NOT_FOUND', '酷狗歌单网页没有公开曲目，请检查歌单链接。');
    }
    return {
      name: metadata?.name || '酷狗音乐歌单',
      description: metadata?.intro || null,
      creator: metadata?.nickname || null,
      coverUrl: coverUrl(metadata?.image),
      tracks: songs.map((song) => this.toTrack(song, true)),
      warning: `已导入酷狗网页公开的 ${songs.length} 首曲目，完整列表以酷狗 App 为准。`,
    };
  }

  async search(query: string, limit: number): Promise<SearchHit[]> {
    const response = await fetchJson<KugouSearch>(
      `http://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=${encodeURIComponent(query)}&page=1&pagesize=${limit}&showtype=1`,
      { headers: { referer: 'http://m.kugou.com/' } },
    );
    if (response.status !== 1 || !Array.isArray(response.data?.info)) {
      throw new PlatformError('UNAVAILABLE', '酷狗音乐暂时无法搜索曲库，请稍后再试。');
    }
    return response.data.info.map((song) => {
      const track = this.toTrack(song);
      const key = `${song.hash ?? ''}|${song.album_id ?? ''}|${song.album_audio_id ?? ''}`;
      return { ...track, sourceId: kugouTrackKey(key) ? key : track.sourceId };
    });
  }

  searchUrl(query: string): string {
    return `https://www.kugou.com/yy/html/search.html#searchType=song&searchKeyWord=${encodeURIComponent(query)}`;
  }

  private toTrack(song: KugouSong, durationInMilliseconds = false): RemoteTrack {
    const filename = song.filename ?? '';
    const split = filename.split(' - ');
    const title = song.songname ?? (split.length > 1 ? split.slice(1).join(' - ') : filename);
    const artist = song.singername ?? (split.length > 1 ? split[0] : '');
    return {
      title: title || '未知曲目',
      artist,
      album: song.album_name ?? song.albumname ?? null,
      durationMs: song.duration ? Math.round(durationInMilliseconds ? song.duration : song.duration * 1000) : null,
      sourceUrl: song.hash ? `https://www.kugou.com/song/#hash=${song.hash}` : null,
      sourceId: song.hash ?? null,
    };
  }

  private decode(value: string): string {
    return value
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .trim();
  }
}
