const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { startTestServer } = require('../scripts/inventory-test-server');
const { createLocalHandler } = require('../scripts/qq-preview');
const { buildCharacterSvg } = require('../bot-images');
const { signingKeys } = require('../qq-bot');

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const appId = '123456789';
const appSecret = 'integration-only-not-a-real-secret';

// 场景包含长图生成；请求不复用空闲连接，避免测试受 keep-alive 时限影响。
function request(url, options = {}) {
  return fetch(url, { ...options, headers: { Connection: 'close', ...options.headers } });
}

async function backend(t, qqBot) {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const server = startTestServer({ port, qqBot });
  t.after(() => server.stop());
  await server.ready;
  return server;
}

function assertPng(result, minimumHeight) {
  assert.equal(result.type, 'image');
  assert.ok(Buffer.isBuffer(result.buffer));
  assert.ok(result.buffer.subarray(0, 8).equals(PNG_SIGNATURE));
  assert.equal(result.buffer.readUInt32BE(16), 1080);
  assert.ok(result.buffer.readUInt32BE(20) >= minimumHeight);
}

test('真实后端提供后台登录页并保留角色权限；已保存状态进入角色图，出摊和店铺指令可用', async (t) => {
  const server = await backend(t, { appId, appSecret });
  const home = await (await request(server.url + '/')).text();
  assert.match(home, /机器人管理/);
  assert.match(home, /<input\b[^>]*\btype=["']password["']/);
  assert.match(home, /admin\.js/);
  assert.doesNotMatch(home, /Shared Checklist|landing\.css|data-content-title/);

  const originalItems = await (await request(server.url + '/api/items')).json();
  assert.ok(originalItems.items.length > 100);
  const firstId = originalItems.items[0].id;
  assert.equal(originalItems.items[0].status, 'none');
  const inventory = await (await request(server.url + '/api/inventory')).json();
  assert.equal(inventory.items[0].quantity, null);

  async function setStatus(password) {
    return request(server.url + '/api/items/' + encodeURIComponent(firstId), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(password ? { 'X-Password': password } : {}) },
      body: JSON.stringify({ status: 'done' }),
    });
  }
  assert.equal((await setStatus()).status, 401);
  assert.equal((await setStatus('wrong-password')).status, 401);
  assert.equal((await (await request(server.url + '/api/items')).json()).items[0].status, 'none');

  // 预览读取本次临时服务器配置，绝不回退到用户机器的其他配置文件。
  const previousConfig = process.env.QQ_BOT_CONFIG;
  process.env.QQ_BOT_CONFIG = path.join(server.directory, 'config', 'qq-bot.json');
  t.after(() => {
    if (previousConfig === undefined) delete process.env.QQ_BOT_CONFIG;
    else process.env.QQ_BOT_CONFIG = previousConfig;
  });
  const configFile = process.env.QQ_BOT_CONFIG;
  const configBefore = fs.readFileSync(configFile, 'utf8');
  assert.deepEqual(JSON.parse(configBefore).events, []);
  const handler = createLocalHandler(server.directory);

  const saved = await setStatus(server.password);
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).status, 'done');
  const current = await (await request(server.url + '/api/items')).json();
  assert.equal(current.items.find((item) => item.id === firstId).status, 'done');
  assert.equal(JSON.parse(fs.readFileSync(path.join(server.directory, 'data', 'state.json'), 'utf8')).status[firstId], 'done');
  const svg = buildCharacterSvg(current.items, { now: new Date('2026-12-09T04:00:00Z') });
  const escapedId = firstId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(svg, new RegExp(`data-character-id="${escapedId}"[^>]*data-status="done"`));
  const imageIds = [...svg.matchAll(/data-character-id="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(imageIds.sort(), current.items.map((item) => item.id).sort());

  // handler 在写入前已创建，仍须读取刚通过真实 API 保存的当前快照。
  const characters = await handler('/御守角色');
  assertPng(characters, 3000);
  assert.equal(characters.filename, 'omamori-characters.png');
  assert.equal(characters.content, '下面是御守制作清单哦～');
  const events = await handler('/出摊计划');
  assertPng(events, 500);
  assert.equal(events.filename, 'event-plans.png');
  assert.equal(events.content, '下面是我们的出摊计划！');
  const shop = await handler('/淘宝店铺');
  assert.deepEqual(shop, {
    type: 'text', content: '这是我们的淘宝店铺！\nhttps://shop418316752.taobao.com/category.htm',
  });
  assert.equal(fs.readFileSync(configFile, 'utf8'), configBefore);
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')).events, []);

  // 只做平台地址验证，不提交消息事件，测试不会调用真实 QQ 接口。
  const plainToken = 'integration-challenge-token';
  const eventTimestamp = String(Math.floor(Date.now() / 1000));
  const challenge = JSON.stringify({ op: 13, d: { plain_token: plainToken, event_ts: eventTimestamp } }, null, 2);
  const verified = await request(server.url + '/api/qq/webhook', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Bot-Appid': appId }, body: challenge,
  });
  assert.equal(verified.status, 200);
  const validation = await verified.json();
  assert.equal(validation.plain_token, plainToken);
  assert.match(validation.signature, /^[a-f\d]{128}$/i);
  assert.equal(crypto.verify(null, Buffer.from(eventTimestamp + plainToken), signingKeys(appSecret).publicKey,
    Buffer.from(validation.signature, 'hex')), true);
});

test('真实后端默认关闭 QQ，查询预览不要求启动机器人或配置真实凭据', async (t) => {
  const server = await backend(t);
  const response = await request(server.url + '/api/qq/webhook', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ op: 13, d: { plain_token: 'test', event_ts: '1796788800' } }),
  });
  assert.equal(response.status, 404);
  const handler = createLocalHandler(server.directory);
  assert.equal((await handler('/淘宝店铺')).type, 'text');
  assert.equal(await handler('/不存在的指令'), null);
});
