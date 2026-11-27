import assert from 'node:assert/strict';
import test from 'node:test';
import { KugouAdapter } from '../../src/platforms/adapters/kugou.adapter';
import { KuwoAdapter } from '../../src/platforms/adapters/kuwo.adapter';
import { KuwoSessionService } from '../../src/platforms/kuwo-session.service';

test('Kugou follows a share redirect and reports the number of public preview tracks', async (t) => {
  const adapter = new KugouAdapter();
  const shareUrl = 'https://m.kugou.com/songlist/gcid_3zp9j65cz2xz036/';
  t.mock.method(globalThis, 'fetch', async (input: string, options?: RequestInit) => {
    if (input === 'https://t1.kugou.com/test-share') {
      assert.equal(options?.redirect, 'manual');
      return new Response(null, { status: 302, headers: { location: `${shareUrl}?src_cid=share` } });
    }
    assert.equal(input, shareUrl);
    return new Response(`<script>window.$output = ${JSON.stringify({
      info: {
        listinfo: { name: '酷狗分享歌单', count: 42 },
        songs: [{ name: '歌手 - 曲目', singerinfo: [{ name: '歌手' }], timelen: 210259 }],
      },
    })};</script>`);
  });

  const ref = await adapter.resolveShortLink('https://t1.kugou.com/test-share');
  assert.ok(ref);
  assert.equal(ref.url, shareUrl);
  const playlist = await adapter.fetchPlaylist(ref);
  assert.equal(playlist.name, '酷狗分享歌单');
  assert.equal(playlist.tracks[0].title, '曲目');
  assert.equal(playlist.tracks[0].durationMs, 210259);
  assert.match(playlist.warning ?? '', /1 \/ 42/);
});

test('Kuwo reads subsequent pages of a shared playlist in source order', async (t) => {
  const adapter = new KuwoAdapter(new KuwoSessionService());
  const ref = adapter.parse('https://m.kuwo.cn/h5app/playlist/3246426784');
  assert.ok(ref);
  assert.equal(ref.url, 'https://www.kuwo.cn/playlist_detail/3246426784');
  const requestedPages: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input);
    assert.equal(url.searchParams.get('pid'), ref.id);
    assert.equal(url.searchParams.get('rn'), '100');
    const page = url.searchParams.get('pn') ?? '';
    requestedPages.push(page);
    const start = page === '1' ? 1 : 101;
    const length = page === '1' ? 100 : 1;
    return Response.json({ code: 200, data: {
      name: '酷我测试歌单',
      total: '101',
      musicList: Array.from({ length }, (_, index) => ({
        name: `曲目 ${start + index}`, artist: '歌手', rid: start + index, duration: 200,
      })),
    } });
  });

  const playlist = await adapter.fetchPlaylist(ref);
  assert.deepEqual(requestedPages, ['1', '2']);
  assert.equal(playlist.tracks.length, 101);
  assert.equal(playlist.tracks[100].title, '曲目 101');
  assert.equal(playlist.warning, undefined);
});
