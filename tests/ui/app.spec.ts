import { expect, test } from '@playwright/test';

test('landing presents the supported playlist sources', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle(/渡口.*六平台歌单迁移/);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('渡到对岸');
  await expect(page.getByRole('link', { name: /开始迁移/ }).first()).toBeVisible();
  const sourceCard = page.locator('.platform-card').filter({ has: page.getByRole('heading', { name: '歌单来源' }) });
  await expect(sourceCard).toContainText('QQ 音乐、网易云音乐、Apple Music、汽水音乐、酷狗音乐、酷我音乐');
  const transferCard = page.locator('.platform-card').filter({ has: page.getByRole('heading', { name: '迁移方式' }) });
  await expect(transferCard).toContainText('QQ 音乐、网易云音乐或 Apple Music');
});

test('demo account can log in and see seeded playlists', async ({ page }) => {
  await page.goto('/login');
  await page.getByRole('button', { name: '登录' }).click();
  await page.waitForURL('**/app');
  await expect(page.getByText('深夜渡口')).toBeVisible();
  await expect(page.getByText('通勤路上')).toBeVisible();
  await expect(page.getByRole('link', { name: /导入歌单/ })).toBeVisible();
});

test('the playlist library shows imports from Qishui, Kugou, and Kuwo', async ({ page }) => {
  const sources = [
    { sourcePlatform: 'qishui', title: '汽水测试歌单' },
    { sourcePlatform: 'kugou', title: '酷狗测试歌单' },
    { sourcePlatform: 'kuwo', title: '酷我测试歌单' },
  ];
  await page.route('**/api/playlists', (route) => route.fulfill({
    json: sources.map((source, index) => ({
      ...source,
      id: String(index),
      itemCount: 2,
      updatedAt: '2026-11-27T10:00:00Z',
    })),
  }));
  await page.goto('/login');
  await page.getByRole('button', { name: '登录' }).click();
  await page.waitForURL('**/app');

  for (const source of sources) {
    await expect(page.getByRole('link', { name: new RegExp(source.title) })).toBeVisible();
  }
});

test('import page recognizes Qishui, Kugou, and Kuwo share links', async ({ page }) => {
  await page.goto('/login');
  await page.getByRole('button', { name: '登录' }).click();
  await page.waitForURL('**/app');

  await page.goto('/app/import');
  const input = page.getByLabel('歌单链接', { exact: true });
  await expect(input).toBeVisible();
  await input.fill('分享汽水歌单 https://qishui.douyin.com/s/iQJQNPDh/ 一起听');
  await expect(page.getByText('汽 · 汽水音乐')).toBeVisible();
  await input.fill('分享酷狗歌单 https://m.kugou.com/songlist/gcid_3zp9j65cz2xz036/ 一起听');
  await expect(page.getByText('酷 · 酷狗音乐')).toBeVisible();
  await input.fill('分享酷我歌单 https://m.kuwo.cn/h5app/playlist/3246426784 一起听');
  await expect(page.getByText('我 · 酷我音乐')).toBeVisible();
  await expect(page.getByText('批量合并')).toHaveCount(0);
});

