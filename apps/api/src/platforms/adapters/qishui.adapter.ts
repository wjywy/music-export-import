import { Injectable } from '@nestjs/common';
import { PlatformError } from '../../common/platform-error';
import { PLATFORM_META } from '../../common/platforms';
import { ParsedRef, PlatformAdapter, RemotePlaylist, RemoteTrack, SearchHit } from '../adapter.interface';
import { fetchJson, readRedirectLocation } from '../http';

const SHARE_ORIGIN = 'https://music.douyin.com';
const SHARE_PATH = '/qishui/share/playlist';
const SHORT_ORIGIN = 'https://qishui.douyin.com';
const WEB_ORIGIN = 'https://www.qishui.com';
const PLAYLIST_API = 'https://api.qishui.com/luna/pc/playlist/detail';
const PAGE_SIZE = 100;
const MAX_PAGES = 100;

interface QishuiImage {
  urls?: string[];
}

interface QishuiTrack {
  id?: string;
  name?: string;
  artists?: { name?: string; simple_display_name?: string }[];
  album?: { name?: string; url_cover?: QishuiImage };
  duration?: number;
}

interface QishuiPlaylist {
  id?: string;
  title?: string;
  description?: string;
  owner?: { nickname?: string };
  url_cover?: QishuiImage;
  count_tracks?: number;
}

interface QishuiPage {
  playlist?: QishuiPlaylist;
  media_resources?: { entity?: { track_wrapper?: { track?: QishuiTrack } } }[];
  has_more?: boolean;
  next_cursor?: string;
  status_info?: { status_msg?: string };
}

function coverUrl(image?: QishuiImage): string | null {
  return image?.urls?.find((url) => url.startsWith('https://')) ?? null;
}

function parseUrl(url: string, base?: string): URL | null {
  try {
    return new URL(url, base);
  } catch {
    return null;
  }
}

@Injectable()
export class QishuiAdapter implements PlatformAdapter {
  readonly platform = 'qishui' as const;
  readonly meta = PLATFORM_META.qishui;

  parse(url: string): ParsedRef | null {
    const link = parseUrl(url);
    if (!link) return null;

    let id: string | null | undefined;
    if (link.origin === SHARE_ORIGIN && /^\/qishui\/share\/playlist\/?$/.test(link.pathname)) {
      id = link.searchParams.get('playlist_id');
    } else if (link.origin === WEB_ORIGIN || link.origin === 'https://qishui.com') {
      id = link.pathname.match(/^\/playlist\/(\d+)\/?$/)?.[1];
    }
    if (!id || !/^\d{1,20}$/.test(id)) return null;

    return { platform: this.platform, kind: 'playlist', id, url: `${SHARE_ORIGIN}${SHARE_PATH}?playlist_id=${id}` };
  }

  async resolveShortLink(url: string): Promise<ParsedRef | null> {
    const link = parseUrl(url);
    const path = link?.pathname.match(/^\/s\/([\w-]{1,80})\/?$/);
    if (link?.origin !== SHORT_ORIGIN || !path) return null;

    const shortUrl = `${SHORT_ORIGIN}/s/${path[1]}/`;
    const location = await readRedirectLocation(shortUrl);
    const target = location ? parseUrl(location, shortUrl) : null;
    const ref = target ? this.parse(target.href) : null;
    if (!ref) {
      throw new PlatformError('UNSUPPORTED_LINK', '这个汽水音乐短链接没有指向公开歌单，请重新分享歌单。');
    }
    return ref;
  }

  async fetchPlaylist(ref: ParsedRef): Promise<RemotePlaylist> {
    const tracks: RemoteTrack[] = [];
    let playlist: QishuiPlaylist | undefined;
    let cursor = '0';
    let finished = false;

    for (let index = 0; index < MAX_PAGES; index += 1) {
      const params = new URLSearchParams({
        aid: '386088',
        device_platform: 'web',
        channel: 'pc_web',
        playlist_id: ref.id,
        cursor,
        count: String(PAGE_SIZE),
      });
      const page = await fetchJson<QishuiPage>(`${PLAYLIST_API}?${params}`, {
        headers: { referer: `${WEB_ORIGIN}/` },
      });
      if (index === 0 && page.status_info?.status_msg === 'ERR_RESOURCE_NOT_FOUND') {
        throw new PlatformError('NOT_FOUND', '找不到这张汽水音乐歌单，请确认歌单仍可公开访问。');
      }
      if (page.playlist?.id !== ref.id || !Array.isArray(page.media_resources)) {
        throw new PlatformError('UNAVAILABLE', '汽水音乐未返回完整歌单，请稍后重试。');
      }

      playlist ??= page.playlist;
      for (const resource of page.media_resources) {
        const track = resource.entity?.track_wrapper?.track;
        if (!track?.name?.trim()) continue;
        tracks.push({
          title: track.name.trim(),
          artist: track.artists?.map((artist) => artist.name || artist.simple_display_name).filter(Boolean).join(' / ') ?? '',
          album: track.album?.name ?? null,
          durationMs: track.duration && Number.isSafeInteger(track.duration) && track.duration > 0
            ? track.duration
            : null,
          coverUrl: coverUrl(track.album?.url_cover),
          sourceId: track.id ?? null,
          sourceUrl: track.id && /^\d{1,20}$/.test(track.id)
            ? `${SHARE_ORIGIN}/qishui/share/track?track_id=${track.id}`
            : null,
        });
      }

      if (!page.has_more) {
        finished = true;
        break;
      }
      const next = page.next_cursor;
      if (!next || !/^\d+$/.test(next) || Number(next) <= Number(cursor)) break;
      cursor = next;
    }

    if (!finished) {
      throw new PlatformError('UNAVAILABLE', '汽水音乐歌单分页读取未完成，请稍后重试。');
    }
    if (!playlist || !tracks.length) {
      throw new PlatformError('NOT_FOUND', '这张汽水音乐歌单没有可导入的曲目。');
    }

    const expected = playlist.count_tracks ?? tracks.length;
    return {
      name: playlist.title?.trim() || '汽水音乐歌单',
      description: playlist.description ?? null,
      coverUrl: coverUrl(playlist.url_cover),
      creator: playlist.owner?.nickname ?? null,
      tracks,
      warning: tracks.length < expected
        ? `汽水音乐公开数据提供了 ${tracks.length} / ${expected} 首曲目。`
        : undefined,
    };
  }

  async search(): Promise<SearchHit[]> {
    throw new PlatformError('UNSUPPORTED_LINK', '汽水音乐目前仅支持读取公开歌单。');
  }

  searchUrl(): string {
    return WEB_ORIGIN;
  }
}
