const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('node:crypto');
const express = require('express');
const { once } = require('node:events');
const { createQqBotRouter, createQqClient, signingKeys, MAX_IMAGE_BYTES } = require('../qq-bot');

const appId = '123456789';
const appSecret = 'test-secret-not-real';
const instant = Date.parse('2026-12-09T04:00:00Z');
const timestamp = String(instant / 1000);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jM1sAAAAASUVORK5CYII=', 'base64');
const picture = { type: 'image', buffer: png, filename: 'characters.png' };
const textReply = { type: 'text', content: '淘宝店铺：https://shop418316752.taobao.com/' };

test('定时公告使用主动群文本接口，不携带被动消息ID，并拒绝无效目标和超长文字', async () => {
  const calls = [];
  const client = createQqClient({
    appId, appSecret,
    fetchImpl: async (url, options) => {
      calls.push({ url, headers: options.headers, body: JSON.parse(options.body) });
      return mockResponse(url.endsWith('/app/getAppAccessToken')
        ? { access_token: 'announcement-token', expires_in: 7200 } : { id: 'announcement-id' });
    },
  });
  for (const value of [{ target: '', content: '公告' }, { target: 'group', content: '' },
    { target: 'group', content: '字'.repeat(601) }]) {
    await assert.rejects(client.sendGroupMessage(value), /无效/);
  }
  assert.equal(calls.length, 0);
  const result = await client.sendGroupMessage({ target: 'group/openid', content: '投票开始啦！' });
  assert.equal(result.id, 'announcement-id');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, 'https://api.bot.qq.com/v2/groups/group%2Fopenid/messages');
  assert.deepEqual(calls[1].body, { msg_type: 0, content: '投票开始啦！' });
  assert.equal(calls[1].headers.Authorization, 'QQBot announcement-token');
});

function mockResponse(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}
function event(overrides = {}) {
  return {
    op: 0, id: 'outer-event-id', t: 'GROUP_AT_MESSAGE_CREATE',
    d: { id: 'message-1', group_openid: 'group-openid', author: { member_openid: 'member-openid' }, content: '<@!123> /御守角色' },
    ...overrides,
  };
}
function signed(body, ts = timestamp, secret = appSecret) {
  return {
    'Content-Type': 'application/json', 'X-Bot-Appid': appId,
    'X-Signature-Timestamp': ts,
    'X-Signature-Ed25519': crypto.sign(null, Buffer.from(ts + body), signingKeys(secret).privateKey).toString('hex'),
  };
}
async function fixture(t, options = {}) {
  const calls = [];
  const logs = [];
  const { beforeRequest, ...routerOptions } = options;
  const router = createQqBotRouter({
    enabled: true, appId, appSecret, now: () => instant,
    handleCommand: async () => picture,
    fetchImpl: async (url, request) => {
      calls.push({ url, request, body: JSON.parse(request.body) });
      return url.endsWith('/app/getAppAccessToken')
        ? mockResponse({ access_token: 'private-access-token', expires_in: '7200' })
        : url.endsWith('/files') ? mockResponse({ file_info: 'opaque-file-info', ttl: 300 })
          : mockResponse({ id: 'reply-id' });
    },
    logger: { error: (...args) => logs.push(args) }, retryDelay: async () => {}, ...routerOptions,
  });
  const app = express();
  if (beforeRequest) app.use((req, res, next) => { beforeRequest(req, res); next(); });
  app.use('/api/qq', router);
  app.use(express.json());
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await router.whenIdle();
    const stopped = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await stopped;
  });
  const url = `http://127.0.0.1:${server.address().port}/api/qq/webhook`;
  return { router, calls, logs, post: (body, headers = signed(body)) => fetch(url, { method: 'POST', headers, body }) };
}

