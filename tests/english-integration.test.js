const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const crypto = require('node:crypto');
const express = require('express');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createEnglishGame } = require('../english-game');
const { createCommandHandler } = require('../bot-commands');
const { createQqBotRouter, signingKeys } = require('../qq-bot');

const appId = 'english-integration-app';
const appSecret = 'english-integration-test-only';
const instant = Date.parse('2026-12-11T04:00:00Z');
const characters = [
  { id: 'special_week', english: 'Special Week', chineseSimplified: '特别周' },
  { id: 'silence_suzuka', english: 'Silence Suzuka', chineseSimplified: '无声铃鹿' },
];
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jM1sAAAAASUVORK5CYII=', 'base64');

function response(data) {
  return { ok: true, status: 200, json: async () => data };
}

async function fixture(t, file, randomInt = () => 0) {
  const directory = file ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'uma-english-qq-'));
  file ||= path.join(directory, 'data', 'english-game.json');
  const game = createEnglishGame({ file, getCharacters: () => characters, randomInt, now: () => instant });
  const contexts = [];
  const calls = [];
  const logs = [];
  const router = createQqBotRouter({
    enabled: true, appId, appSecret, now: () => instant,
    handleCommand: createCommandHandler({
      getItems: () => characters.map((item) => ({ ...item, status: 'none' })),
      getConfig: () => ({ shopUrl: 'https://example.com/shop', events: [] }),
      renderImage: () => png,
      handleGame: (command, context) => {
        contexts.push({ ...context });
        return game.handle(command, context);
      },
    }),
    fetchImpl: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      return url.endsWith('/app/getAppAccessToken')
        ? response({ access_token: 'test-only-token', expires_in: '7200' })
        : url.endsWith('/files') ? response({ file_info: 'test-only-file-info' })
          : response({ id: 'test-only-reply' });
    },
    logger: { error: (...args) => logs.push(args) },
    retryDelay: async () => {},
  });
  const app = express();
  app.use('/api/qq', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await router.whenIdle();
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await closed;
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  });
  let nextMessage = 0;
  const url = `http://127.0.0.1:${server.address().port}/api/qq/webhook`;
  async function post(text, {
    kind = 'group', target = 'group-1', messageId = 'message-' + (++nextMessage),
  } = {}) {
    const payload = {
      op: 0, t: kind === 'group' ? 'GROUP_AT_MESSAGE_CREATE' : 'C2C_MESSAGE_CREATE',
      d: {
        id: messageId,
        content: kind === 'group' ? '<@!123> ' + text : text,
        ...(kind === 'group' ? { group_openid: target } : { author: { user_openid: target } }),
      },
    };
    const body = JSON.stringify(payload);
    const timestamp = String(instant / 1000);
    const start = calls.length;
    const result = await fetch(url, {
      method: 'POST',
      headers: {
        Connection: 'close', 'Content-Type': 'application/json', 'X-Bot-Appid': appId,
        'X-Signature-Timestamp': timestamp,
        'X-Signature-Ed25519': crypto.sign(null, Buffer.from(timestamp + body), signingKeys(appSecret).privateKey).toString('hex'),
      },
      body,
    });
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { op: 12 });
    await router.whenIdle();
    assert.deepEqual(logs, []);
    return calls.slice(start).filter((call) => call.url.endsWith('/messages'));
  }
  return { file, post, contexts };
}

function content(messages) {
  assert.equal(messages.length, 1);
  assert.equal(messages[0].body.msg_type, 0);
  return messages[0].body.content;
}

test('群聊开场免费揭一种字母，查看与重复猜不重抽，后续全部位置揭字并可全名通关', async (t) => {
  let draws = 0;
  const f = await fixture(t, undefined, () => { draws++; return 0; });
  const opened = await f.post('/猜马娘', { messageId: 'start' });
  assert.match(content(opened), /S _ _ _ _ _ _   _ _ _ _/);
  assert.match(content(opened), /6\/6/);
  assert.doesNotMatch(content(opened), /Special Week|特别周/i);
  assert.equal(opened[0].url, 'https://api.bot.qq.com/v2/groups/group-1/messages');
  assert.equal(opened[0].body.msg_id, 'start');
  assert.deepEqual(f.contexts[0], { kind: 'group', target: 'group-1', messageId: 'start' });

  const drawsAtStart = draws;
  assert.ok(drawsAtStart > 0);
  const repeated = content(await f.post('/猜字母 s'));
  assert.match(repeated, /S _ _ _ _ _ _   _ _ _ _/);
  assert.match(repeated, /6\/6/);
  assert.match(repeated, /已经|已.*揭|已.*猜|不扣体力/);
  const existing = content(await f.post('/猜马娘'));
  assert.match(existing, /S _ _ _ _ _ _   _ _ _ _/);
  assert.match(existing, /6\/6/);
  assert.equal(draws, drawsAtStart);

  assert.match(content(await f.post(' ／猜字母 e ')), /S _ E _ _ _ _   _ E E _/);
  const won = content(await f.post('/猜答案 special week'));
  assert.match(won, /Special Week/i);
  assert.match(won, /通关|答对|成功/);
  assert.match(content(await f.post('/猜字母 A')), /没有|未开始|先.*猜马娘|进行中/);
});

