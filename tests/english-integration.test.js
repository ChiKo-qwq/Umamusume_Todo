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

async function fixture(t, file) {
  const directory = file ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'uma-english-qq-'));
  file ||= path.join(directory, 'data', 'english-game.json');
  const game = createEnglishGame({ file, getCharacters: () => characters, randomInt: () => 0, now: () => instant });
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
    kind = 'group', target = 'group-1', messageId = 'message-' + (++nextMessage), actorId = 'member-1',
  } = {}) {
    const payload = {
      op: 0, t: kind === 'group' ? 'GROUP_AT_MESSAGE_CREATE' : 'C2C_MESSAGE_CREATE',
      d: {
        id: messageId,
        content: kind === 'group' ? '<@!123> ' + text : text,
        ...(kind === 'group'
          ? { group_openid: target, ...(actorId === null ? {} : { author: { member_openid: actorId } }) }
          : { author: { user_openid: target } }),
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

test('群聊英文挑战经真实验签路由完成开题、全部位置揭字和全名通关', async (t) => {
  const f = await fixture(t);
  const opened = await f.post('/猜马娘', { messageId: 'start' });
  assert.match(content(opened), /_ _ _ _ _ _ _   _ _ _ _/);
  assert.doesNotMatch(content(opened), /Special Week|特别周/i);
  assert.equal(opened[0].url, 'https://api.bot.qq.com/v2/groups/group-1/messages');
  assert.equal(opened[0].body.msg_id, 'start');
  assert.deepEqual(f.contexts[0], { kind: 'group', target: 'group-1', messageId: 'start', actorId: 'member-1' });

  assert.match(content(await f.post(' ／猜字母 e ')), /_ _ E _ _ _ _   _ E E _/);
  const won = content(await f.post('/猜答案 special week'));
  assert.match(won, /Special Week/i);
  assert.match(won, /通关|答对|成功/);
  assert.match(content(await f.post('/猜字母 A')), /没有|未开始|先.*猜马娘|进行中/);
});

test('群共享已猜字母，不同群和同名目标的私聊房间互不影响', async (t) => {
  const f = await fixture(t);
  await f.post('/猜马娘', { target: 'same-target' });
  await f.post('/猜字母 E', { target: 'same-target' });
  assert.match(content(await f.post('/猜马娘', { target: 'same-target' })), /_ _ E _ _ _ _   _ E E _/);
  assert.match(content(await f.post('/猜马娘', { target: 'other-group' })), /_ _ _ _ _ _ _   _ _ _ _/);
  const privateOpened = await f.post('/猜马娘', { kind: 'c2c', target: 'same-target' });
  assert.match(content(privateOpened), /_ _ _ _ _ _ _   _ _ _ _/);
  assert.equal(privateOpened[0].url, 'https://api.bot.qq.com/v2/users/same-target/messages');

  assert.match(content(await f.post('/结束猜马娘', { target: 'same-target' })), /Special Week/i);
  assert.match(content(await f.post('/猜马娘', { kind: 'c2c', target: 'same-target' })), /_ _ _ _ _ _ _   _ _ _ _/);
  assert.match(content(await f.post('/猜马娘', { target: 'other-group' })), /_ _ _ _ _ _ _   _ _ _ _/);
});

test('QQ 重复事件不重复扣体力，重建处理器后仍继续原题并拒绝旧消息重放', async (t) => {
  const f = await fixture(t);
  await f.post('/猜马娘', { messageId: 'first-start' });
  const wrong = await f.post('/猜字母 Z', { messageId: 'wrong-z' });
  assert.equal(wrong.length, 1);
  assert.deepEqual(await f.post('/猜字母 Z', { messageId: 'wrong-z' }), []);
  const before = content(await f.post('/猜马娘', { messageId: 'before-restart' }));
  const restarted = await fixture(t, f.file);
  assert.deepEqual(await restarted.post('/猜字母 Z', { messageId: 'wrong-z' }), []);
  const after = content(await restarted.post('/猜马娘', { messageId: 'after-restart' }));
  assert.equal(after, before);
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

test('全名通关加一分，总榜按相同平台标识累计，重投和重启不重复加分', async (t) => {
  const f = await fixture(t);
  await f.post('/猜马娘', { actorId: 'member-red', messageId: 'score-start' });
  await f.post('/猜字母 E', { actorId: 'member-blue', messageId: 'score-letter' });
  await f.post('/猜字母 Z', { actorId: 'member-zero', messageId: 'score-wrong' });
  const winner = content(await f.post('/猜答案 Special Week', { actorId: 'member-blue', messageId: 'score-win' }));
  assert.match(winner, /玩家2/);
  assert.match(winner, /\+1分/);

  const ranking = content(await f.post('/排行榜', { actorId: 'member-red', messageId: 'rank-before' }));
  assert.match(ranking, /玩家2[^\n]*1分[^\n]*答对1题/);
  assert.match(ranking, /玩家1[^\n]*0分/);
  assert.match(ranking, /玩家3[^\n]*0分/);
  assert.equal((ranking.match(/^\d+\.\s*玩家\d+/gm) || []).length, 3);
  assert.doesNotMatch(ranking, /member-red|member-blue|member-zero|group-1/);
  assert.deepEqual(await f.post('/猜答案 Special Week', { actorId: 'member-blue', messageId: 'score-win' }), []);
  assert.equal(content(await f.post('/排行榜', { actorId: 'member-red', messageId: 'rank-duplicate' })), ranking);

  const restarted = await fixture(t, f.file);
  assert.deepEqual(await restarted.post('/猜答案 Special Week', { actorId: 'member-blue', messageId: 'score-win' }), []);
  assert.equal(content(await restarted.post('/排行榜', { actorId: 'member-red', messageId: 'rank-restart' })), ranking);
  assert.equal(content(await restarted.post('/排行榜', { target: 'other-group', actorId: 'member-red', messageId: 'other-rank' })), ranking);

  // 仅相同平台 actorId 合并；私聊目标本身就是 user_openid。
  await restarted.post('/猜马娘', { kind: 'c2c', target: 'member-blue', messageId: 'private-start' });
  await restarted.post('/猜答案 Special Week', { kind: 'c2c', target: 'member-blue', messageId: 'private-win' });
  const privateRank = content(await restarted.post('/排行榜', { kind: 'c2c', target: 'member-blue', messageId: 'private-rank' }));
  assert.match(privateRank, /玩家2[^\n]*2分[^\n]*答对2题/);
  assert.match(privateRank, /玩家1[^\n]*0分/);
  assert.match(privateRank, /玩家3[^\n]*0分/);
  assert.doesNotMatch(privateRank, /玩家4|member-blue/);
  assert.equal(content(await restarted.post('/排行榜', { actorId: 'member-blue', messageId: 'group-rank-final' })), privateRank);

  await restarted.post('/猜马娘', { target: 'other-group', actorId: 'member-blue', messageId: 'second-group-start' });
  await restarted.post('/猜答案 Special Week', { target: 'other-group', actorId: 'member-blue', messageId: 'second-group-win' });
  assert.match(content(await restarted.post('/排行榜', { actorId: 'member-blue', messageId: 'merged-rank' })), /玩家2[^\n]*3分[^\n]*答对3题/);
});

test('揭开最后一个字母的玩家获得通关分，排行榜查看者不被登记为参与者', async (t) => {
  const f = await fixture(t);
  await f.post('/猜马娘', { actorId: 'starter' });
  for (const letter of 'SPECIALW') await f.post('/猜字母 ' + letter, { actorId: 'letter-player' });
  const winner = content(await f.post('/猜字母 K', { actorId: 'letter-player', messageId: 'last-letter' }));
  assert.match(winner, /通关/);
  assert.match(winner, /玩家2/);
  assert.match(winner, /\+1分/);
  const ranking = content(await f.post('/排行榜', { actorId: 'spectator' }));
  assert.match(ranking, /玩家2[^\n]*1分/);
  assert.match(ranking, /玩家1[^\n]*0分/);
  assert.doesNotMatch(ranking, /玩家3|letter-player|spectator|starter/);
});

test('全局排行榜按积分选前十名，不取最先参与的十人，也不提供分页', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.post('/猜英语'), []);
  for (let index = 1; index <= 23; index++) {
    await f.post('/猜马娘', { actorId: 'participant-' + index });
    await f.post(index >= 14 ? '/猜答案 Special Week' : '/结束猜马娘', { actorId: 'participant-' + index });
  }
  const ranking = content(await f.post('/排行榜', { actorId: 'spectator' }));
  const rows = [...ranking.matchAll(/^\d+\.\s*玩家(\d+)[^\n]*1分/gm)].map((match) => Number(match[1]));
  assert.equal((ranking.match(/^\d+\.\s*玩家\d+/gm) || []).length, 10);
  assert.deepEqual(rows, Array.from({ length: 10 }, (_, index) => index + 14));
  assert.doesNotMatch(ranking, /participant-|spectator|玩家24/);
  const usage = content(await f.post('/排行榜 2', { actorId: 'spectator' }));
  assert.match(usage, /用法|不.*分页|无需.*页/);
  assert.doesNotMatch(usage, /^\d+\.\s*玩家\d+/m);
});

test('缺少群发送者身份时游戏不扣体力，已有店铺查询仍可回复', async (t) => {
  const f = await fixture(t);
  await f.post('/猜马娘');
  assert.match(content(await f.post('/猜字母 Z', { actorId: null })), /无法确认|身份/);
  assert.match(content(await f.post('/猜马娘')), /6\/6/);
  assert.match(content(await f.post('/淘宝店铺', { actorId: null })), /https:\/\/example.com\/shop/);
});
