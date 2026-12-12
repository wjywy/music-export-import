import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import { AccountsService } from '../../src/accounts/accounts.service';
import { QqAccountService } from '../../src/accounts/qq-account.service';
import { PlatformError } from '../../src/common/platform-error';
import { PlaylistsService } from '../../src/playlists/playlists.service';
import { QQAdapter } from '../../src/platforms/adapters/qq.adapter';
import { MatchingService } from '../../src/platforms/matching.service';

const sdk = require('@yakult-green-tea/qq-music-api/serverless') as {
  handleRequest(request: Request): Promise<Response>;
};
const song = { songname: '测试', songmid: 'abc123', singer: [{ name: '歌手' }], interval: 180 };
const ok = () => Response.json({ code: 0, data: { song: { list: [song] } } });

test('a web 500 is retried once and a valid empty list does not trigger the fallback', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (calls === 1) return new Response('', { status: 500 });
    return calls === 2 ? ok() : Response.json({ code: 0, data: { song: { list: [] } } });
  });
  const qq = new QQAdapter();
  assert.equal((await qq.search('测试', 8))[0].sourceId, 'abc123');
  assert.deepEqual(await qq.search('未发行', 8), []);
  assert.equal(calls, 3);
});

test('invalid web data uses the SDK public catalog, recovers to web after cooldown and logs no queries', async (t) => {
  const logs: string[] = [];
  const calls: string[] = [];
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(Logger.prototype, 'warn', (line: string) => logs.push(line));
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const host = new URL(url).host;
    calls.push(host);
    if (host === 'c.y.qq.com') return calls.length === 1 ? Response.json({ code: 9 }) : ok();
    const req = JSON.parse(String(init.body)).req_0;
    assert.equal(req.method, 'DoSearchForQQMusicLite');
    assert.equal(req.param.query.length, 59);
    assert.equal(req.param.num_per_page, 20);
    assert.equal(req.param.query.includes('\ufffd'), false);
    const item = { mid: 'testMid', title: '测试', singer: song.singer, album: { title: '专辑' }, interval: 180 };
    return Response.json({ code: 0, req_0: { code: 0, data: { meta: {}, body: { item_song: [item] } } } });
  });
  const qq = new QQAdapter();
  const query = 'private'.padEnd(59, 'x') + '🎵';
  const [hit] = await qq.search(query, 30);
  assert.deepEqual(hit, { title: '测试', artist: '歌手', durationMs: 180000, album: '专辑',
    sourceId: 'testMid', sourceUrl: 'https://y.qq.com/n/ryqq/songDetail/testMid' });
  await qq.search(query, 30);
  now += 31_000;
  assert.equal((await qq.search(query, 30))[0].sourceId, 'abc123');
  assert.deepEqual(calls, ['c.y.qq.com', 'u.y.qq.com', 'u.y.qq.com', 'c.y.qq.com']);
  assert.ok(logs.some(line => line.includes('action=fallback')));
  assert.doesNotMatch(logs.join(' '), /private|🎵/);
});

test('429 pauses even queued requests, allows recovery and never retries through a second endpoint', async (t) => {
  let now = Date.now(), attempts = 0, fallback = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async () => {
    attempts++;
    return attempts === 1 ? new Response(null, { status: 429 }) : ok();
  });
  const qq = new QQAdapter();
  const search = () => qq.search('测试', 8, { qqCatalog: async () => { fallback++; throw new Error(); } });
  for (let i = 0; i < 3; i++) await assert.rejects(search, { code: 'RATE_LIMITED' });
  assert.equal(attempts, 1);
  assert.equal(fallback, 0);
  now += 31_000;
  assert.equal((await search()).length, 1);
});

test('a sustained dual outage stops requests and never converts malformed data into a miss', async (t) => {
  const qq = new QQAdapter();
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 0, data: { song: { list: [null] } } }));
  const qqCatalog = async () => {
    attempts++;
    return { status: 200, body: { code: 200, items: [{ mid: '0', title: '坏数据' }] } };
  };
  for (let i = 0; i < 120; i++) {
    await assert.rejects(qq.search('测试', 8, { qqCatalog }), { code: 'UNAVAILABLE' });
  }
  assert.equal(attempts, 3);
});

