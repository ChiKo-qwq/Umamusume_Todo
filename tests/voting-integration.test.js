const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const crypto = require('node:crypto');
const express = require('express');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createVotingStore } = require('../voting');
const { createVotingService } = require('../voting-service');
const { createCommandHandler } = require('../bot-commands');
const { createQqBotRouter, signingKeys } = require('../qq-bot');
const { startTestServer } = require('../scripts/inventory-test-server');

const appId = 'voting-integration-app';
const appSecret = 'voting-integration-not-a-real-secret';
const openAt = Date.parse('2026-12-01T00:00:00+08:00');
const groupOpenid = 'private-voting-group-openid';
const characters = [
  { id: 'special_week', chineseSimplified: '特别周', english: 'Special Week' },
  { id: 'silence_suzuka', chineseSimplified: '无声铃鹿', english: 'Silence Suzuka' },
];

function response(data) { return { ok: true, status: 200, json: async () => data }; }
function request(url, options = {}) {
  return fetch(url, { ...options, headers: { Connection: 'close', ...options.headers } });
}

async function webhook(t, { file, bound = true, instant = openAt } = {}) {
  const directory = file ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'uma-voting-webhook-'));
  file ||= path.join(directory, 'data', 'voting.json');
  let current = instant;
  const now = () => current;
  const store = createVotingStore({ file, getCharacters: () => characters, now });
  if (bound) store.configureGroup(groupOpenid);
  const service = createVotingService({ store, now, sendAnnouncement: async () => {} });
  const contexts = [];
  const calls = [];
  const logs = [];
  const router = createQqBotRouter({
    enabled: true, appId, appSecret, now,
    handleCommand: createCommandHandler({
      getItems: () => characters,
      getConfig: () => ({ shopUrl: 'https://example.com/shop', events: [] }),
      handleVoting: (command, context) => {
        contexts.push({ ...context });
        return service.handleBinding(command, context) || store.handle(command, context);
      },
    }),
    fetchImpl: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      return url.endsWith('/app/getAppAccessToken')
        ? response({ access_token: 'voting-test-token', expires_in: 7200 })
        : response({ id: 'voting-test-reply' });
    },
    logger: { error: (...args) => logs.push(args) }, retryDelay: async () => {},
  });
  const app = express();
  app.use('/api/qq', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    service.stop();
    await router.whenIdle();
    const stopped = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await stopped;
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  });
  let nextMessage = 0;
  const url = `http://127.0.0.1:${server.address().port}/api/qq/webhook`;
  async function post(command, {
    kind = 'group', target = groupOpenid, userId = 'member-a',
    messageId = 'voting-message-' + (++nextMessage), author,
  } = {}) {
    const payload = {
      op: 0, t: kind === 'group' ? 'GROUP_AT_MESSAGE_CREATE' : 'C2C_MESSAGE_CREATE',
      d: {
        id: messageId, content: kind === 'group' ? '<@!123> ' + command : command,
        ...(kind === 'group' ? { group_openid: target } : {}),
        author: author === undefined
          ? kind === 'group' ? { member_openid: userId } : { user_openid: target }
          : author,
      },
    };
    const body = JSON.stringify(payload);
    const timestamp = String(Math.floor(now() / 1000));
    const before = calls.length;
    const received = await request(url, {
      method: 'POST', body,
      headers: {
        'Content-Type': 'application/json', 'X-Bot-Appid': appId,
        'X-Signature-Timestamp': timestamp,
        'X-Signature-Ed25519': crypto.sign(null, Buffer.from(timestamp + body), signingKeys(appSecret).privateKey).toString('hex'),
      },
    });
    assert.equal(received.status, 200);
    assert.deepEqual(await received.json(), { op: 12 });
    await router.whenIdle();
    assert.deepEqual(logs, []);
    return calls.slice(before).filter((call) => call.url.endsWith('/messages'));
  }
  return { file, store, service, contexts, post, setTime: (value) => { current = value; } };
}

function content(messages) {
  assert.equal(messages.length, 1);
  assert.equal(messages[0].body.msg_type, 0);
  assert.equal(messages[0].body.markdown, undefined);
  assert.doesNotMatch(messages[0].body.content, /已经收到投票|<qqbot-at-user/);
  return messages[0].body.content;
}

function assertReceipt(messages, { messageId, userId = 'member-a', name = '特别周' }) {
  assert.deepEqual(messages, [{
    url: 'https://api.bot.qq.com/v2/groups/' + groupOpenid + '/messages',
    body: {
      msg_id: messageId, msg_seq: 1, msg_type: 2,
      markdown: { content: '<qqbot-at-user id="' + userId + '" />，已经收到投票！投票角色为 ' + name },
    },
  }]);
}

