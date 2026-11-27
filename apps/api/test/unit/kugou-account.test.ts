import assert from 'node:assert/strict';
import test from 'node:test';
import { KugouAccountService } from '../../src/accounts/kugou-account.service';
import type { PlaylistDetail } from '../../src/playlists/playlists.service';

const sdk = require('kugoumusicapi');
const cookie = 'token=test-session; userid=123';

test('Kugou QR polling is scoped to the user who started it', async (t) => {
  let saved: Record<string, unknown> | undefined;
  const auth = new KugouAccountService({
    upsert: async (row: Record<string, unknown>) => { saved = row; },
  } as never, { encrypt: () => 'encrypted-session' } as never);
  let device: Record<string, string>;
  t.mock.method(sdk, 'login_qr_key', async (request: { cookie: Record<string, string> }) => {
    device = request.cookie;
    return { body: { status: 1, data: { qrcode: 'upstream-key' } } };
  });
  const poll = t.mock.method(sdk, 'login_qr_check', async (request: { key: string; cookie: Record<string, string> }) => {
    assert.equal(request.key, 'upstream-key');
    assert.ok(device.KUGOU_API_MID);
    assert.deepEqual(request.cookie, device);
    return { body: { status: 1, data: { status: 4, token: 'test-session==', userid: 123 } } };
  });
  const exchange = t.mock.method(sdk, 'createRequest', async (request: {
    baseURL: string; url: string; cookie: Record<string, string>;
  }) => {
    assert.equal(request.baseURL, 'https://gateway.kugou.com');
    assert.equal(request.url, '/login.user/v5/login_by_token');
    assert.deepEqual(request.cookie, { ...device, token: 'test-session==', userid: '123' });
    return { body: { status: 1, data: { userid: 123, token: 'verified-session==' } }, cookie: [] };
  });
  t.mock.method(sdk, 'user_detail', async (request: { cookie: Record<string, string> }) => {
    assert.deepEqual(request.cookie, { ...device, token: 'verified-session==', userid: '123' });
    return { body: { status: 1, data: { nickname: '酷狗用户' } } };
  });

  const qr = await auth.startQr('owner');
  assert.notEqual(qr.key, 'upstream-key');
  assert.match(qr.image, /^data:image\/png;base64,/);
  assert.deepEqual(await auth.checkQr('another-user', qr.key), { status: 'expired' });
  assert.equal(poll.mock.callCount(), 0);
  assert.deepEqual(await auth.checkQr('owner', qr.key), { status: 'authorized', nickname: '酷狗用户' });
  assert.equal(exchange.mock.callCount(), 1);
  assert.deepEqual(saved, { userId: 'owner', platform: 'kugou', encryptedToken: 'encrypted-session', tokenExpiresAt: null });
});

test('Kugou reports only the songs confirmed by readback as added', async (t) => {
  const first = 'a'.repeat(32);
  const second = 'b'.repeat(32);
  const auth = new KugouAccountService({ findOneBy: async () => ({ encryptedToken: 'encrypted-session' }) } as never,
    { decrypt: () => JSON.stringify({ cookie, userid: '123', nickname: null }) } as never);
  t.mock.method(sdk, 'playlist_add', async (request: Record<string, unknown>) => {
    assert.deepEqual(request.cookie, { token: 'test-session', userid: '123' });
    assert.equal(request.type, 0);
    assert.equal(request.is_pri, 1);
    return { body: { status: 1, data: { listid: 5 } } };
  });
  t.mock.method(sdk, 'playlist_tracks_add', async (request: Record<string, unknown>) => {
    assert.equal(request.listid, '5');
    assert.equal(request.data, `第一首|${first}|12|34,第二首|${second}||`);
    return { body: { status: 1 } };
  });
  t.mock.method(sdk, 'playlist_track_all_new', async () => ({ body: { status: 1, data: { info: [{ hash: first }] } } }));
  const detail = {
    title: '测试歌单',
    items: [
      { title: '第一首', matches: [{ platform: 'kugou', status: 'matched', remoteId: `${first}|12|34` }] },
      { title: '第二首', sourcePlatform: 'kugou', sourceUrl: `https://www.kugou.com/song/#hash=${second}`, matches: [] },
      { title: '未匹配', matches: [] },
    ],
  } as unknown as PlaylistDetail;
  const result = await auth.push('owner', detail);
  assert.equal(result.playlistId, '5');
  assert.equal(result.added, 1);
  assert.equal(result.unverified, 1);
  assert.equal(result.skipped, 1);
  assert.match(result.warning ?? '', /核对曲目/);
});
