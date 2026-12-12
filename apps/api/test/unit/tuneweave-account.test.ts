import assert from 'node:assert/strict';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import test, { TestContext } from 'node:test';
import { ConfigService } from '@nestjs/config';
import { PlatformCredential } from '../../src/common/entities/platform-credential.entity';
import { CredentialCipher } from '../../src/platforms/credential-cipher.service';
import { TuneWeaveAccountService } from '../../src/accounts/tuneweave-account.service';
import { TuneWeaveClient } from '../../src/accounts/tuneweave.client';
import type { PlaylistDetail } from '../../src/playlists/playlists.service';

type Platform = 'kuwo' | 'qishui';
type Route = (request: IncomingMessage, body: Record<string, unknown>, response: ServerResponse) => unknown;

function login(platform: 'kuwo' | 'soda') {
  return {
    state: 'confirmed',
    caller_credential: { format: 'tuneweave_credential_v1', platform, value: 'twc1_initial' },
    profile: { platform, user_id: '42', authenticated: true, nickname: '测试账户' },
  };
}

async function setup(t: TestContext, route: Route) {
  const requests: string[] = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push(request.url ?? '');
    try {
      response.setHeader('Content-Type', 'application/json');
      const data = await route(request, body ? JSON.parse(body) : {}, response);
      if (!response.writableEnded) response.end(JSON.stringify({ ok: true, data }));
    } catch (error) {
      response.statusCode = 500;
      response.end(JSON.stringify({ ok: false, error: { code: 'fixture_failed' } }));
      assert.fail(error instanceof Error ? error.message : 'Unexpected fixture failure');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const config = new ConfigService({
    TUNEWEAVE_URL: `http://127.0.0.1:${address.port}`, TUNEWEAVE_SODA_ENABLED: 'true',
  });
  const rows = new Map<string, PlatformCredential>();
  const credentials = {
    async findOneBy({ userId, platform }: PlatformCredential) {
      const row = rows.get(`${userId}:${platform}`);
      return row ? { ...row } : null;
    },
    async upsert(row: PlatformCredential) {
      const id = `${row.userId}:${row.platform}`;
      rows.set(id, { ...row, id, createdAt: new Date() });
    },
    async update(condition: Partial<PlatformCredential>, patch: Partial<PlatformCredential>) {
      const row = rows.get(condition.id!);
      if (!row || row.encryptedToken !== condition.encryptedToken) return { affected: 0 };
      Object.assign(row, patch);
      return { affected: 1 };
    },
    async delete(condition: Partial<PlatformCredential>) {
      const key = condition.id ?? `${condition.userId}:${condition.platform}`;
      if (!condition.encryptedToken || rows.get(key)?.encryptedToken === condition.encryptedToken) rows.delete(key);
    },
  };
  const cipher = new CredentialCipher(config);
  const service = new TuneWeaveAccountService(new TuneWeaveClient(config), credentials as never, cipher);
  const connect = async (platform: Platform, userId = 'alice') => {
    await credentials.upsert({ userId, platform, encryptedToken: cipher.encrypt(JSON.stringify({
      credential: 'twc1_initial', nickname: null,
    })) } as PlatformCredential);
  };
  return { service, requests, rows, connect };
}

function detail(platform?: Platform, size = 2): PlaylistDetail {
  return {
    id: 'test', title: '测试歌单', description: null, coverUrl: null, sourcePlatform: platform ?? null,
    sourceUrl: null, visibility: 'private', createdAt: new Date(0), updatedAt: new Date(0), itemCount: size, matches: {},
    items: Array.from({ length: size }, (_, index) => ({
      id: String(index), position: index, title: `歌曲${index + 1}`, artist: '歌手', durationMs: 180_000,
      album: null, coverUrl: null, matches: [], sourcePlatform: platform ?? null,
      sourceUrl: platform === 'qishui' ? `https://qishui.douyin.com/qishui/share/track?track_id=${index + 1}` : null,
    })),
  };
}

test('allows the private Docker TuneWeave origin and requires HTTPS for other remote hosts', () => {
  const client = new TuneWeaveClient(new ConfigService({ TUNEWEAVE_URL: 'http://tuneweave:7832' }));
  assert.equal(client.available('kuwo'), true);
  for (const origin of ['http://tuneweave:8080', 'http://tuneweave.example.com:7832', 'http://192.168.1.2:7832']) {
    assert.throws(() => new TuneWeaveClient(new ConfigService({ TUNEWEAVE_URL: origin })), /HTTPS origin/);
  }
});

test('isolates TuneWeave QR and SMS transactions and encrypts confirmed credentials', async (t) => {
  const image = `data:image/png;base64,${'A'.repeat(3_000)}`;
  const { service, requests, rows } = await setup(t, (request, body) => {
    switch (request.url) {
      case '/v1/auth/qr':
        assert.deepEqual(body, { platform: 'soda', credential_mode: 'client' });
        return { transaction_id: 'upstream-qr', url: image, image_data_url: image };
      case '/v1/auth/qr/upstream-qr': return login('soda');
      case '/v1/auth/challenges':
        assert.equal(body.allow_account_creation, true);
        assert.equal(body.credential_mode, 'client');
        return { transaction_id: 'upstream-sms', state: 'waiting' };
      case '/v1/auth/challenges/upstream-sms/verify':
        assert.deepEqual(body, { code: '12345' });
        return login('kuwo');
      default: assert.fail('Unexpected request');
    }
  });
  const qr = await service.startQr('alice');
  assert.equal(qr.image, image);
  assert.notEqual(qr.key, 'upstream-qr');
  assert.deepEqual(await service.checkQr('bob', qr.key), { status: 'expired' });
  assert.equal((await service.checkQr('alice', qr.key)).status, 'authorized');
  assert.equal((await service.status('alice', 'qishui')).connected, true);
  assert.ok(!rows.get('alice:qishui')?.encryptedToken.includes('twc1_initial'));

  await assert.rejects(service.startSms('alice', '13800000000', false), /先确认/);
  const sms = await service.startSms('alice', '13800000000', true);
  await assert.rejects(service.startSms('alice', '13800000000', true), /频繁/);
  await assert.rejects(service.verifySms('bob', sms.key, '12345'), /已失效/);
  assert.equal((await service.verifySms('alice', sms.key, '12345')).status, 'authorized');
  await assert.rejects(service.verifySms('alice', sms.key, '12345'), /已失效/);
  assert.equal(requests.filter((path) => path.endsWith('/verify')).length, 1);
  await service.disconnect('alice', 'kuwo');
  assert.equal((await service.status('alice', 'kuwo')).connected, false);
});

test('matches Kuwo public search, requires public consent, writes by account and restores source order', async (t) => {
  const { service, requests, connect } = await setup(t, (request, body) => {
    if (request.url?.startsWith('/v1/search?')) {
      assert.equal(request.headers['x-tuneweave-credential'], undefined);
      const title = new URL(request.url, 'http://127.0.0.1').searchParams.get('q')?.split(' ')[0];
      return [{ type: 'track', data: {
        id: title?.endsWith('1') ? '1' : '2', platform: 'kuwo', name: title,
        artists: [{ name: '歌手' }], duration_ms: 180_000,
      } }];
    }
    assert.equal(request.headers['x-tuneweave-credential'], 'twc1_initial');
    const refs = ['kuwo:1', 'kuwo:2'];
    switch (request.url) {
      case '/v1/playlists':
        assert.equal(body.visibility, 'public');
        return { playlist_ref: 'kuwo:80', playlist: { id: '80', name: body.name, track_count: 0 } };
      case '/v1/playlists/kuwo:80/tracks':
        assert.deepEqual(body.refs, refs);
        return { playlist_ref: 'kuwo:80', item_refs: refs, cloud_track_count: 2 };
      case '/v1/playlists/kuwo:80/tracks/order':
        assert.equal(request.method, 'PUT');
        assert.deepEqual(body.refs, refs);
        return { playlist_ref: 'kuwo:80', track_refs: refs };
      default: assert.fail('Unexpected request');
    }
  });
  await connect('kuwo');
  await assert.rejects(service.push('alice', 'kuwo', detail()), /先确认公开/);
  await assert.rejects(service.push('bob', 'kuwo', detail(), undefined, true), /先连接/);
  assert.equal(requests.length, 0);
  const result = await service.push('alice', 'kuwo', detail(), undefined, true);
  assert.deepEqual(result, {
    platform: 'kuwo', playlistId: '80', name: '测试歌单 · 渡口', url: 'https://www.kuwo.cn/playlist_detail/80',
    added: 2, skipped: 0, failed: 0,
  });
});

test('ends a Soda QR when the platform only offers a code sent to the user', async (t) => {
  const { service, requests, rows } = await setup(t, (request, body) => {
    if (request.url === '/v1/auth/qr') return { transaction_id: 'upstream-qr', url: 'https://example.com/qr' };
    assert.equal(request.url, '/v1/auth/qr/upstream-qr');
    assert.equal(request.method, 'GET');
    assert.deepEqual(body, {});
    return { state: 'verification_required', verification: { methods: ['sms'], masked_destination: '139****1234' } };
  });
  const qr = await service.startQr('alice');
  await assert.rejects(service.verifyQr('alice', qr.key), /还未收到汽水的手动短信验证信息/);
  const state = await service.checkQr('alice', qr.key);
  assert.equal(state.status, 'failed');
  assert.match(state.message ?? '', /在汽水音乐或抖音 App 完成账号验证/);
  assert.equal(state.verification, undefined);
  assert.deepEqual(await service.checkQr('alice', qr.key), { status: 'expired' });
  assert.deepEqual(await service.verifyQr('alice', qr.key), { status: 'expired' });
  assert.ok(!rows.has('alice:qishui'));
  assert.deepEqual(requests, ['/v1/auth/qr', '/v1/auth/qr/upstream-qr']);
});

test('continues polling Soda after it accepts an outgoing SMS', async (t) => {
  let verified = false;
  const { service } = await setup(t, (request, body) => {
    if (request.url === '/v1/auth/qr') return { transaction_id: 'upstream-qr', url: 'https://example.com/qr' };
    if (request.url === '/v1/auth/qr/upstream-qr/verification') {
      assert.deepEqual(body, { action: 'verify_up_sms' });
      verified = true;
      return { state: 'scanned' };
    }
    if (verified) return login('soda');
    return { state: 'verification_required', verification: {
      methods: ['up_sms'], up_sms: { destination: '10612345', message: '短信内容' },
    } };
  });
  const qr = await service.startQr('alice');
  const state = await service.checkQr('alice', qr.key);
  assert.deepEqual(state.verification?.outgoingSms, { destination: '10612345', message: '短信内容' });
  assert.deepEqual(await service.verifyQr('alice', qr.key), { status: 'scanned' });
  assert.equal((await service.checkQr('alice', qr.key)).status, 'authorized');
});

test('verifies Soda privacy before writing and counts only tracks found by the readback', async (t) => {
  const { service, requests, connect } = await setup(t, (request, body, response) => {
    if (request.url === '/v1/playlists') {
      assert.equal(body.visibility, 'private');
      assert.equal(request.headers['x-tuneweave-credential'], 'twc1_initial');
      response.setHeader('x-tuneweave-updated-credential', 'soda=twc1_rotated');
      return { playlist_ref: 'soda:80', playlist: { id: '80', name: body.name, track_count: 0 } };
    }
    assert.equal(request.headers['x-tuneweave-credential'], 'twc1_rotated');
    if (request.url === '/v1/playlists/soda:80') {
      assert.equal(request.method, 'GET');
      return { id: '80', ref: 'soda:80', name: '测试歌单 · 渡口', track_count: 0,
        extensions: { is_private: true } };
    }
    if (request.url === '/v1/playlists/soda:80/tracks?limit=100&offset=0') {
      assert.equal(request.method, 'GET');
      return [
        { id: '1', ref: 'soda:1', platform: 'soda' },
        { id: '1', ref: 'soda:1', platform: 'soda' },
        { id: '2', ref: 'soda:2', platform: 'soda' },
        { id: '3', ref: 'soda:3', platform: 'kuwo' },
        { id: '5', ref: 'soda:4', platform: 'soda' },
        { id: '101', ref: 'soda:101', platform: 'soda' },
      ];
    }
    assert.equal(request.url, '/v1/playlists/soda:80/tracks');
    assert.equal(request.method, 'POST');
    const refs = body.refs as string[];
    assert.equal(refs.length, 100);
    return { playlist_ref: 'soda:80', item_refs: refs, cloud_track_count: 99 };
  });
  await connect('qishui');
  const result = await service.push('alice', 'qishui', detail('qishui', 102));
  assert.equal(result.added, 2);
  assert.equal(result.unverified, 98);
  assert.equal(result.failed, 2);
  assert.equal(result.url, null);
  assert.deepEqual(requests, ['/v1/playlists', '/v1/playlists/soda:80', '/v1/playlists/soda:80/tracks',
    ...Array<string>(3).fill('/v1/playlists/soda:80/tracks?limit=100&offset=0')]);
  assert.equal(result.trackIssues?.filter((item) => item.reason === 'unverified').length, 98);
  assert.equal(result.trackIssues?.[0].title, '歌曲3');
  assert.deepEqual(result.trackIssues?.slice(-2).map((item) => [item.title, item.reason]), [
    ['歌曲101', 'not_written'], ['歌曲102', 'not_written'],
  ]);
});

test('retries a transient Soda readback after an uncertain write and confirms the batch without submitting again', async (t) => {
  const playlist = { id: '80', ref: 'soda:80', name: '测试歌单 · 渡口', track_count: 0,
    extensions: { is_private: true } };
  let reads = 0;
  const submissions: string[][] = [];
  const { service, connect } = await setup(t, (request, body, response) => {
    assert.equal(request.headers['x-tuneweave-credential'], 'twc1_initial');
    if (request.url === '/v1/playlists') return { playlist_ref: playlist.ref, playlist };
    if (request.url === `/v1/playlists/${playlist.ref}`) return playlist;
    if (request.url === `/v1/playlists/${playlist.ref}/tracks`) {
      assert.equal(request.method, 'POST');
      const refs = body.refs as string[];
      submissions.push(refs);
      if (submissions.length === 1) return { playlist_ref: playlist.ref, item_refs: refs, cloud_track_count: 100 };
      response.statusCode = 502;
      response.end(JSON.stringify({ ok: false, error: { code: 'upstream_error', details: { write_outcome: 'unconfirmed' } } }));
      return;
    }
    assert.equal(request.method, 'GET');
    assert.equal(request.url, `/v1/playlists/${playlist.ref}/tracks?limit=63&offset=100`);
    if (++reads === 1) {
      response.statusCode = 502;
      response.end(JSON.stringify({ ok: false, error: { code: 'upstream_error' } }));
      return;
    }
    return submissions[1].map((ref) => ({ id: ref.slice(5), ref, platform: 'soda' }));
  });
  await connect('qishui');
  const progress: [string, number, number][] = [];
  const result = await service.push('alice', 'qishui', detail('qishui', 163), undefined, false,
    (...event) => progress.push(event));
  assert.deepEqual(result, {
    platform: 'qishui', playlistId: '80', name: playlist.name, url: null, added: 163, skipped: 0, failed: 0,
  });
  assert.deepEqual(progress.filter(([stage]) => stage === 'verifying'), [['verifying', 100, 163], ['verifying', 163, 163]]);
  assert.equal(reads, 2);
  assert.deepEqual(submissions.map((refs) => refs.length), [100, 63]);
});

test('resumes one existing private Soda playlist and names unmatched tracks', async (t) => {
  const empty = { id: '80', ref: 'soda:80', name: '测试歌单 · 渡口', track_count: 0 };
  const { service, requests, connect } = await setup(t, (request, body) => {
    switch (request.url) {
      case '/v1/account/playlists?platform=soda&limit=100&offset=0':
        return [{ ...empty, track_count: null, extensions: { library_section: 'created' } }];
      case '/v1/playlists/soda:80':
        return { ...empty, extensions: { is_private: true } };
      case '/v1/playlists/soda:80/tracks':
        assert.deepEqual(body.refs, ['soda:1']);
        return { playlist_ref: 'soda:80', item_refs: ['soda:1'], cloud_track_count: 1 };
      default:
        assert.ok(request.url?.startsWith('/v1/search?'));
        return [];
    }
  });
  const playlist = detail('qishui');
  playlist.items[1].sourceUrl = null;
  await connect('qishui');
  const result = await service.push('alice', 'qishui', playlist, undefined, false, undefined, true);
  assert.equal(result.playlistId, '80');
  assert.equal(result.added, 1);
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.trackIssues, [{ title: '歌曲2', artist: '歌手', position: 1, reason: 'unmatched' }]);
  assert.equal(requests.includes('/v1/playlists'), false);
});