test('global QQ search concurrency is bounded across independent callers', async (t) => {
  let active = 0, peak = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    peak = Math.max(++active, peak);
    await delay(5);
    active--;
    return ok();
  });
  const qq = new QQAdapter();
  const hits = await Promise.all(Array.from({ length: 18 }, (_, i) => qq.search(String(i), 8)));
  assert.equal(peak, 4);
  assert.ok(hits.every(list => list[0].sourceId === 'abc123'));
});

test('a failed refinement keeps a passing candidate, but a low score stays retryable', async () => {
  const matcher = new MatchingService({ get: () => ({ search: async (q: string) => {
    if (!q.includes(' ')) throw new PlatformError('UNAVAILABLE', 'failed');
    return [{ title: '测试', artist: '', sourceId: 'abc' }];
  } }) } as never);
  assert.equal((await matcher.best('qq', { title: '测试', artist: '歌手' })).hit?.sourceId, 'abc');
  await assert.rejects(matcher.best('qq', { title: '其他', artist: '歌手' }), { code: 'UNAVAILABLE' });
});

test('120-song migration survives persistent web 500s, scopes its SDK session and creates only one playlist', async (t) => {
  const qq = new QQAdapter();
  const matcher = new MatchingService({ get: () => qq } as never);
  const items = Array.from({ length: 120 }, (_, index) => ({
    id: String(index + 1), title: '曲目' + (index + 1), artist: '歌手', position: index, sourcePlatform: 'apple',
  }));
  const records: Array<{ itemId: string; remoteId: string }> = [];
  const playlists = new PlaylistsService(
    { findOne: async () => ({ ownerId: 'owner', id: 'p' }) } as never,
    { find: async () => items } as never,
    { find: async () => records, create: (value: object) => ({ ...value }),
      save: async (value: typeof records[number]) => records.push(value) } as never,
    { find: async () => [] } as never, {} as never, matcher,
  );
  playlists.getDetail = async () => ({ title: 'Apple Music 歌单', items: items.map(item => ({
    ...item, matches: records.filter(r => r.itemId === item.id),
  })) }) as never;
  let web = 0, creates = 0;
  const queries: string[] = [], batches: number[] = [];
  const sessions: Array<string | null> = [];
  t.mock.method(globalThis, 'fetch', async () => {
    web++;
    return new Response(null, { status: 500 });
  });
  t.mock.method(sdk, 'handleRequest', async (request: Request) => {
    const url = new URL(request.url);
    sessions.push(request.headers.get('x-qq-session'));
    if (url.pathname === '/search') {
      const query = url.searchParams.get('keyword')!;
      queries.push(query);
      const title = query.split(' ')[0];
      return Response.json({ code: 200, items: [{ title, mid: title.slice(2), singer: song.singer }] });
    }
    if (url.pathname === '/user/playlist/create') {
      creates++;
      return Response.json({ code: 200, data: { tid: 42 } });
    }
    assert.equal(url.pathname, '/user/playlist/tracks');
    const body = await request.json() as { songs: unknown[] };
    batches.push(body.songs.length);
    return Response.json({ code: 200, data: { changed: true } });
  });
  const account = new QqAccountService({
    findOne: async (opts: {where: {userId: string}}) => ({ encryptedToken: opts.where.userId }),
  } as never, { decrypt: (owner: string) => JSON.stringify({ token: owner + '-session' }) } as never);
  const service = new AccountsService({} as never, account, playlists, {} as never, {} as never);
  const progress: number[] = [];
  const result = await service.push('owner', 'p', 'qq', undefined, (stage, completed) => {
    if (stage === 'matching') progress.push(completed);
  });
  assert.equal(result.added, 120);
  assert.deepEqual(progress, Array.from({ length: 121 }, (_, i) => i));
  assert.equal(records.length, 120);
  assert.ok(web >= 3 && web <= 6);
  assert.equal(new Set(queries).size, 120);
  assert.ok(queries.every(q => q.startsWith('曲目')));
  assert.equal(creates, 1);
  assert.deepEqual(batches, [100, 20]);
  assert.ok(sessions.every(value => value === 'owner-session'));
  await qq.search('曲目1', 8, await account.searchOptions('second'));
  await qq.search('曲目1', 8);
  assert.deepEqual(sessions.slice(-2), ['second-session', null]);
});