test('Ed25519 验证官方外部固定向量，正文按原始换行和缩进验签', () => {
  const secret = 'naOC0ocQE3shWLAfffVLB1rhYPG7';
  const body = JSON.stringify({ op: 0, d: {}, t: 'GATEWAY_EVENT_NAME' }, null, 2);
  const signature = Buffer.from('865ad13a61752ca65e26bde6676459cd36cf1be609375b37bd62af366e1dc25a8dc789ba7f14e017ada3d554c671a911bfdf075ba54835b23391d509579ed002', 'hex');
  const key = signingKeys(secret).publicKey;
  assert.equal(crypto.verify(null, Buffer.from('1725442341' + body), key, signature), true);
  assert.equal(crypto.verify(null, Buffer.from('1725442341' + body + '\n'), key, signature), false);
});

test('默认关闭；启用必须配置凭据和指令处理器', async (t) => {
  const f = await fixture(t, { enabled: false });
  assert.equal((await f.post(JSON.stringify(event()))).status, 404);
  assert.equal(f.calls.length, 0);
  assert.doesNotThrow(() => createQqBotRouter());
  assert.throws(() => createQqBotRouter({ enabled: true, appId }), /QQ_BOT_APP_SECRET/);
});

test('op13 地址校验与官方固定签名一致，拒绝将事件 JSON 作为挑战', async (t) => {
  const f = await fixture(t, { appSecret: 'DG5g3B4j9X2KOErG' });
  const token = 'Arq0D5A61EgUu4OxUvOp';
  const body = JSON.stringify({ op: 13, d: { plain_token: token, event_ts: '1725442341' } });
  const response = await f.post(body, { 'Content-Type': 'application/json', 'X-Bot-Appid': appId });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    plain_token: token,
    signature: '87befc99c42c651b3aac0278e71ada338433ae26fcb24307bdc5ad38c1adc2d01bcfcadc0842edac85e85205028a1132afe09280305f13aa6909ffc2d652c706',
  });
  const forged = JSON.stringify({ op: 13, d: { plain_token: JSON.stringify(event()), event_ts: timestamp } });
  assert.equal((await f.post(forged)).status, 400);
  assert.equal(f.calls.length, 0);
});

test('群 AT 的完整图片链路：rawBody 验签、去重、base64 直传后用内层消息 ID 回复', async (t) => {
  const received = [];
  const f = await fixture(t, { handleCommand: async (text) => { received.push(text); return picture; } });
  const body = JSON.stringify(event(), null, 2);
  for (const response of await Promise.all([f.post(body), f.post(body), f.post(body)])) {
    assert.deepEqual(await response.json(), { op: 12 });
  }
  await f.router.whenIdle();
  assert.deepEqual(received, ['/御守角色']);
  assert.equal(f.calls.length, 3);
  const [token, upload, reply] = f.calls;
  assert.equal(token.url, 'https://api.bot.qq.com/app/getAppAccessToken');
  assert.deepEqual(token.body, { appId, clientSecret: appSecret });
  assert.equal(upload.url, 'https://api.bot.qq.com/v2/groups/group-openid/files');
  assert.deepEqual(upload.body, {
    file_type: 1, srv_send_msg: false, file_name: 'characters.png', file_data: png.toString('base64'),
  });
  assert.equal(Object.hasOwn(upload.body, 'url'), false);
  for (const call of [upload, reply]) {
    assert.equal(call.request.headers.Authorization, 'QQBot private-access-token');
    assert.equal(call.request.redirect, 'error');
  }
  assert.deepEqual(reply.body, { msg_id: 'message-1', msg_seq: 1, msg_type: 7, media: { file_info: 'opaque-file-info' } });
  assert.equal(f.logs.length, 0);
  assert.equal((await f.post(body.replace('/御守角色', '/出摊计划'), signed(body))).status, 401);
});

test('私聊图片使用单聊上传端点和 user_openid；已有 AT 前缀清除不影响纯命令', async (t) => {
  const received = [];
  const f = await fixture(t, { handleCommand: async (text) => { received.push(text); return picture; } });
  const single = event({ t: 'C2C_MESSAGE_CREATE', d: { id: 'c2c-id', author: { user_openid: 'user/openid' }, content: ' /出摊计划 ' } });
  await f.post(JSON.stringify(single));
  await f.router.whenIdle();
  assert.deepEqual(received, ['/出摊计划']);
  assert.equal(f.calls[1].url, 'https://api.bot.qq.com/v2/users/user%2Fopenid/files');
  assert.equal(f.calls[2].url, 'https://api.bot.qq.com/v2/users/user%2Fopenid/messages');
  assert.equal(f.calls[2].body.msg_id, 'c2c-id');
});

