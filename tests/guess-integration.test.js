const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const { createGuessGame } = require('../guess-game');
const { createCommandHandler } = require('../bot-commands');
const { createQqBotRouter, signingKeys } = require('../qq-bot');

const appId = 'guess-integration-app';
const appSecret = 'guess-integration-only-not-a-real-secret';
const instant = Date.parse('2026-12-10T04:00:00Z');
const timestamp = String(instant / 1000);
const character = {
  id: 'special_week', chineseSimplified: '特别周', chineseTraditional: '特別週',
  japanese: 'スペシャルウィーク', english: 'Special Week',
};
const shopUrl = 'https://shop418316752.taobao.com/category.htm';

function response(data) {
  return { ok: true, status: 200, json: async () => data };
}

function world(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ura-guess-integration-'));
  const file = path.join(directory, 'data', 'guess-game.json');
  const servers = [];
  let nextMessage = 0;
  t.after(async () => {
    await Promise.all(servers.map((server) => server.stop()));
    fs.rmSync(directory, { recursive: true, force: true });
  });

  async function start() {
    const game = createGuessGame({ file, getCharacters: () => [structuredClone(character)], now: () => instant, randomInt: () => 0 });
    const handleCommand = createCommandHandler({
      getItems: () => [character], getConfig: () => ({ shopUrl, events: [] }),
      handleGame: (text, context) => game.handle(text, context),
    });
    const outgoing = [];
    const errors = [];
    const router = createQqBotRouter({
      enabled: true, appId, appSecret, handleCommand, now: () => instant,
      retryDelay: async () => {}, logger: { error: (...args) => errors.push(args) },
      fetchImpl: async (url, request) => {
        if (url.endsWith('/app/getAppAccessToken')) return response({ access_token: 'mock-token', expires_in: 7200 });
        assert.ok(url.endsWith('/messages'), '本集成只发送文字，不应上传或请求真实接口');
        outgoing.push({ url, body: JSON.parse(request.body) });
        return response({ id: 'mock-reply-' + outgoing.length });
      },
    });
    const app = express();
    app.use('/api/qq', router);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/api/qq/webhook`;
    let stopping;
    const stop = () => stopping ||= (async () => {
      await router.whenIdle();
      const stopped = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await stopped;
    })();
    const running = { stop };
    servers.push(running);

    async function post(text, { kind = 'group', target = 'group-1', actorId = 'member-1', messageId = 'guess-' + (++nextMessage) } = {}) {
      const payload = {
        op: 0, id: 'outer-' + messageId,
        t: kind === 'group' ? 'GROUP_AT_MESSAGE_CREATE' : 'C2C_MESSAGE_CREATE',
        d: kind === 'group'
          ? { id: messageId, group_openid: target, author: actorId === null ? {} : { member_openid: actorId }, content: `<@!${appId}> ${text}` }
          : { id: messageId, author: { user_openid: target }, content: text },
      };
      const body = JSON.stringify(payload, null, 2);
      const before = outgoing.length;
      const result = await fetch(url, {
        method: 'POST', body,
        headers: {
          'Content-Type': 'application/json', Connection: 'close', 'X-Bot-Appid': appId,
          'X-Signature-Timestamp': timestamp,
          'X-Signature-Ed25519': crypto.sign(null, Buffer.from(timestamp + body), signingKeys(appSecret).privateKey).toString('hex'),
        },
      });
      assert.equal(result.status, 200);
      assert.deepEqual(await result.json(), { op: 12 });
      await router.whenIdle();
      const messages = outgoing.slice(before);
      for (const { body: reply } of messages) {
        assert.equal(reply.msg_type, 0);
        assert.equal(reply.msg_seq, 1);
        assert.equal(reply.msg_id, messageId);
        assert.ok(Buffer.byteLength(reply.content, 'utf8') <= 1800);
        if (text !== '/淘宝店铺') {
          assert.ok(!reply.content.includes(target), '游戏回复不得泄露房间 OpenID');
          if (actorId) assert.ok(!reply.content.includes(actorId), '游戏回复不得泄露玩家 OpenID');
        }
      }
      assert.deepEqual(errors, []);
      return { messages, content: messages.map(({ body: reply }) => reply.content).join('\n'), messageId };
    }
    return { post, stop, outgoing };
  }
  return { file, start, bytes: () => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null };
}

test('真实 QQ 群消息链路可开局、提示并接受四语言答案，积分进入本群排行榜', async (t) => {
  const w = world(t);
  const server = await w.start();
  const aliases = ['特别周', '特別週', 'スペシャルウィーク', '  sPeCiAl   wEeK  '];
  for (let index = 0; index < aliases.length; index++) {
    const context = { target: 'language-room-' + index, actorId: 'language-player-' + index };
    const opened = await server.post('/猜马娘', context);
    assert.equal(opened.messages.length, 1);
    assert.match(opened.content, /猜马娘/);
    assert.doesNotMatch(opened.content, /特别周|特別週|スペシャルウィーク|Special Week/i);
    const hint = await server.post('/提示', context);
    assert.equal(hint.messages.length, 1);
    assert.match(hint.content, /提示|首字母/);
    const won = await server.post('/猜 ' + aliases[index], context);
    assert.match(won.content, /答对/);
    assert.match(won.content, /特别周/);
    assert.match(won.content, /\+2分/);
    const ranking = await server.post('/猜马娘排行', context);
    assert.match(ranking.content, /玩家1[^\n]*2分/);
    assert.match(ranking.content, /答对1题/);
  }
  assert.ok(fs.existsSync(w.file));
});

test('重建游戏和 QQ 路由后仍保留积分，旧胜利消息重放不会再次计分或回复', async (t) => {
  const w = world(t);
  const first = await w.start();
  const context = { target: 'persistent-room', actorId: 'persistent-player' };
  await first.post('/猜马娘', context);
  const won = await first.post('/猜 特别周', { ...context, messageId: 'persistent-winning-message' });
  assert.match(won.content, /\+3分/);
  await first.stop();
  const second = await w.start();
  const saved = w.bytes();
  const replay = await second.post('/猜 特别周', { ...context, messageId: won.messageId });
  assert.deepEqual(replay.messages, []);
  assert.equal(w.bytes(), saved, '跨重启重放不能改写游戏数据');
  const ranking = await second.post('/猜马娘排行', context);
  assert.match(ranking.content, /玩家1[^\n]*3分/);
  assert.match(ranking.content, /答对1题/);
  assert.doesNotMatch(ranking.content, /6分/);
  await second.post('/猜马娘', context);
  const duplicateAgain = await second.post('/猜 特别周', { ...context, messageId: won.messageId });
  assert.deepEqual(duplicateAgain.messages, []);
  const current = await second.post('/猜 特别周', context);
  assert.match(current.content, /答对/);
  assert.match(current.content, /累计6分/);
});

test('群聊、其他群与单聊独立；无玩家身份不会建立游戏数据，原店铺查询仍可用', async (t) => {
  const w = world(t);
  const server = await w.start();
  const before = w.bytes();
  const missing = await server.post('/猜马娘', { target: 'anonymous-room', actorId: null });
  assert.match(missing.content, /无法确认答题玩家/);
  assert.equal(w.bytes(), before);
  const shop = await server.post('/淘宝店铺', { target: 'anonymous-room', actorId: null });
  assert.equal(shop.content, '这是我们的淘宝店铺！\n' + shopUrl);
  assert.equal(w.bytes(), before);
  const common = { target: 'shared-target', actorId: 'group-player' };
  await server.post('/猜马娘', common);
  assert.match((await server.post('/猜 特别周', common)).content, /答对/);
  const isolatedGroup = await server.post('/猜 特别周', { target: 'other-group', actorId: 'group-player' });
  assert.doesNotMatch(isolatedGroup.content, /答对/);
  const privateContext = { kind: 'c2c', target: 'shared-target' };
  const isolatedPrivate = await server.post('/猜 特别周', privateContext);
  assert.doesNotMatch(isolatedPrivate.content, /答对/);
  await server.post('/猜马娘', privateContext);
  await server.post('/提示', privateContext);
  assert.match((await server.post('/猜 Special Week', privateContext)).content, /\+2分/);
  assert.match((await server.post('/猜马娘排行', privateContext)).content, /玩家1[^\n]*2分/);
  assert.match((await server.post('/猜马娘排行', common)).content, /玩家1[^\n]*3分/);
});

test('QQ 主动结束会揭晓且不加分，隔离其他群与单聊；跨重启重放结束消息不取消新局', async (t) => {
  const w = world(t);
  const first = await w.start();
  const group = { target: 'ending-room', actorId: 'original-player' };
  const otherGroup = { target: 'other-ending-room', actorId: 'other-player' };
  const privateRoom = { kind: 'c2c', target: 'ending-room' };
  for (const context of [group, otherGroup, privateRoom]) await first.post('/猜马娘', context);
  const ending = { ...group, actorId: 'ending-player', messageId: 'manual-ending-event' };
  const ended = await first.post('/结束猜马娘', ending);
  assert.equal(ended.messages.length, 1);
  assert.match(ended.content, /结束/);
  assert.match(ended.content, /特别周/);
  assert.doesNotMatch(ended.content, /答对了|\+\d+分/);
  const savedRoom = JSON.parse(w.bytes()).rooms.find((room) => room.kind === 'group' && room.target === group.target);
  assert.equal(savedRoom.round, null);
  assert.ok(savedRoom.players.every(({ score, wins }) => score === 0 && wins === 0));
  assert.match((await first.post('/结束猜马娘', group)).content, /没有进行中的/);
  assert.match((await first.post('/猜 特别周', otherGroup)).content, /\+3分/);
  assert.match((await first.post('/猜 Special Week', privateRoom)).content, /\+3分/);
  await first.post('/猜马娘', group);
  await first.stop();
  const restarted = await w.start();
  const beforeReplay = w.bytes();
  assert.deepEqual((await restarted.post('/结束猜马娘', ending)).messages, []);
  assert.equal(w.bytes(), beforeReplay);
  assert.match((await restarted.post('/猜 特別週', group)).content, /\+3分，累计3分/);
});