test('playlist detail opens the minimal transfer dialog', async ({ page }) => {
  await page.goto('/login');
  await page.getByRole('button', { name: '登录' }).click();
  await page.waitForURL('**/app');

  await page.getByText('深夜渡口').first().click();
  await page.waitForURL(/\/app\/playlists\//);

  await page.getByRole('button', { name: /迁移/ }).click();
  const dialog = page.getByRole('dialog', { name: '迁移这张歌单' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('写进 QQ 音乐')).toBeVisible();
  const targets = dialog.getByRole('group', { name: '目标平台' });
  await expect(targets.getByRole('button', { name: 'QQ 音乐' })).toBeVisible();
  await expect(targets.getByRole('button', { name: '网易云音乐' })).toBeVisible();
  await expect(targets.getByRole('button', { name: 'Apple Music' })).toBeVisible();
  await expect(targets.getByRole('button', { name: '酷狗音乐' })).toBeVisible();
  await expect(targets.getByRole('button', { name: '汽水音乐' })).toBeVisible();
  await expect(targets.getByRole('button', { name: '酷我音乐' })).toBeVisible();
  await expect(dialog.getByText(/通过 QQ 音乐导入汽水/)).toHaveCount(0);
  await targets.getByRole('button', { name: 'Apple Music' }).click();
  await expect(dialog.getByText('免费导入 Apple Music')).toBeVisible();
  await expect(
    dialog.getByRole('button', { name: '生成 Apple Music 导入链接' }),
  ).toBeVisible();

  await page.route('**/api/platforms/apple/playlists/*/soundiiz', async (route) => {
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({
        total: 2,
        chunkSize: 200,
        links: [
          {
            index: 1,
            from: 1,
            to: 2,
            trackCount: 2,
            url: 'https://soundiiz.com/go/import-playlist/test',
            expiresAt: 1_900_000_000,
          },
        ],
        note: '导入链接 24 小时内有效。',
      }),
    });
  });
  await dialog
    .getByRole('button', { name: '生成 Apple Music 导入链接' })
    .click();
  await expect(dialog.getByRole('link', { name: /打开 Soundiiz/ })).toBeVisible();

  await dialog.getByText('备用：下载文件用 TuneMyMusic 导入').click();
  const downloadPromise = page.waitForEvent('download');
  await dialog.getByRole('button', { name: '下载 TXT' }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/\.txt$/);
  await expect(dialog.getByText('文本格式')).toHaveCount(0);
  await expect(dialog.getByText('复制全部')).toHaveCount(0);
});