test('群聊和私聊图文回复先上传，再按顺序发送说明和图片，使用不同序号', async (t) => {
  for (const [kind, caption] of [
    ['group', '下面是御守制作清单哦～'], ['c2c', '下面是我们的出摊计划！'],
  ]) {
    await t.test(kind, async (t) => {
      const f = await fixture(t, { handleCommand: async () => ({ ...picture, content: caption }) });
      const message = kind === 'group' ? event() : event({
        t: 'C2C_MESSAGE_CREATE', d: { id: 'c2c-id', author: { user_openid: 'user/openid' }, content: '/出摊计划' },
      });
      await f.post(JSON.stringify(message));
      await f.router.whenIdle();
      assert.equal(f.calls.length, 4);
      const route = `https://api.bot.qq.com/v2/${kind === 'group' ? 'groups/group-openid' : 'users/user%2Fopenid'}`;
      assert.equal(f.calls[1].url, route + '/files');
      assert.deepEqual(f.calls[2].body, {
        msg_id: message.d.id, msg_seq: 1, msg_type: 0, content: caption,
      });
      assert.deepEqual(f.calls[3].body, {
        msg_id: message.d.id, msg_seq: 2, msg_type: 7, media: { file_info: 'opaque-file-info' },
      });
      assert.equal(f.calls[2].url, route + '/messages');
      assert.equal(f.calls[3].url, route + '/messages');
      assert.equal(f.logs.length, 0);
    });
  }
});

test('淘宝店铺返回文本链接，不上传图片；普通聊天和未订阅事件保持安静', async (t) => {
  const f = await fixture(t, { handleCommand: async (text) => text === '/淘宝店铺' ? textReply : null });
  await f.post(JSON.stringify(event({ d: { ...event().d, content: '/淘宝店铺' } })));
  await f.router.whenIdle();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[1].body, { msg_id: 'message-1', msg_seq: 1, msg_type: 0, content: textReply.content });
  await f.post(JSON.stringify(event({ d: { ...event().d, id: 'normal', content: '大家好' } })));
  await f.post(JSON.stringify(event({ t: 'GROUP_MESSAGE_CREATE' })));
  await f.router.whenIdle();
  assert.equal(f.calls.length, 2);
});