async function backend(t, options = {}) {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const server = startTestServer({ port, ...options });
  t.after(() => server.stop());
  await server.ready;
  return {
    ...server,
    async api(route = '', { password = server.password, method = 'GET' } = {}) {
      const result = await request(server.url + '/api/admin/voting' + route, {
        method, headers: password === null ? {} : { 'X-Password': password },
      });
      return { response: result, status: result.status, data: await result.json() };
    },
  };
}

test('真实签名投票逐一@实际投票人并确认角色，同角色重复及改投均回复且回调重放不重复回复', async (t) => {
  const f = await webhook(t);
  assertReceipt(await f.post('/投票 特别周', { messageId: 'first-vote' }), { messageId: 'first-vote' });
  assert.deepEqual(f.contexts[0], {
    kind: 'group', target: groupOpenid, messageId: 'first-vote', userId: 'member-a',
  });
  assertReceipt(await f.post('/投票 特别周', { userId: 'member-b', messageId: 'second-vote' }), {
    messageId: 'second-vote', userId: 'member-b',
  });
  assertReceipt(await f.post('/投票 Special Week', { messageId: 'same-choice-vote' }), { messageId: 'same-choice-vote' });
  assert.equal(f.store.snapshot().totalVotes, 2);
  assert.equal(f.store.snapshot().results[0].votes, 2);
  assert.deepEqual(await f.post('/投票 特别周', { messageId: 'first-vote' }), []);
  assert.deepEqual(await f.post('/投票 Special Week', { messageId: 'same-choice-vote' }), []);
  assertReceipt(await f.post('/投票 Silence Suzuka', { messageId: 'changed-vote' }), {
    messageId: 'changed-vote', name: '无声铃鹿',
  });
  assert.deepEqual(await f.post('/投票 Silence Suzuka', { messageId: 'changed-vote' }), []);
  const summary = f.store.snapshot();
  assert.equal(summary.totalVotes, 2);
  assert.deepEqual(summary.results.map(({ characterId, votes }) => [characterId, votes]).sort(), [
    ['silence_suzuka', 1], ['special_week', 1],
  ]);
  const restarted = await webhook(t, { file: f.file });
  assert.deepEqual(await restarted.post('/投票 特别周', { messageId: 'first-vote' }), []);
  assert.deepEqual(await restarted.post('/投票 Special Week', { messageId: 'same-choice-vote' }), []);
  assert.deepEqual(await restarted.post('/投票 Silence Suzuka', { messageId: 'changed-vote' }), []);
  assert.deepEqual(restarted.store.snapshot().results, summary.results);
  assert.equal(restarted.store.snapshot().totalVotes, 2);
  const serialized = JSON.stringify(summary);
  for (const privateValue of [groupOpenid, 'member-a', 'member-b', 'userKey', 'seen']) {
    assert.equal(serialized.includes(privateValue), false);
  }
});

test('私聊、其他群、未知角色及缺少成员身份只回复拒绝，2日零点之后拒绝投票', async (t) => {
  const f = await webhook(t);
  assert.match(content(await f.post('/投票 特别周', { kind: 'c2c', target: 'private-user' })), /群790740680/);
  assert.match(content(await f.post('/投票 特别周', { target: 'different-group' })), /790740680/);
  assert.match(content(await f.post('/投票 特别周', { author: { user_openid: 'wrong-author-field' } })), /无法确认|重新/);
  assert.match(content(await f.post('/投票 不存在的马娘')), /没有找到/);
  assert.match(content(await f.post('/投票')), /用法/);
  assert.equal(f.store.snapshot().totalVotes, 0);
  await f.post('/投票 特别周');
  f.setTime(Date.parse('2026-12-02T00:00:00+08:00'));
  assert.match(content(await f.post('/投票 无声铃鹿')), /截止|未开始/);
  assert.equal(f.store.snapshot().totalVotes, 1);
  assert.equal(f.store.snapshot().results[0].characterId, 'special_week');
});

test('后台生成的一次性口令只允许在群内绑定，错误口令不能绑定或覆盖目标群', async (t) => {
  const f = await webhook(t, { bound: false });
  assert.match(content(await f.post('/投票 特别周')), /绑定/);
  assert.equal(f.store.getGroupOpenid(), null);
  const binding = f.service.createBinding();
  assert.match(binding.command, /^\/绑定投票群\s+\S+$/);
  assert.ok(Date.parse(binding.expiresAt) > openAt);
  assert.match(content(await f.post('/绑定投票群 wrong-token')), /口令|无效|失效/);
  assert.equal(f.store.getGroupOpenid(), null);
  await f.post(binding.command, { kind: 'c2c', target: 'private-user' });
  assert.equal(f.store.getGroupOpenid(), null);
  assert.match(content(await f.post(binding.command)), /绑定/);
  assert.equal(f.store.getGroupOpenid(), groupOpenid);
  await f.post(binding.command, { target: 'different-group' });
  assert.equal(f.store.getGroupOpenid(), groupOpenid);
  assert.throws(() => f.service.createBinding(), (error) => error.status === 409);
  await f.post('/投票 特别周');
  assert.equal(f.store.snapshot().totalVotes, 1);
});