for (const [platform, name] of [['kugou', '酷狗音乐'], ['qishui', '汽水音乐']]) {
  test(`connecting ${platform} waits for an explicit migration click`, async ({ page }) => {
    let connected = false;
    let writes = 0;
    await page.route('**/api/accounts', (route) => route.fulfill({ json: {
      accounts: [{ platform, available: true, connected, nickname: connected ? '测试用户' : null }],
    } }));
    await page.route(`**/api/accounts/${platform}/qr`, (route) => route.fulfill({ json: {
      platform, key: 'test-qr', image: '/favicon.svg', expiresAt: new Date(Date.now() + 180000).toISOString(),
    } }));
    await page.route(`**/api/accounts/${platform}/qr/test-qr`, async (route) => {
      if (platform === 'kugou') await new Promise((resolve) => setTimeout(resolve, 5_300));
      connected = true;
      return route.fulfill({ json: { status: 'authorized', nickname: '测试用户' } });
    });
    await page.route('**/api/playlists/*/push', (route) => {
      writes += 1;
      expect(route.request().postDataJSON()).toMatchObject({ platform });
      return route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify({
        type: 'result', result: { platform, playlistId: '1', name: '新歌单', url: null, added: 1, skipped: 0, failed: 0 },
      })}\n\n` });
    });
    await page.goto('/login');
    await page.getByRole('button', { name: '登录' }).click();
    await page.getByText('深夜渡口').first().click();
    await page.getByRole('button', { name: '迁移', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '迁移这张歌单' });
    await dialog.getByRole('button', { name }).click();
    await dialog.getByRole('button', { name: `扫码连接 ${name}` }).click();
    const migrate = dialog.getByRole('button', { name: /一键迁移/ });
    await expect(migrate).toBeVisible();
    expect(writes).toBe(0);
    await migrate.click();
    await expect(dialog.getByText('已写入 1 首。')).toBeVisible();
    await expect(dialog.getByText(/我创建的歌单.*新歌单/)).toBeVisible();
    expect(writes).toBe(1);
  });
}

test('Kuwo SMS login and public creation each require consent', async ({ page }) => {
  let connected = false;
  let sends = 0;
  let writes = 0;
  await page.route('**/api/accounts', (route) => route.fulfill({ json: {
    accounts: [{ platform: 'kuwo', available: true, connected }],
  } }));
  await page.route('**/api/accounts/kuwo/sms', (route) => {
    sends += 1;
    expect(route.request().postDataJSON()).toEqual({ phone: '13800000000', allowAccountCreation: true });
    return route.fulfill({ json: { key: 'test-sms', expiresAt: new Date(Date.now() + 180000).toISOString() } });
  });
  await page.route('**/api/accounts/kuwo/sms/test-sms/verify', (route) => {
    expect(route.request().postDataJSON()).toEqual({ code: '12345' });
    connected = true;
    return route.fulfill({ json: { status: 'authorized' } });
  });
  await page.route('**/api/playlists/*/push', (route) => {
    writes += 1;
    expect(route.request().postDataJSON()).toEqual({ platform: 'kuwo', confirmPublic: true });
    return route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify({
      type: 'result', result: { platform: 'kuwo', playlistId: '1', name: '新歌单', url: 'https://www.kuwo.cn/playlist_detail/1', added: 1, skipped: 0, failed: 0 },
    })}\n\n` });
  });
  await page.goto('/login');
  await page.getByRole('button', { name: '登录' }).click();
  await page.getByText('深夜渡口').first().click();
  await page.getByRole('button', { name: '迁移', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '迁移这张歌单' });
  await dialog.getByRole('button', { name: '酷我音乐' }).click();
  await dialog.getByLabel('酷我账号手机号').fill('13800000000');
  const send = dialog.getByRole('button', { name: '发送短信验证码' });
  await expect(send).toBeDisabled();
  expect(sends).toBe(0);
  await dialog.getByRole('checkbox', { name: /同意由酷我音乐创建账号/ }).check();
  await send.click();
  await dialog.getByLabel('短信验证码', { exact: true }).fill('12345');
  await dialog.getByRole('button', { name: '验证码登录' }).click();
  const migrate = dialog.getByRole('button', { name: /一键迁移/ });
  await expect(migrate).toBeDisabled();
  expect(writes).toBe(0);
  await dialog.getByRole('checkbox', { name: /我同意这张新歌单/ }).check();
  await migrate.click();
  await expect(dialog.getByText('已写入 1 首。')).toBeVisible();
  expect(writes).toBe(1);
});

test('Soda sends and verifies SMS on the same QR without starting a migration', async ({ page }) => {
  const key = 'soda-qr';
  let connected = false;
  let qrCount = 0;
  let polls = 0;
  const posted: object[] = [];
  await page.route('**/api/accounts', (route) => route.fulfill({ json: {
    accounts: [{ platform: 'qishui', available: true, connected }],
  } }));
  await page.route('**/api/accounts/qishui/qr', (route) => {
    qrCount += 1;
    return route.fulfill({ json: {
      platform: 'qishui', key, image: '/favicon.svg', expiresAt: new Date(Date.now() + 180_000).toISOString(),
    } });
  });
  const verification = { sms: true, maskedDestination: '139****1234', resendAfterSeconds: 0 };
  await page.route(`**/api/accounts/qishui/qr/${key}`, (route) => {
    polls += 1;
    return route.fulfill({ json: { status: 'verification_required', verification } });
  });
  await page.route(`**/api/accounts/qishui/qr/${key}/verification`, (route) => {
    const body = route.request().postDataJSON();
    posted.push(body);
    if (body.action === 'send_sms') {
      return route.fulfill({ json: { status: 'verification_required',
        verification: { ...verification, resendAfterSeconds: 60 } } });
    }
    connected = true;
    return route.fulfill({ json: { status: 'authorized' } });
  });

  await page.goto('/login');
  await page.getByRole('button', { name: '登录' }).click();
  await page.getByText('深夜渡口').first().click();
  await page.getByRole('button', { name: '迁移', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '汽水音乐' }).click();
  await dialog.getByRole('button', { name: '扫码连接 汽水音乐' }).click();
  await expect(dialog.getByText('139****1234')).toBeVisible();
  await dialog.getByRole('button', { name: '发送汽水验证码' }).click();
  await expect(dialog.getByRole('button', { name: /秒后可重发/ })).toBeDisabled();
  await dialog.getByLabel('汽水短信验证码').fill('123456');
  await dialog.getByRole('button', { name: '验证并连接' }).click();
  await expect(dialog.getByRole('button', { name: /一键迁移/ })).toBeVisible();
  expect(qrCount).toBe(1);
  expect(polls).toBe(1);
  expect(posted).toEqual([{ action: 'send_sms' }, { action: 'submit_sms', code: '123456' }]);
});