test('never submits Soda tracks before an explicitly private readback', async (t) => {
  const empty = { id: '80', ref: 'soda:80', name: '测试歌单 · 渡口', track_count: 0 };
  const { service, requests, connect } = await setup(t, (request) => {
    assert.ok(request.url === '/v1/playlists' || request.url === '/v1/playlists/soda:80');
    return request.url === '/v1/playlists' ? { playlist_ref: 'soda:80', playlist: empty } : empty;
  });
  await connect('qishui');
  const result = await service.push('alice', 'qishui', detail('qishui'));
  assert.equal(result.added, 0);
  assert.equal(result.failed, 2);
  assert.ok(result.trackIssues?.every((issue) => issue.reason === 'privacy_unconfirmed'));
  assert.deepEqual(requests, ['/v1/playlists', '/v1/playlists/soda:80']);
});

test('Soda searches public tracks concurrently and serializes credential-aware fallbacks', async (t) => {
  let publicActive = 0;
  let peakPublic = 0;
  let privateActive = 0;
  let privateToken = 'twc1_initial';
  const publicQueries: number[] = [];
  const privateQueries: number[] = [];
  const { service, connect } = await setup(t, async (request, body, response) => {
    if (request.url?.startsWith('/v1/search?')) {
      const q = new URL(request.url, 'http://localhost').searchParams.get('q') ?? '';
      const index = Number(q.match(/^歌曲(\d+)/)?.[1]);
      assert.ok(index > 0);
      const credential = request.headers['x-tuneweave-credential'];
      if (credential) {
        assert.equal(credential, privateToken);
        assert.equal(privateActive, 0);
        privateActive += 1;
        privateQueries.push(index);
        await new Promise((resolve) => setTimeout(resolve, 20));
        privateActive -= 1;
        privateToken = `twc1_update${privateQueries.length}`;
        response.setHeader('x-tuneweave-updated-credential', `soda=${privateToken}`);
      } else {
        publicQueries.push(index);
        publicActive += 1;
        peakPublic = Math.max(publicActive, peakPublic);
        await new Promise((resolve) => setTimeout(resolve, 15));
        publicActive -= 1;
        if (index === 2) return [];
        if (index === 3) {
          response.statusCode = 502;
          return [];
        }
      }
      return [{ type: 'track', data: { id: String(index), platform: 'soda',
        name: `歌曲${index}`, artists: [{ name: '歌手' }], duration_ms: 180_000 } }];
    }
    assert.equal(request.headers['x-tuneweave-credential'], privateToken);
    const empty = { id: '80', ref: 'soda:80', name: '测试歌单 · 渡口', track_count: 0 };
    if (request.url === '/v1/playlists') return { playlist_ref: 'soda:80', playlist: empty };
    if (request.url === '/v1/playlists/soda:80') return { ...empty, extensions: { is_private: true } };
    assert.equal(request.url, '/v1/playlists/soda:80/tracks');
    assert.deepEqual(body.refs, Array.from({ length: 8 }, (_, index) => `soda:${index + 1}`));
    return { playlist_ref: 'soda:80', item_refs: body.refs, cloud_track_count: 8 };
  });
  const playlist = detail(undefined, 8);
  playlist.items.push({ ...playlist.items[0], id: 'duplicate', position: 8 });
  await connect('qishui');
  const progress: number[] = [];
  const result = await service.push('alice', 'qishui', playlist, undefined, false, (stage, count) => {
    if (stage === 'matching') progress.push(count);
  });
  assert.equal(result.added, 8);
  assert.equal(result.skipped, 1);
  assert.deepEqual(publicQueries.sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(privateQueries.sort((a, b) => a - b), [2, 3]);
  assert.equal(peakPublic, 4);
  assert.equal(progress.at(-1), 9);
  assert.deepEqual(progress, [...progress].sort((a, b) => a - b));
});

test('Soda reuses hits and short-lived misses only for the same account connection', async (t) => {
  let searchCount = 0;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { service, connect } = await setup(t, (request, body) => {
    if (request.url?.startsWith('/v1/search?')) {
      searchCount += 1;
      const q = new URL(request.url, 'http://localhost').searchParams.get('q') ?? '';
      if (q.startsWith('歌曲2')) return [];
      return [{ type: 'track', data: {
        id: '1', platform: 'soda', name: '歌曲1', artists: [{ name: '歌手' }], duration_ms: 180_000,
      } }];
    }
    const empty = { id: '80', ref: 'soda:80', name: '测试歌单 · 渡口', track_count: 0 };
    if (request.url === '/v1/playlists') return { playlist_ref: 'soda:80', playlist: empty };
    if (request.url === '/v1/playlists/soda:80') return { ...empty, extensions: { is_private: true } };
    assert.equal(request.url, '/v1/playlists/soda:80/tracks');
    assert.deepEqual(body.refs, ['soda:1']);
    return { playlist_ref: 'soda:80', item_refs: body.refs, cloud_track_count: 1 };
  });
  const playlist = detail();
  await connect('qishui');
  const first = await service.push('alice', 'qishui', playlist);
  assert.equal(searchCount, 3);
  assert.equal(first.added, 1);
  assert.equal(first.skipped, 1);
  assert.deepEqual(await service.push('alice', 'qishui', playlist), first);
  assert.equal(searchCount, 3);

  await connect('qishui', 'bob');
  await service.push('bob', 'qishui', playlist);
  assert.equal(searchCount, 6);

  now += 2 * 60_000 + 1;
  assert.deepEqual(await service.push('alice', 'qishui', playlist), first);
  assert.equal(searchCount, 8);

  await service.disconnect('alice', 'qishui');
  await connect('qishui');
  await service.push('alice', 'qishui', playlist);
  assert.equal(searchCount, 11);
});

test('Kuwo retries the timed-out GET once, without repeating playlist creation', async (t) => {
  let searches = 0;
  const { service, requests, connect } = await setup(t, (request, body, response) => {
    if (request.url?.startsWith('/v1/search?')) {
      assert.equal(request.method, 'GET');
      if (++searches === 1) {
        response.statusCode = 504;
        response.end(JSON.stringify({ ok: false, error: { code: 'upstream_timeout', retryable: true } }));
        return;
      }
      return [{ type: 'track', data: {
        id: '1', platform: 'kuwo', name: '歌曲1', artists: [{ name: '歌手' }], duration_ms: 180_000,
      } }];
    }
    assert.equal(request.url, '/v1/playlists');
    assert.equal(request.method, 'POST');
    assert.equal(body.visibility, 'public');
    response.statusCode = 502;
    response.end(JSON.stringify({ ok: false, error: { code: 'upstream_error', retryable: false } }));
  });
  await connect('kuwo');
  await assert.rejects(service.push('alice', 'kuwo', detail(undefined, 1), undefined, true), /平台暂时/);
  assert.equal(searches, 2);
  assert.equal(requests[0], requests[1]);
  assert.equal(requests.filter(path => path === '/v1/playlists').length, 1);
});

test('Kuwo never retries a non-retryable timeout or writes when the search failed', async (t) => {
  const { service, requests, connect } = await setup(t, (request, _body, response) => {
    assert.equal(request.method, 'GET');
    response.statusCode = 504;
    response.end(JSON.stringify({ ok: false, error: { code: 'upstream_timeout', retryable: false } }));
  });
  await connect('kuwo');
  await assert.rejects(service.push('alice', 'kuwo', detail(), undefined, true), /平台暂时/);
  assert.equal(requests.length, 1);
});

function kuwoDetail(size: number) {
  const playlist = detail('kuwo', size);
  for (const [index, item] of playlist.items.entries()) {
    item.sourceUrl = 'https://www.kuwo.cn/play_detail/' + (index + 1);
  }
  return playlist;
}

function kuwoTracks(refs: string[]) {
  return refs.map(ref => ({ id: ref.slice(5), platform: 'kuwo', ref }));
}

function uncertainKuwoWrite(response: ServerResponse) {
  response.statusCode = 502;
  response.end(JSON.stringify({ ok: false, error: {
    code: 'upstream_error', retryable: false, details: { write_outcome: 'unconfirmed' },
  } }));
}

test('Kuwo reads again after a 502, continues only unsent songs and never replays the batch', async (t) => {
  const batches: string[][] = [];
  let reads = 0;
  const { service, connect } = await setup(t, (request, body, response) => {
    if (request.url === '/v1/playlists') {
      return { playlist_ref: 'kuwo:80', playlist: { id: '80', name: body.name, track_count: 0 } };
    }
    if (request.method === 'GET') {
      assert.equal(request.url, '/v1/playlists/kuwo:80/tracks?limit=100&offset=0');
      if (++reads === 1) {
        response.setHeader('x-tuneweave-updated-credential', 'kuwo=twc1_rotated');
        return [];
      }
      assert.equal(request.headers['x-tuneweave-credential'], 'twc1_rotated');
      return kuwoTracks(batches[0]).reverse();
    }
    if (request.method === 'PUT') {
      assert.equal(request.url, '/v1/playlists/kuwo:80/tracks/order');
      assert.deepEqual(body.refs, batches.flat());
      return { playlist_ref: 'kuwo:80', track_refs: body.refs };
    }
    assert.equal(request.url, '/v1/playlists/kuwo:80/tracks');
    batches.push(body.refs as string[]);
    if (batches.length === 1) return uncertainKuwoWrite(response);
    assert.equal(request.headers['x-tuneweave-credential'], 'twc1_rotated');
    return { playlist_ref: 'kuwo:80', cloud_track_count: 123, item_refs: body.refs };
  });
  await connect('kuwo');
  const result = await service.push('alice', 'kuwo', kuwoDetail(123), undefined, true);
  assert.equal(reads, 2);
  assert.equal(result.added, 123);
  assert.equal(result.failed, 0);
  assert.equal(result.unverified, undefined);
  assert.deepEqual(batches.map(batch => batch.length), [100, 23]);
  assert.equal(new Set(batches.flat()).size, 123);
});

for (const placement of ['start', 'end']) {
  test('Kuwo verifies a later batch at the ' + placement + ' of the playlist before restoring order', async (t) => {
    const batches: string[][] = [];
    const offsets: number[] = [];
    const { service, connect } = await setup(t, (request, body, response) => {
      if (request.url === '/v1/playlists') {
        return { playlist_ref: 'kuwo:80', playlist: { id: '80', name: body.name, track_count: 0 } };
      }
      if (request.method === 'POST') {
        batches.push(body.refs as string[]);
        if (batches.length === 1) return { playlist_ref: 'kuwo:80', cloud_track_count: 100, item_refs: body.refs };
        return uncertainKuwoWrite(response);
      }
      if (request.method === 'PUT') return { playlist_ref: 'kuwo:80', track_refs: body.refs };
      assert.equal(request.method, 'GET');
      const url = new URL(request.url!, 'http://localhost');
      assert.equal(url.pathname, '/v1/playlists/kuwo:80/tracks');
      const start = Number(url.searchParams.get('offset'));
      offsets.push(start);
      const all = placement === 'start' ? batches[1].concat(batches[0]) : batches.flat();
      return kuwoTracks(all.slice(start, start + 100));
    });
    await connect('kuwo');
    const result = await service.push('alice', 'kuwo', kuwoDetail(105), undefined, true);
    assert.equal(result.added, 105);
    assert.equal(result.failed, 0);
    assert.equal(batches.length, 2);
    assert.deepEqual(offsets, placement === 'start' ? [0] : [0, 100]);
  });
}

test('Kuwo counts only exact IDs from the same batch, stops at partial readback and marks unsent songs', async (t) => {
  let reads = 0;
  const { service, requests, connect } = await setup(t, (request, body, response) => {
    if (request.url === '/v1/playlists') {
      return { playlist_ref: 'kuwo:80', playlist: { id: '80', name: body.name, track_count: 0 } };
    }
    if (request.method === 'POST') return uncertainKuwoWrite(response);
    assert.equal(request.method, 'GET');
    reads++;
    return [...kuwoTracks(['kuwo:1', 'kuwo:1', 'kuwo:101']),
      { id: '2', platform: 'soda', ref: 'kuwo:2' }, { id: '4', platform: 'kuwo', ref: 'kuwo:3' }];
  });
  await connect('kuwo');
  const result = await service.push('alice', 'kuwo', kuwoDetail(103), undefined, true);
  assert.equal(reads, 3);
  assert.equal(requests.filter(path => path.endsWith('/tracks')).length, 1);
  assert.equal(result.added, 1);
  assert.equal(result.unverified, 99);
  assert.equal(result.failed, 3);
  assert.equal(result.trackIssues?.filter(item => item.reason === 'unverified').length, 99);
  assert.equal(result.trackIssues?.filter(item => item.reason === 'not_written').length, 3);
});

test('Kuwo stops verification on 429, leaving uncertain tracks for manual review', async (t) => {
  const { service, requests, connect } = await setup(t, (request, body, response) => {
    if (request.url === '/v1/playlists') {
      return { playlist_ref: 'kuwo:80', playlist: { id: '80', name: body.name, track_count: 0 } };
    }
    if (request.method === 'POST') return uncertainKuwoWrite(response);
    response.statusCode = 429;
    response.end(JSON.stringify({ ok: false, error: { code: 'rate_limited' } }));
  });
  await connect('kuwo');
  const result = await service.push('alice', 'kuwo', kuwoDetail(1), undefined, true);
  assert.equal(result.added, 0);
  assert.equal(result.unverified, 1);
  assert.equal(requests.length, 3);
});

test('Kuwo switches to the same public playlist after an account snapshot 502 and keeps credentials scoped', async (t) => {
  const batches: string[][] = [];
  const reads: (string | undefined)[] = [];
  const { service, connect, requests } = await setup(t, (request, body, response) => {
    const token = request.headers['x-tuneweave-credential'] as string | undefined;
    if (request.url === '/v1/playlists') {
      assert.equal(body.visibility, 'public');
      return { playlist_ref: 'kuwo:80', playlist: { id: '80', name: body.name, track_count: 0 } };
    }
    if (request.method === 'GET') {
      assert.equal(request.url, '/v1/playlists/kuwo:80/tracks?limit=100&offset=0');
      reads.push(token);
      if (token) {
        response.setHeader('x-tuneweave-updated-credential', 'kuwo=twc1_rotated');
        response.statusCode = 502;
        response.end(JSON.stringify({ ok: false, error: { code: 'upstream_error', retryable: false } }));
        return;
      }
      response.setHeader('x-tuneweave-updated-credential', 'kuwo=twc1_untrusted');
      return kuwoTracks(batches[0]).reverse();
    }
    if (request.method === 'PUT') {
      assert.equal(token, 'twc1_rotated');
      assert.deepEqual(body.refs, batches.flat());
      return { playlist_ref: 'kuwo:80', track_refs: body.refs };
    }
    batches.push(body.refs as string[]);
    if (batches.length === 1) return uncertainKuwoWrite(response);
    assert.equal(token, 'twc1_rotated');
    return { playlist_ref: 'kuwo:80', item_refs: body.refs, cloud_track_count: 107 };
  });
  await connect('kuwo');
  const result = await service.push('alice', 'kuwo', kuwoDetail(107), undefined, true);
  assert.equal(result.added, 107);
  assert.equal(result.failed, 0);
  assert.deepEqual(reads, ['twc1_initial', undefined]);
  assert.deepEqual(batches.map(batch => batch.length), [100, 7]);
  assert.equal(new Set(batches.flat()).size, 107);
  assert.equal(requests.filter(url => url === '/v1/playlists').length, 1);
});

test('a public Kuwo read failure never clears the account, repeats a write or confirms unrelated IDs', async (t) => {
  let reads = 0;
  const { service, connect, requests } = await setup(t, (request, body, response) => {
    if (request.url === '/v1/playlists') {
      return { playlist_ref: 'kuwo:80', playlist: { id: '80', name: body.name, track_count: 0 } };
    }
    if (request.method === 'POST') return uncertainKuwoWrite(response);
    assert.equal(request.method, 'GET');
    if (++reads === 1) {
      response.statusCode = 502;
      response.end(JSON.stringify({ ok: false, error: { code: 'upstream_timeout' } }));
      return;
    }
    assert.equal(request.headers['x-tuneweave-credential'], undefined);
    if (reads === 2) return kuwoTracks(['kuwo:2', 'kuwo:2', 'kuwo:3']);
    response.statusCode = 401;
    response.end(JSON.stringify({ ok: false, error: { code: 'authentication_required' } }));
  });
  await connect('kuwo');
  const result = await service.push('alice', 'kuwo', kuwoDetail(2), undefined, true);
  assert.equal(result.added, 1);
  assert.equal(result.unverified, 1);
  assert.equal(result.trackIssues?.[0].title, '歌曲1');
  assert.equal(reads, 3);
  assert.equal(requests.filter(url => url.endsWith('/tracks')).length, 1);
  assert.equal((await service.status('alice', 'kuwo')).connected, true);
});

test('Kuwo keeps a rate-limited write pending and makes no further calls', async (t) => {
  const { service, connect, requests } = await setup(t, (request, body, response) => {
    if (request.url === '/v1/playlists') {
      return { playlist_ref: 'kuwo:80', playlist: { id: '80', name: body.name, track_count: 0 } };
    }
    response.statusCode = 429;
    response.end(JSON.stringify({ ok: false, error: { code: 'rate_limited', details: { write_outcome: 'unconfirmed' } } }));
  });
  await connect('kuwo');
  const result = await service.push('alice', 'kuwo', kuwoDetail(3), undefined, true);
  assert.equal(result.unverified, 3);
  assert.deepEqual(requests, ['/v1/playlists', '/v1/playlists/kuwo:80/tracks']);
});

for (const outcome of ['uncertain', 'wrong_playlist']) {
  test('Kuwo never repeats creation or touches a playlist after a ' + outcome + ' response', async (t) => {
    const { service, connect, requests } = await setup(t, (request, body, response) => {
      assert.equal(request.url, '/v1/playlists');
      if (outcome === 'uncertain') return uncertainKuwoWrite(response);
      return { playlist_ref: 'kuwo:81', playlist: { id: '80', name: body.name, track_count: 0 } };
    });
    await connect('kuwo');
    const result = await service.push('alice', 'kuwo', kuwoDetail(2), undefined, true);
    assert.equal(result.added, 0);
    assert.equal(result.failed, 2);
    assert.equal(result.playlistId, '');
    assert.equal(result.url, null);
    assert.match(result.warning!, /没有提交歌曲/);
    assert.deepEqual(result.trackIssues?.map(issue => issue.reason), ['not_written', 'not_written']);
    assert.deepEqual(requests, ['/v1/playlists']);
  });
}
