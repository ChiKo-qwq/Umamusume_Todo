const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { startTestServer } = require('../scripts/inventory-test-server');
const { createLocalHandler } = require('../scripts/qq-preview');
const { buildEventSvg } = require('../bot-images');

const clone = (value) => structuredClone(value);
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const plan = (overrides = {}) => ({
  id: 'winter-only', name: '后台测试马 Only', startDate: '2027-01-02',
  endDate: '', booth: 'A-12', confirmed: true, ...overrides,
});

async function backend(t, options = {}) {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const server = startTestServer({ port, ...options });
  t.after(() => server.stop());
  await server.ready;
  const request = async (method = 'GET', body, password = server.password) => {
    const response = await fetch(server.url + '/api/admin/bot', {
      method,
      headers: {
        Connection: 'close', ...(password === null ? {} : { 'X-Password': password }),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { response, status: response.status, data: await response.json() };
  };
  return {
    ...server, request,
    settingsFile: path.join(server.directory, 'data', 'bot-settings.json'),
    seedFile: path.join(server.directory, 'config', 'qq-bot.json'),
  };
}

function changes(snapshot, overrides = {}) {
  return { revision: snapshot.revision, shopUrl: snapshot.shopUrl, events: clone(snapshot.events), ...overrides };
}

test('机器人管理接口需要密码，只返回管理数据和配置状态，不暴露凭据', async (t) => {
  const appSecret = 'admin-test-only-not-a-real-secret';
  const server = await backend(t, { qqBot: { appId: '123456789', appSecret } });
  for (const password of [null, 'wrong-password']) {
    const deniedRead = await server.request('GET', undefined, password);
    assert.equal(deniedRead.status, 401);
    assert.equal(Object.hasOwn(deniedRead.data, 'events'), false);
    assert.equal((await server.request('POST', { revision: 0, shopUrl: 'https://example.com', events: [] }, password)).status, 401);
  }
  const result = await server.request();
  assert.equal(result.status, 200);
  assert.equal(result.response.headers.get('cache-control'), 'no-store');
  assert.equal(result.data.revision, 0);
  assert.deepEqual(result.data.events, []);
  assert.deepEqual(result.data.bot, { enabled: true, configured: true });
  assert.equal(result.data.updatedAt, null);
  const serialized = JSON.stringify(result.data);
  for (const secret of [appSecret, server.password, '123456789', 'QQ_BOT_APP_SECRET', 'TAOBAO_SESSION']) {
    assert.equal(serialized.includes(secret), false);
  }
  assert.equal(fs.existsSync(server.settingsFile), false, '首次读取不创建设置文件');
});

test('出摊计划可新增、修改、删除并持久保存，原只读配置与角色库存保持不变', async (t) => {
  const server = await backend(t);
  const seedBefore = fs.readFileSync(server.seedFile, 'utf8');
  fs.chmodSync(server.seedFile, 0o444);
  const rolesBefore = await (await fetch(server.url + '/api/items')).json();
  const stockBefore = await (await fetch(server.url + '/api/inventory')).json();
  const initial = (await server.request()).data;
  assert.deepEqual(initial.bot, { enabled: false, configured: false });

  const submitted = changes(initial, { events: [plan(), plan({ id: 'unconfirmed', name: '尚未确认的计划', confirmed: false })] });
  const added = await server.request('POST', submitted);
  assert.equal(added.status, 200);
  assert.equal(added.response.headers.get('cache-control'), 'no-store');
  assert.equal(added.data.revision, 1);
  assert.ok(Number.isFinite(Date.parse(added.data.updatedAt)));
  assert.deepEqual(added.data.events, submitted.events);
  const savedBytes = fs.readFileSync(server.settingsFile, 'utf8');
  const saved = JSON.parse(savedBytes);
  assert.equal(saved.revision, 1);
  assert.deepEqual(saved.events, submitted.events);
  assert.equal(Object.hasOwn(saved, 'bot'), false);

  // 已有运行数据优先于配置模板；重新读取不会丢失保存的计划。
  const { createBotSettingsStore } = require('../bot-settings');
  const reloaded = createBotSettingsStore(server.settingsFile, {
    getInitialConfig: () => { throw new Error('有运行数据时不应读取配置模板'); },
  });
  assert.deepEqual(reloaded.snapshot().events, submitted.events);
  assert.ok(reloaded.getConfig().events.every((event) => !Object.hasOwn(event, 'id')));
  assert.equal(fs.readFileSync(server.settingsFile, 'utf8'), savedBytes);

  const edit = changes(added.data);
  edit.events[0].name = '修改后的马 Only';
  edit.events[0].endDate = '2027-01-03';
  edit.events[0].booth = '';
  edit.shopUrl = 'https://shop418316752.taobao.com/category.htm?from=admin';
  const edited = await server.request('POST', edit);
  assert.equal(edited.status, 200);
  assert.equal(edited.data.revision, 2);
  assert.equal(edited.data.events[0].id, 'winter-only');
  assert.equal(edited.data.events[0].booth, '');
  assert.equal(edited.data.events[1].confirmed, false);
  const removed = await server.request('POST', changes(edited.data, { events: [] }));
  assert.equal(removed.status, 200);
  assert.equal(removed.data.revision, 3);
  assert.deepEqual(removed.data.events, []);
  assert.equal(removed.data.shopUrl, edit.shopUrl);
  assert.deepEqual((await server.request()).data.events, []);
  assert.equal(fs.readFileSync(server.seedFile, 'utf8'), seedBefore);
  assert.deepEqual(await (await fetch(server.url + '/api/items')).json(), rolesBefore);
  assert.deepEqual((await (await fetch(server.url + '/api/inventory')).json()).items, stockBefore.items);
});

test('同时保存同一版本只有一次成功，冲突返回服务器当前数据且不会覆盖', async (t) => {
  const server = await backend(t);
  const initial = (await server.request()).data;
  const results = await Promise.all([
    server.request('POST', changes(initial, { events: [plan({ name: '管理员甲保存' })] })),
    server.request('POST', changes(initial, { events: [plan({ name: '管理员乙保存' })] })),
  ]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
  const winner = results.find(({ status }) => status === 200).data;
  const conflict = results.find(({ status }) => status === 409).data;
  assert.equal(conflict.current.revision, winner.revision);
  assert.deepEqual(conflict.current.events, winner.events);
  assert.equal(conflict.current.shopUrl, winner.shopUrl);
  assert.deepEqual((await server.request()).data.events, winner.events);
  assert.deepEqual(JSON.parse(fs.readFileSync(server.settingsFile, 'utf8')).events, winner.events);
});

test('无效字段、日期、重复 ID 和超大请求不能覆盖已保存的后台设置', async (t) => {
  const server = await backend(t);
  const original = (await server.request()).data;
  const saved = (await server.request('POST', changes(original, { events: [plan()] }))).data;
  const bytes = fs.readFileSync(server.settingsFile, 'utf8');
  const valid = () => changes(saved);
  const missingRevision = valid(); delete missingRevision.revision;
  const cases = [
    null, [], {}, missingRevision, { ...valid(), revision: -1 },
    { ...valid(), revision: '1' }, { ...valid(), bot: { enabled: false } },
    { ...valid(), events: null }, { ...valid(), events: [plan(), plan()] },
  ];
  for (const shopUrl of ['javascript:alert(1)', 'http://example.com', 'https://user:secret@example.com']) {
    cases.push({ ...valid(), shopUrl });
  }
  for (const event of [
    plan({ id: '' }), plan({ id: 'contains space' }), plan({ id: 'x'.repeat(65) }),
    plan({ startDate: '2027-02-29' }), plan({ endDate: '2027-01-01' }),
    plan({ name: '' }), plan({ name: 'x'.repeat(201) }), plan({ booth: 'x'.repeat(101) }),
    plan({ confirmed: 'true' }), { ...plan(), unknown: true },
  ]) cases.push({ ...valid(), events: [event] });
  for (const body of cases) {
    const result = await server.request('POST', body);
    assert.equal(result.status, 400, JSON.stringify(body));
    assert.equal(fs.readFileSync(server.settingsFile, 'utf8'), bytes);
  }
  const oversized = await server.request('POST', { ...valid(), events: [plan({ name: 'x'.repeat(256 * 1024) })] });
  assert.equal(oversized.status, 413);
  assert.equal(fs.readFileSync(server.settingsFile, 'utf8'), bytes);
  assert.deepEqual((await server.request()).data.events, saved.events);
});

test('后台保存后，既有机器人处理器读取新出摊图和店铺链接，未确认记录不显示', async (t) => {
  const server = await backend(t);
  const previousConfig = process.env.QQ_BOT_CONFIG;
  process.env.QQ_BOT_CONFIG = server.seedFile;
  t.after(() => {
    if (previousConfig === undefined) delete process.env.QQ_BOT_CONFIG;
    else process.env.QQ_BOT_CONFIG = previousConfig;
  });
  const handler = createLocalHandler(server.directory);
  const snapshot = (await server.request()).data;
  const events = [
    plan({ id: 'third', name: '第三场后台马 Only', startDate: '2027-03-01', booth: 'C-03' }),
    plan({ id: 'first', name: '第一场后台马 Only', startDate: '2027-01-01', booth: 'A-01' }),
    plan({ id: 'second', name: '第二场后台马 Only', startDate: '2027-02-01', booth: '' }),
    plan({ id: 'draft', name: '未确认测试记录不展示', confirmed: false }),
  ];
  const shopUrl = 'https://shop418316752.taobao.com/category.htm?from=backend-test';
  const saved = await server.request('POST', changes(snapshot, { events, shopUrl }));
  assert.equal(saved.status, 200);
  assert.deepEqual(await handler('/淘宝店铺'), { type: 'text', content: 'URA守札社 淘宝店铺\n' + shopUrl });
  const image = await handler('/出摊计划');
  assert.equal(image.type, 'image');
  assert.ok(image.buffer.subarray(0, 8).equals(pngSignature));
  assert.equal(image.buffer.readUInt32BE(16), 1080);
  assert.ok(image.buffer.readUInt32BE(20) > 1000, '图片应包含三场计划，而非配置模板的空态');
  const { createBotSettingsStore } = require('../bot-settings');
  const config = createBotSettingsStore(server.settingsFile, { getInitialConfig: () => { throw new Error('unused'); } }).getConfig();
  const svg = buildEventSvg(config.events, { now: new Date('2026-12-09T04:00:00Z') });
  assert.ok(svg.indexOf('第一场后台马 Only') < svg.indexOf('第二场后台马 Only'));
  assert.ok(svg.indexOf('第二场后台马 Only') < svg.indexOf('第三场后台马 Only'));
  assert.match(svg, /摊位号：A-01/);
  assert.match(svg, /摊位号：待公布/);
  assert.doesNotMatch(svg, /未确认测试记录不展示/);
  assert.deepEqual(JSON.parse(fs.readFileSync(server.seedFile, 'utf8')).events, []);
});

test('运行设置写入失败时保留内存状态与旧备份，错误不泄露路径且不影响角色库存', async (t) => {
  const server = await backend(t);
  const initial = (await server.request()).data;
  const saved = (await server.request('POST', changes(initial, { events: [plan()] }))).data;
  const before = fs.readFileSync(server.settingsFile, 'utf8');
  const preserved = server.settingsFile + '.saved';
  fs.renameSync(server.settingsFile, preserved);
  fs.mkdirSync(server.settingsFile);
  const result = await server.request('POST', changes(saved, { events: [] }));
  assert.ok([500, 503].includes(result.status));
  assert.equal(JSON.stringify(result.data).includes(server.directory), false);
  assert.deepEqual((await server.request()).data.events, saved.events);
  assert.equal(fs.readFileSync(preserved, 'utf8'), before);
  assert.equal((await fetch(server.url + '/api/items')).status, 200);
  assert.equal((await fetch(server.url + '/api/inventory')).status, 200);

  const originalItems = await (await fetch(server.url + '/api/items')).json();
  const roleId = originalItems.items[0].id;
  const updateRole = (status) => fetch(server.url + '/api/items/' + encodeURIComponent(roleId), {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Password': server.password },
    body: JSON.stringify({ status }),
  });
  assert.equal((await updateRole('doing')).status, 200);
  const currentItems = await (await fetch(server.url + '/api/items')).json();
  const stateFile = path.join(server.directory, 'data', 'state.json');
  const stateBytes = fs.readFileSync(stateFile, 'utf8');
  fs.mkdirSync(stateFile + '.tmp');
  assert.equal((await updateRole('done')).status, 500);
  assert.deepEqual(await (await fetch(server.url + '/api/items')).json(), currentItems);
  assert.equal(fs.readFileSync(stateFile, 'utf8'), stateBytes);
});