test('Soda can resume an empty playlist and shows each skipped or failed track', async ({ page }) => {
  await page.route('**/api/accounts', (route) => route.fulfill({ json: {
    accounts: [{ platform: 'qishui', available: true, connected: true }],
  } }));
  await page.route('**/api/playlists/*/push', (route) => {
    expect(route.request().postDataJSON()).toEqual({ platform: 'qishui', resumeEmpty: true });
    const result = { platform: 'qishui', playlistId: '42', name: '示例歌单 · 渡口', url: null,
      added: 0, skipped: 1, failed: 1, trackIssues: [
        { title: '曲库里没有的歌', artist: '歌手甲', position: 1, reason: 'unmatched' },
        { title: '没提交的歌', artist: '歌手乙', position: 2, reason: 'privacy_unconfirmed' },
      ] };
    return route.fulfill({ contentType: 'text/event-stream',
      body: `data: ${JSON.stringify({ type: 'result', result })}\n\n` });
  });
  await page.goto('/login');
  await page.getByRole('button', { name: '登录' }).click();
  await page.getByText('深夜渡口').first().click();
  await page.getByRole('button', { name: '迁移', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '汽水音乐' }).click();
  await dialog.getByRole('button', { name: '继续写入同名空歌单' }).click();
  await expect(dialog.getByText('迁移未完成')).toBeVisible();
  await dialog.getByText('查看未迁移歌曲（2 首）', { exact: true }).click();
  await expect(dialog.getByRole('listitem').filter({ hasText: '曲库里没有的歌' })).toContainText('未匹配到');
  await expect(dialog.getByRole('listitem').filter({ hasText: '没提交的歌' })).toContainText('未确认私密，尚未提交');
  await dialog.getByRole('button', { name: '完成', exact: true }).click();
  await page.getByRole('button', { name: '迁移', exact: true }).click();
  await expect(dialog.getByText('查看未迁移歌曲（2 首）', { exact: true })).toBeVisible();
});

test('Apple Music direct panel opens after server config', async ({ page }) => {
  await page.route('**/api/platforms/apple/config', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        configured: true,
        authorized: false,
        storefront: 'cn',
        developerToken: 'test-token',
      }),
    });
  });

  await page.goto('/login');
  await page.getByRole('button', { name: '登录' }).click();
  await page.waitForURL('**/app');

  await page.getByText('深夜渡口').first().click();
  await page.waitForURL(/\/app\/playlists\//);
  await page.getByRole('button', { name: /迁移/ }).click();

  const dialog = page.getByRole('dialog', { name: '迁移这张歌单' });
  const targets = dialog.getByRole('group', { name: '目标平台' });
  await expect(targets.getByRole('button', { name: 'Apple Music' })).toBeVisible();
  await targets.getByRole('button', { name: 'Apple Music' }).click();
  await expect(dialog.getByText('写进 Apple Music')).toBeVisible();
  await expect(dialog.getByRole('button', { name: '连接 Apple Music' })).toBeVisible();
  await expect(dialog.getByText(/需要有效的 Apple Music 订阅/)).toBeVisible();
});