test('投票后台和口令接口均需管理密码，读取不创建存档且不泄漏机器人凭据', async (t) => {
  const server = await backend(t, { qqBot: { appId, appSecret } });
  for (const password of [null, 'wrong-password']) {
    assert.equal((await server.api('', { password })).status, 401);
    assert.equal((await server.api('/binding', { password, method: 'POST' })).status, 401);
  }
  const result = await server.api();
  assert.equal(result.status, 200);
  assert.equal(result.response.headers.get('cache-control'), 'no-store');
  assert.equal(result.data.groupNumber, '790740680');
  assert.equal(result.data.timezone, 'Asia/Shanghai');
  assert.equal(result.data.groupBound, false);
  assert.equal(result.data.totalVotes, 0);
  assert.deepEqual(result.data.results, []);
  assert.deepEqual(result.data.bot, { enabled: true, configured: true });
  for (const secret of [appSecret, appId, server.password, 'QQ_BOT_APP_SECRET', 'access_token']) {
    assert.equal(JSON.stringify(result.data).includes(secret), false);
  }
  assert.equal(fs.existsSync(path.join(server.directory, 'data', 'voting.json')), false);
  const token = await server.api('/binding', { method: 'POST' });
  assert.equal(token.status, 200);
  assert.match(token.data.command, /^\/绑定投票群\s+\S+$/);
  assert.ok(Number.isFinite(Date.parse(token.data.expiresAt)));
  assert.equal(token.response.headers.get('cache-control'), 'no-store');
});

test('后台可读取持久化历史排名，月份校验失败不修改投票记录且接口不泄露用户标识', async (t) => {
  let savedBytes;
  const server = await backend(t, {
    prepare(directory) {
      const file = path.join(directory, 'data', 'voting.json');
      const store = createVotingStore({
        file, getCharacters: () => characters, now: () => Date.parse('2026-11-01T12:00:00+08:00'),
      });
      store.configureGroup(groupOpenid);
      store.handle('/投票 特别周', { kind: 'group', target: groupOpenid, userId: 'history-user-a', messageId: 'history-a' });
      store.handle('/投票 无声铃鹿', { kind: 'group', target: groupOpenid, userId: 'history-user-b', messageId: 'history-b' });
      store.handle('/投票 特别周', { kind: 'group', target: groupOpenid, userId: 'history-user-c', messageId: 'history-c' });
      store.markAnnouncementSent('2026-11');
      savedBytes = fs.readFileSync(file, 'utf8');
    },
  });
  const history = await server.api('?month=2026-11');
  assert.equal(history.status, 200);
  assert.equal(history.data.selectedMonth, '2026-11');
  assert.ok(history.data.months.includes('2026-11'));
  assert.equal(history.data.groupBound, true);
  assert.equal(history.data.totalVotes, 3);
  assert.deepEqual(history.data.results.map(({ characterId, votes }) => [characterId, votes]), [
    ['special_week', 2], ['silence_suzuka', 1],
  ]);
  assert.equal(history.data.announcement.status, 'sent');
  for (const privateValue of [groupOpenid, 'history-user-a', 'history-user-b', 'history-user-c', 'userKey', 'seen']) {
    assert.equal(JSON.stringify(history.data).includes(privateValue), false);
  }
  assert.equal((await server.api('/binding', { method: 'POST' })).status, 409);
  for (const query of ['?month=2026-13', '?month=2026-1', '?month=invalid', '?month[]=2026-11', '?month=2026-11&month=2026-12']) {
    assert.equal((await server.api(query)).status, 400, query);
  }
  assert.equal(fs.readFileSync(path.join(server.directory, 'data', 'voting.json'), 'utf8'), savedBytes);
});

test('投票存档损坏时接口明确不可用，拒绝生成口令且保留原始数据', async (t) => {
  const broken = '{ broken-voting-data';
  const server = await backend(t, {
    prepare(directory) {
      fs.mkdirSync(path.join(directory, 'data'), { recursive: true });
      fs.writeFileSync(path.join(directory, 'data', 'voting.json'), broken);
    },
  });
  assert.equal((await server.api()).status, 503);
  assert.equal((await server.api('/binding', { method: 'POST' })).status, 503);
  assert.equal(fs.readFileSync(path.join(server.directory, 'data', 'voting.json'), 'utf8'), broken);
  assert.equal((await request(server.url + '/api/items')).status, 200);
});