test('错误签名、旧时间、错误 AppID、无效 JSON 或超大回调都不能执行指令', async (t) => {
  let count = 0;
  const f = await fixture(t, { handleCommand: async () => { count++; return picture; } });
  const body = JSON.stringify(event());
  assert.equal((await f.post(body, { 'Content-Type': 'application/json' })).status, 401);
  assert.equal((await f.post(body, signed(body, timestamp, 'wrong-key'))).status, 401);
  assert.equal((await f.post(body, signed(body, String(instant / 1000 - 301)))).status, 401);
  assert.equal((await f.post(body, { ...signed(body), 'X-Bot-Appid': 'wrong' })).status, 403);
  assert.equal((await f.post('{')).status, 400);
  assert.equal((await f.post('[]')).status, 400);
  assert.equal((await f.post('x'.repeat(65537))).status, 413);
  assert.equal((await f.post(body, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal(count, 0);
  assert.equal(f.calls.length, 0);
});

test('先 ACK 再等待异步图片生成；同一消息在生成中也只执行一次', async (t) => {
  let release;
  let commands = 0;
  const f = await fixture(t, { handleCommand: async () => {
    commands++;
    return new Promise((resolve) => { release = () => resolve(picture); });
  } });
  try {
    const body = JSON.stringify(event());
    assert.equal((await f.post(body)).status, 200);
    assert.equal(typeof release, 'function');
    assert.equal(f.calls.length, 0);
    assert.equal((await f.post(body)).status, 200);
    assert.equal(commands, 1);
  } finally { release?.(); }
  await f.router.whenIdle();
  assert.equal(f.calls.length, 3);
});

test('ACK 完成且事件循环有机会刷新 socket 后，才调用可能同步阻塞的处理器', async (t) => {
  const order = [];
  const f = await fixture(t, {
    beforeRequest: (req, res) => {
      res.once('finish', () => order.push('ack-finished'));
      // 在路由进入前排队，确认处理器不会在同轮的 Promise 微任务中抢先运行。
      setImmediate(() => order.push('socket-flush-turn'));
    },
    handleCommand: () => { order.push('command-start'); return textReply; },
  });
  const response = await f.post(JSON.stringify(event()));
  assert.equal(response.status, 200);
  await f.router.whenIdle();
  assert.deepEqual(order, ['ack-finished', 'socket-flush-turn', 'command-start']);
  assert.equal(f.calls.length, 2);
});

test('图片处理并发有上限，超载请求返回 503 而不提前去重丢弃', async (t) => {
  const releases = [];
  const f = await fixture(t, { handleCommand: async () => new Promise((resolve) => releases.push(() => resolve(null))) });
  try {
    for (let i = 0; i < 4; i++) {
      assert.equal((await f.post(JSON.stringify(event({ d: { ...event().d, id: 'busy-' + i } })))).status, 200);
    }
    const body = JSON.stringify(event({ d: { ...event().d, id: 'overload' } }));
    assert.equal((await f.post(body)).status, 503);
    releases.splice(0).forEach((release) => release());
    await f.router.whenIdle();
    assert.equal((await f.post(body)).status, 200);
  } finally { releases.splice(0).forEach((release) => release()); }
  await f.router.whenIdle();
});

test('图片上传及消息发送分别有界重试；发消息重试不再次上传并保持 msg_id/seq', async (t) => {
  let uploads = 0;
  let sends = 0;
  const uploadedBodies = [];
  const sentBodies = [];
  const f = await fixture(t, { fetchImpl: async (url, request) => {
    if (url.endsWith('/app/getAppAccessToken')) return mockResponse({ access_token: 'token', expires_in: 7200 });
    if (url.endsWith('/files')) {
      uploadedBodies.push(JSON.parse(request.body));
      return ++uploads === 1 ? mockResponse({ err_code: 850027 }) : mockResponse({ file_info: 'file-info' });
    }
    sentBodies.push(JSON.parse(request.body));
    return ++sends === 1 ? mockResponse({ err_code: 50001 }, 503) : mockResponse({ id: 'sent' });
  } });
  await f.post(JSON.stringify(event()));
  await f.router.whenIdle();
  assert.equal(uploads, 2);
  assert.equal(sends, 2);
  assert.deepEqual(uploadedBodies[0], uploadedBodies[1]);
  assert.deepEqual(sentBodies[0], sentBodies[1]);
  assert.deepEqual(sentBodies[0], { msg_id: 'message-1', msg_seq: 1, msg_type: 7, media: { file_info: 'file-info' } });
  assert.equal(f.logs.length, 0);
});

test('图文各阶段重试保留原文和序号，不重新上传或重发已成功的说明', async (t) => {
  let uploads = 0;
  const messages = [];
  const attempts = new Map();
  const caption = '下面是御守制作清单哦～';
  const f = await fixture(t, {
    handleCommand: async () => ({ ...picture, content: caption }),
    fetchImpl: async (url, request) => {
      if (url.endsWith('/app/getAppAccessToken')) return mockResponse({ access_token: 'token', expires_in: 7200 });
      if (url.endsWith('/files')) return ++uploads === 1 ? mockResponse({ err_code: 850027 }) : mockResponse({ file_info: 'file-info' });
      const body = JSON.parse(request.body);
      messages.push(body);
      attempts.set(body.msg_seq, (attempts.get(body.msg_seq) || 0) + 1);
      return attempts.get(body.msg_seq) === 1 ? mockResponse({ err_code: 50001 }, 503) : mockResponse({ id: 'sent' });
    },
  });
  await f.post(JSON.stringify(event()));
  await f.router.whenIdle();
  assert.equal(uploads, 2);
  assert.deepEqual(messages.map(({ msg_seq }) => msg_seq), [1, 1, 2, 2]);
  assert.deepEqual(messages[0], messages[1]);
  assert.deepEqual(messages[2], messages[3]);
  assert.equal(messages[0].content, caption);
  assert.equal(Object.hasOwn(messages[2], 'content'), false);
  assert.equal(messages[2].media.file_info, 'file-info');
  assert.equal(f.logs.length, 0);
});

test('上传失败或没有 file_info 时只发明确错误提示，不发送空图或泄露上游内容', async (t) => {
  for (const uploadResult of [{ err_code: 40093002, message: appSecret }, {}, { file_info: '' }]) {
    await t.test(JSON.stringify(uploadResult).slice(0, 35), async (t) => {
      const messages = [];
      let uploads = 0;
      const f = await fixture(t, { handleCommand: async () => ({ ...picture, content: '下面是御守制作清单哦～' }), fetchImpl: async (url, request) => {
        if (url.endsWith('/app/getAppAccessToken')) return mockResponse({ access_token: 'token', expires_in: 7200 });
        if (url.endsWith('/files')) { uploads++; return mockResponse(uploadResult); }
        messages.push(JSON.parse(request.body));
        return mockResponse({ id: 'error-reply' });
      } });
      await f.post(JSON.stringify(event()));
      await f.router.whenIdle();
      assert.equal(uploads, 1);
      assert.equal(messages.length, 1);
      assert.equal(messages[0].msg_type, 0);
      assert.match(messages[0].content, /暂时失败/);
      assert.equal(messages[0].msg_seq, 1);
      assert.equal(Object.hasOwn(messages[0], 'media'), false);
      assert.equal(f.logs.length, 1);
      assert.doesNotMatch(JSON.stringify(f.logs), /test-secret|file_data|private-access-token/);
    });
  }
});

test('空图、超限图片与非 PNG/JPEG 在编码和网络请求前拒绝', async () => {
  let requests = 0;
  const client = createQqClient({ appId, appSecret, fetchImpl: async () => { requests++; throw new Error('must not call'); } });
  for (const buffer of [Buffer.alloc(0), Buffer.alloc(MAX_IMAGE_BYTES + 1), Buffer.from('not an image'), new Uint8Array([1])]) {
    await assert.rejects(client.reply({ kind: 'group', target: 'g', messageId: 'm', result: { type: 'image', buffer } }));
  }
  assert.equal(requests, 0);
});

test('图片说明在网络请求前校验，按 UTF-8 字节计长且保留合法说明原文', async () => {
  const calls = [];
  const client = createQqClient({ appId, appSecret, fetchImpl: async (url, request) => {
    calls.push({ url, body: JSON.parse(request.body) });
    return url.endsWith('/app/getAppAccessToken') ? mockResponse({ access_token: 'token', expires_in: 7200 })
      : url.endsWith('/files') ? mockResponse({ file_info: 'file-info' }) : mockResponse({ id: 'sent' });
  } });
  const base = { kind: 'group', target: 'g', messageId: 'm' };
  for (const content of ['', ' \n ', null, 1, 'x'.repeat(1801), '黄'.repeat(601)]) {
    await assert.rejects(client.reply({ ...base, result: { ...picture, content } }), /图片说明/);
    assert.equal(calls.length, 0);
  }
  const caption = '黄'.repeat(600);
  await client.reply({ ...base, result: { ...picture, content: caption } });
  assert.equal(calls.length, 4);
  assert.equal(calls[2].body.content, caption);
  assert.equal(calls[2].body.msg_seq, 1);
  assert.equal(calls[3].body.msg_seq, 2);
});

test('异步生成失败会回复通用错误，日志不记录原始异常或凭据', async (t) => {
  const f = await fixture(t, { handleCommand: async () => { throw new Error(appSecret); } });
  await f.post(JSON.stringify(event()));
  await f.router.whenIdle();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].body.msg_type, 0);
  assert.match(f.calls[1].body.content, /暂时失败/);
  assert.doesNotMatch(JSON.stringify(f.logs), /test-secret/);
});

test('token 并发缓存、到期刷新；HTTP 200 业务错误不能当作成功', async () => {
  let clock = instant;
  let tokens = 0;
  const client = createQqClient({ appId, appSecret, now: () => clock, fetchImpl: async (url) => {
    if (url.endsWith('/app/getAppAccessToken')) return mockResponse({ access_token: 'token-' + ++tokens, expires_in: '120' });
    return mockResponse({ id: 'sent' });
  } });
  const reply = { kind: 'group', target: 'group', messageId: 'msg', result: textReply };
  await Promise.all(Array.from({ length: 4 }, () => client.reply(reply)));
  assert.equal(tokens, 1);
  clock += 121000;
  await client.reply(reply);
  assert.equal(tokens, 2);
  const invalid = createQqClient({ appId, appSecret, fetchImpl: async () => mockResponse({ code: 100016, message: appSecret }) });
  await assert.rejects(invalid.reply(reply), (error) => error.code === 100016 && !error.message.includes(appSecret));
});

test('非 JSON 的 401 保留状态以刷新 token，429 和正文读取失败仍可重试', async () => {
  for (const failure of [401, 429, 'body-network']) {
    let tokens = 0;
    let sends = 0;
    const client = createQqClient({ appId, appSecret, retryDelay: async () => {}, fetchImpl: async (url) => {
      if (url.endsWith('/app/getAppAccessToken')) return mockResponse({ access_token: 'token-' + ++tokens, expires_in: 7200 });
      if (++sends === 1) return { ok: failure === 'body-network', status: failure === 'body-network' ? 200 : failure,
        json: async () => { throw failure === 'body-network' ? new TypeError('stream failed') : new SyntaxError('not JSON'); } };
      return mockResponse({ id: 'sent' });
    } });
    await client.reply({ kind: 'c2c', target: 'user', messageId: 'msg', result: textReply });
    assert.equal(tokens, failure === 401 ? 2 : 1);
    assert.equal(sends, 2);
  }
});

test('图片发送失败时记录错误并尝试文字提示，同一序号防止未知结果的重复回复', async (t) => {
  const sent = [];
  const f = await fixture(t, { fetchImpl: async (url, request) => {
    if (url.endsWith('/app/getAppAccessToken')) return mockResponse({ access_token: 'token', expires_in: 7200 });
    if (url.endsWith('/files')) return mockResponse({ file_info: 'image-info' });
    const body = JSON.parse(request.body);
    sent.push(body);
    return body.msg_type === 7 ? mockResponse({ err_code: 850019 }, 400) : mockResponse({ id: 'error-message' });
  } });
  await f.post(JSON.stringify(event()));
  await f.router.whenIdle();
  assert.deepEqual(sent.map((body) => body.msg_type), [7, 0]);
  assert.deepEqual(sent.map((body) => [body.msg_id, body.msg_seq]), [['message-1', 1], ['message-1', 1]]);
  assert.equal(f.logs.length, 1);
});

test('图文发送中途失败时错误提示使用下一个序号，不与已发送内容冲突', async (t) => {
  const caption = '下面是我们的出摊计划！';
  for (const failedType of [0, 7]) {
    await t.test('failed msg_type=' + failedType, async (t) => {
      const messages = [];
      const f = await fixture(t, {
        handleCommand: async () => ({ ...picture, content: caption }),
        fetchImpl: async (url, request) => {
          if (url.endsWith('/app/getAppAccessToken')) return mockResponse({ access_token: 'token', expires_in: 7200 });
          if (url.endsWith('/files')) return mockResponse({ file_info: 'image-info' });
          const body = JSON.parse(request.body);
          messages.push(body);
          return body.msg_type === failedType && (failedType !== 0 || body.content === caption)
            ? mockResponse({ err_code: 850019 }, 400) : mockResponse({ id: 'sent' });
        },
      });
      await f.post(JSON.stringify(event()));
      await f.router.whenIdle();
      assert.deepEqual(messages.map(({ msg_seq }) => msg_seq), failedType === 0 ? [1, 2] : [1, 2, 3]);
      assert.ok(messages.every(({ msg_id }) => msg_id === 'message-1'));
      assert.equal(messages.at(-1).msg_type, 0);
      assert.match(messages.at(-1).content, /暂时失败/);
      assert.equal(f.logs.length, 1);
    });
  }
});

test('群聊和私聊传递房间、消息与用户身份，业务修改副本不会改变回复目标和消息 ID', async (t) => {
  const received = [];
  const f = await fixture(t, {
    handleCommand: async (text, context) => {
      received.push({ text, context: { ...context } });
      context.target = 'changed-target';
      context.messageId = 'changed-message';
      return textReply;
    },
  });
  const group = event();
  group.d.author = { member_openid: 'group-member', user_openid: 'wrong-user-field' };
  await f.post(JSON.stringify(group));
  const privateMessage = event({
    t: 'C2C_MESSAGE_CREATE',
    d: { id: 'private-message', content: '/猜马娘', author: { user_openid: 'private-user', member_openid: 'wrong-group-field' } },
  });
  await f.post(JSON.stringify(privateMessage));
  await f.router.whenIdle();
  assert.deepEqual(received, [
    { text: '/御守角色', context: { kind: 'group', target: 'group-openid', messageId: 'message-1', userId: 'group-member' } },
    { text: '/猜马娘', context: { kind: 'c2c', target: 'private-user', messageId: 'private-message', userId: 'private-user' } },
  ]);
  const replies = f.calls.filter((call) => call.url.endsWith('/messages'));
  assert.equal(replies[0].url, 'https://api.bot.qq.com/v2/groups/group-openid/messages');
  assert.equal(replies[0].body.msg_id, 'message-1');
  assert.equal(replies[1].url, 'https://api.bot.qq.com/v2/users/private-user/messages');
  assert.equal(replies[1].body.msg_id, 'private-message');
});

test('群聊不依赖发送者身份，缺失或无效 author 不影响原有查询回复', async (t) => {
  const received = [];
  const f = await fixture(t, {
    handleCommand: async (text, context) => { received.push({ ...context }); return textReply; },
  });
  const authors = [
    undefined, null, [], 'not-author', {}, { user_openid: 'wrong-field' },
    { member_openid: '' }, { member_openid: '   ' }, { member_openid: 1 },
    { member_openid: 'x'.repeat(257) }, { member_openid: 'invalid\nmember' },
  ];
  for (const [index, author] of authors.entries()) {
    const payload = event();
    payload.d.id = 'invalid-author-' + index;
    payload.d.author = author;
    await f.post(JSON.stringify(payload));
    await f.router.whenIdle();
    assert.deepEqual(received[index], {
      kind: 'group', target: 'group-openid', messageId: payload.d.id,
    });
  }
  const replies = f.calls.filter((call) => call.url.endsWith('/messages'));
  assert.equal(replies.length, authors.length);
  assert.ok(replies.every((reply) => reply.body.msg_type === 0 && reply.body.content === textReply.content));
  assert.deepEqual(f.logs, []);
});

test('私聊 author 必须为对象且含 user_openid，无效作者结构不执行指令', async (t) => {
  let commands = 0;
  const f = await fixture(t, { handleCommand: async () => { commands++; return textReply; } });
  for (const [index, author] of [undefined, null, [], 'not-author', {}, { member_openid: 'wrong-field' }].entries()) {
    const payload = event({
      t: 'C2C_MESSAGE_CREATE',
      d: { id: 'invalid-private-' + index, content: '/猜马娘', author },
    });
    await f.post(JSON.stringify(payload));
  }
  await f.router.whenIdle();
  assert.equal(commands, 0);
  assert.deepEqual(f.calls, []);
});