test('群共享已猜字母，不同群和同名目标的私聊房间互不影响', async (t) => {
  const f = await fixture(t);
  await f.post('/猜马娘', { target: 'same-target' });
  await f.post('/猜字母 E', { target: 'same-target' });
  assert.match(content(await f.post('/猜马娘', { target: 'same-target' })), /S _ E _ _ _ _   _ E E _/);
  assert.match(content(await f.post('/猜马娘', { target: 'other-group' })), /S _ _ _ _ _ _   _ _ _ _/);
  const privateOpened = await f.post('/猜马娘', { kind: 'c2c', target: 'same-target' });
  assert.match(content(privateOpened), /S _ _ _ _ _ _   _ _ _ _/);
  assert.equal(privateOpened[0].url, 'https://api.bot.qq.com/v2/users/same-target/messages');

  assert.match(content(await f.post('/结束猜马娘', { target: 'same-target' })), /Special Week/i);
  assert.match(content(await f.post('/猜马娘', { kind: 'c2c', target: 'same-target' })), /S _ _ _ _ _ _   _ _ _ _/);
  assert.match(content(await f.post('/猜马娘', { target: 'other-group' })), /S _ _ _ _ _ _   _ _ _ _/);
});

test('QQ 重复事件不重复扣体力，重启保留开场字母且不额外揭字，并拒绝旧消息重放', async (t) => {
  const f = await fixture(t);
  await f.post('/猜马娘', { messageId: 'first-start' });
  const wrong = await f.post('/猜字母 Z', { messageId: 'wrong-z' });
  assert.equal(wrong.length, 1);
  assert.deepEqual(await f.post('/猜字母 Z', { messageId: 'wrong-z' }), []);
  const before = content(await f.post('/猜马娘', { messageId: 'before-restart' }));
  assert.match(before, /S _ _ _ _ _ _   _ _ _ _/);
  assert.match(before, /5\/6/);
  const restarted = await fixture(t, f.file, () => { throw new Error('继续已有题目不应重抽字母或角色'); });
  assert.deepEqual(await restarted.post('/猜字母 Z', { messageId: 'wrong-z' }), []);
  const after = content(await restarted.post('/猜马娘', { messageId: 'after-restart' }));
  assert.equal(after, before);
  const repeated = content(await restarted.post('/猜字母 S', { messageId: 'initial-letter-after-restart' }));
  assert.match(repeated, /S _ _ _ _ _ _   _ _ _ _/);
  assert.match(repeated, /5\/6/);
  assert.match(content(await restarted.post('/猜答案 Special Week', { messageId: 'win-after-restart' })), /Special Week/i);
});

test('接入游戏后保留三条查询的图文链路，普通聊天与已移除的旧游戏指令不回复', async (t) => {
  const f = await fixture(t);
  for (const [command, description] of [
    ['/御守角色', '下面是御守制作清单哦～'], ['/出摊计划', '下面是我们的出摊计划！'],
  ]) {
    const replies = await f.post(command);
    assert.equal(replies.length, 2);
    assert.equal(replies[0].body.msg_type, 0);
    assert.equal(replies[0].body.content, description);
    assert.equal(replies[1].body.msg_type, 7);
    assert.deepEqual(replies[1].body.media, { file_info: 'test-only-file-info' });
  }
  assert.match(content(await f.post('/淘宝店铺')), /https:\/\/example.com\/shop/);
  for (const text of ['大家好', '/猜英语', '/猜英语额外', '/不存在的指令']) {
    assert.deepEqual(await f.post(text), []);
  }
});

test('积分和排行榜指令保持安静且不写存档，英文全名通关不再显示积分或玩家编号', async (t) => {
  const f = await fixture(t);
  const removedCommands = ['/排行榜', '/排行榜 2', '/猜马娘排行', '/英语排行'];
  for (const command of removedCommands) {
    assert.deepEqual(await f.post(command), []);
    assert.equal(fs.existsSync(f.file), false);
  }

  await f.post('/猜马娘');
  const before = fs.readFileSync(f.file, 'utf8');
  for (const command of removedCommands) {
    assert.deepEqual(await f.post(command), []);
    assert.equal(fs.readFileSync(f.file, 'utf8'), before);
  }
  const won = content(await f.post('/猜答案 Special Week'));
  assert.match(won, /Special Week/i);
  assert.match(won, /通关|答对|成功/);
  assert.doesNotMatch(won, /玩家\d+|积分|累计|排行榜|\+\d+分/);
  const saved = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  assert.equal(Object.hasOwn(saved, 'players'), false);
  assert.equal(Object.hasOwn(saved, 'standings'), false);
});

test('无群作者信息也能猜字母并通关，最后字母揭晓仅公布答案', async (t) => {
  const f = await fixture(t);
  const opened = content(await f.post('/猜马娘'));
  assert.match(opened, /6\/6/);
  assert.doesNotMatch(opened, /玩家\d+|积分|排行榜/);
  assert.match(content(await f.post('/猜字母 Z')), /5\/6/);
  for (const letter of 'SPECIALW') await f.post('/猜字母 ' + letter);
  const won = content(await f.post('/猜字母 K', { messageId: 'last-letter' }));
  assert.match(won, /通关/);
  assert.match(won, /Special Week/i);
  assert.doesNotMatch(won, /玩家\d+|积分|累计|排行榜|\+\d+分/);
  assert.deepEqual(await f.post('/猜字母 K', { messageId: 'last-letter' }), []);
  assert.match(content(await f.post('/猜字母 A')), /没有|未开始|先.*猜马娘|进行中/);
  assert.match(content(await f.post('/淘宝店铺')), /https:\/\/example.com\/shop/);
});
