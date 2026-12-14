const express = require('express');
const crypto = require('node:crypto');
const { MAX_TEXT_BYTES } = require('./bot-constants');

const API_BASE = 'https://api.bot.qq.com';
const PRIVATE_KEY_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SEEN_TTL = 60 * 60 * 1000;
// 官方二进制直传上限为 5M；3 MiB 的图片连同 base64 和 JSON 仍低于该值。
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const FAILURE_TEXT = '指令处理暂时失败，请稍后重试或联系管理员。';

function signingKeys(secret) {
  const bytes = Buffer.from(secret, 'utf8');
  if (!bytes.length) throw new Error('QQ 机器人缺少 AppSecret');
  const seed = Buffer.alloc(32);
  for (let i = 0; i < seed.length; i++) seed[i] = bytes[i % bytes.length];
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([PRIVATE_KEY_PREFIX, seed]), format: 'der', type: 'pkcs8',
  });
  return { privateKey, publicKey: crypto.createPublicKey(privateKey) };
}

function apiError(message, { status, code, retryable = false } = {}) {
  const error = new Error(message);
  Object.assign(error, { status, code, retryable });
  return error;
}

function imageUpload(result) {
  const buffer = result.buffer;
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_IMAGE_BYTES) {
    throw apiError('QQ 图片必须是非空 Buffer，且不能超过 3 MiB');
  }
  const png = buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  const jpeg = buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (!png && !jpeg) throw apiError('QQ 图片必须使用 PNG 或 JPEG 格式');
  const extension = png ? '.png' : '.jpg';
  const stem = typeof result.filename === 'string'
    ? result.filename.replace(/\.[^.]*$/, '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) : '';
  return {
    file_type: 1, srv_send_msg: false,
    file_name: (stem || 'qq-command') + extension,
    file_data: buffer.toString('base64'),
  };
}

function validTextContent(content) {
  return typeof content === 'string' && content.trim() && Buffer.byteLength(content, 'utf8') <= MAX_TEXT_BYTES;
}

function mentionSenderContent(userId, content) {
  const entities = { '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' };
  const id = userId.replace(/[&"<>]/g, (ch) => entities[ch]);
  // 角色展示名可以由后台编辑，按字面文字发送，仅开头生成的标签可触发 @。
  const literal = content.replace(/[\\`*_~\[\]]/g, '\\$&').replace(/[&<>]/g, (ch) => entities[ch]);
  return `<qqbot-at-user id="${id}" />${literal}`;
}

function createQqClient({
  appId, appSecret, fetchImpl = globalThis.fetch, now = Date.now,
  retryDelay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  let cachedToken;
  let validUntil = 0;
  let tokenRequest;

  async function request(route, body, token, timeout = 5000) {
    let response;
    try {
      response = await fetchImpl(API_BASE + route, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...(token ? { Authorization: `QQBot ${token}` } : {}) },
        body: JSON.stringify(body),
      });
    } catch {
      throw apiError('QQ 接口网络请求失败或超时', { retryable: true });
    }
    let data;
    try { data = await response.json(); } catch (error) {
      throw apiError('QQ 接口响应不是有效 JSON', {
        status: response.status,
        retryable: response.status === 429 || response.status >= 500 ||
          ['AbortError', 'TimeoutError', 'TypeError'].includes(error?.name),
      });
    }
    const rawCode = data && (data.err_code ?? data.code);
    const code = rawCode === undefined ? undefined : Number(rawCode);
    if (!response.ok || (rawCode !== undefined && code !== 0)) {
      // 只保留数字错误码，不把上游响应、凭据或图片数据写入日志。
      throw apiError('QQ 接口调用失败', {
        status: response.status, code: Number.isFinite(code) ? code : undefined,
        retryable: response.status === 429 || response.status >= 500 ||
          (route.endsWith('/files') && [850027, 40093001].includes(code)),
      });
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw apiError('QQ 接口响应格式错误');
    return data;
  }

  async function getToken() {
    if (cachedToken && now() < validUntil) return cachedToken;
    if (!tokenRequest) {
      tokenRequest = (async () => {
        const data = await request('/app/getAppAccessToken', { appId, clientSecret: appSecret });
        const expires = Number(data.expires_in);
        if (typeof data.access_token !== 'string' || !data.access_token || !Number.isFinite(expires) || expires <= 0) {
          throw apiError('QQ 访问凭证响应格式错误');
        }
        cachedToken = data.access_token;
        validUntil = now() + Math.max(0, expires * 1000 - Math.min(60000, expires * 100));
        return cachedToken;
      })().finally(() => { tokenRequest = undefined; });
    }
    return tokenRequest;
  }

  async function authorizedRequest(route, body, timeout) {
    for (let attempt = 0; ; attempt++) {
      try {
        const token = await getToken();
        try {
          return await request(route, body, token, timeout);
        } catch (error) {
          if (error.status !== 401) throw error;
          if (cachedToken === token) { cachedToken = undefined; validUntil = 0; }
          return await request(route, body, await getToken(), timeout);
        }
      } catch (error) {
        if (!error.retryable || attempt >= 2) throw error;
        await retryDelay(500 * (attempt + 1));
      }
    }
  }

  return {
    async sendGroupMessage({ target, content }) {
      if (typeof target !== 'string' || !target.trim() || target.length > 256 || !validTextContent(content)) {
        throw apiError('QQ 主动群消息的目标或文字无效');
      }
      // 定时公告使用主动消息，不伪造或复用过期的用户消息 ID。
      return authorizedRequest(`/v2/groups/${encodeURIComponent(target)}/messages`, {
        msg_type: 0, content,
      }, 5000);
    },
    async reply({ kind, target, messageId, userId, result, sequence = 1 }) {
      if (!['group', 'c2c'].includes(kind) || typeof target !== 'string' || !target ||
          typeof messageId !== 'string' || !messageId || !Number.isSafeInteger(sequence) || sequence < 1) {
        throw apiError('QQ 回复目标无效');
      }
      const route = `/v2/${kind === 'group' ? 'groups' : 'users'}/${encodeURIComponent(target)}`;
      const body = { msg_id: messageId, msg_seq: sequence };
      let fallbackSequence;
      try {
        if (result?.type === 'image') {
          if (result.content !== undefined && !validTextContent(result.content)) {
            throw apiError('QQ 图片说明必须是非空文字，且不能超过 1800 字节');
          }
          const uploaded = await authorizedRequest(route + '/files', imageUpload(result), 30000);
          if (typeof uploaded.file_info !== 'string' || !uploaded.file_info.trim()) {
            throw apiError('QQ 图片上传未返回 file_info');
          }
          if (result.content !== undefined) {
            // 按当前官方消息类型分别发送文字和媒体；同一 msg_id 使用不同序号。
            fallbackSequence = sequence + 1;
            await authorizedRequest(route + '/messages', {
              msg_id: messageId, msg_seq: sequence, msg_type: 0, content: result.content,
            }, 5000);
            body.msg_seq = sequence + 1;
            fallbackSequence = sequence + 2;
          }
          body.msg_type = 7;
          body.media = { file_info: uploaded.file_info };
        } else if (result?.type === 'text' && validTextContent(result.content)) {
          if (result.mentionSender) {
            if (kind !== 'group' || typeof userId !== 'string' || !userId.trim()) throw apiError('缺少群消息发送者');
            body.msg_type = 2;
            body.markdown = { content: mentionSenderContent(userId, result.content) };
          } else {
            body.msg_type = 0;
            body.content = result.content;
          }
        } else {
          throw apiError('QQ 指令返回的消息格式无效');
        }
        // 每一条消息的重试保持原序号，不再次上传或重新发送已成功的说明文字。
        return await authorizedRequest(route + '/messages', body, 5000);
      } catch (error) {
        if (fallbackSequence !== undefined) error.fallbackSequence = fallbackSequence;
        throw error;
      }
    },
  };
}

function messageContext(payload) {
  const data = payload.d;
  if (!data || typeof data !== 'object' || typeof data.id !== 'string' || !data.id ||
      typeof data.content !== 'string' || data.content.length > 4096) return null;
  const kind = payload.t === 'GROUP_AT_MESSAGE_CREATE' ? 'group' : payload.t === 'C2C_MESSAGE_CREATE' ? 'c2c' : null;
  const author = data.author && typeof data.author === 'object' && !Array.isArray(data.author) ? data.author : undefined;
  const target = kind === 'group' ? data.group_openid : author?.user_openid;
  if (!kind || typeof target !== 'string' || !target || target.length > 256 || data.id.length > 256) return null;
  const text = kind === 'group' ? data.content.replace(/^(?:\s*<@!?[^>\s]{1,128}>\s*)+/, '').trim() : data.content.trim();
  const userId = kind === 'group' ? author?.member_openid : author?.user_openid;
  return {
    kind, target, messageId: data.id, text,
    ...(typeof userId === 'string' && userId.trim() === userId && userId && userId.length <= 256 &&
      !/[\s\u0000-\u001f\u007f]/u.test(userId) ? { userId } : {}),
  };
}

function createQqBotRouter({
  enabled = false, appId = '', appSecret = '', handleCommand,
  fetchImpl = globalThis.fetch, now = Date.now, logger = console,
  retryDelay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const router = express.Router();
  if (!enabled) {
    router.post('/webhook', (req, res) => res.status(404).json({ error: 'QQ 机器人尚未启用' }));
    router.whenIdle = async () => {};
    return router;
  }
  if (!appId || !appSecret || typeof handleCommand !== 'function') {
    throw new Error('QQ 机器人已启用，请配置 QQ_BOT_APP_ID、QQ_BOT_APP_SECRET 和指令处理器');
  }
  const keys = signingKeys(appSecret);
  const client = createQqClient({ appId, appSecret, fetchImpl, now, retryDelay });
  const seen = new Map();
  const pending = new Set();
  router.whenIdle = async () => { while (pending.size) await Promise.allSettled([...pending]); };

  router.post('/webhook', express.raw({ type: 'application/json', limit: '64kb', inflate: false }), (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!Buffer.isBuffer(req.body)) return res.status(415).json({ error: '需要 application/json 请求' });
    const callbackApp = req.get('X-Bot-Appid');
    if (callbackApp && callbackApp !== appId) return res.status(403).json({ error: '机器人 ID 不匹配' });
    let payload;
    try { payload = JSON.parse(req.body.toString('utf8')); } catch {
      return res.status(400).json({ error: '请求必须是有效的 JSON' });
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return res.status(400).json({ error: '事件格式错误' });
    }
    if (payload.op === 13) {
      const token = payload.d?.plain_token;
      const timestamp = payload.d?.event_ts;
      // 未签名的验证请求不能用来签署可充当事件正文的 JSON 对象。
      if (typeof token !== 'string' || !token || token.length > 1024 || token.includes('{') ||
          typeof timestamp !== 'string' || !/^\d{1,16}$/.test(timestamp)) {
        return res.status(400).json({ error: '地址校验参数无效' });
      }
      const signature = crypto.sign(null, Buffer.from(timestamp + token), keys.privateKey).toString('hex');
      return res.json({ plain_token: token, signature });
    }
    const signature = req.get('X-Signature-Ed25519');
    const timestamp = req.get('X-Signature-Timestamp');
    if (!signature || !/^[a-f\d]{128}$/i.test(signature) || !timestamp || !/^\d{10}$/.test(timestamp) ||
        Math.abs(now() / 1000 - Number(timestamp)) > 300 ||
        !crypto.verify(null, Buffer.concat([Buffer.from(timestamp), req.body]), keys.publicKey, Buffer.from(signature, 'hex'))) {
      return res.status(401).json({ error: '事件签名无效或已过期' });
    }
    if (payload.op !== 0) return res.json({ op: 12 });
    const context = messageContext(payload);
    if (!context) return res.json({ op: 12 });
    const key = JSON.stringify([context.kind, context.target, context.messageId]);
    const current = now();
    for (const [id, expires] of seen) if (expires <= current) seen.delete(id);
    if (seen.has(key)) return res.json({ op: 12 });
    // 长图生成及 base64 上传需要内存，同时最多处理四条指令。
    if (pending.size >= 4 || seen.size >= 10000) return res.status(503).json({ error: '机器人繁忙，请稍后重试' });
    seen.set(key, current + SEEN_TTL);
    res.json({ op: 12 });
    // 先让出当前事件循环，给 ACK 的 socket 写入机会；渲染器可能同步占用 CPU。
    const work = new Promise((resolve) => setImmediate(resolve)).then(async () => {
      let result;
      try {
        result = await handleCommand(context.text, {
          kind: context.kind, target: context.target, messageId: context.messageId,
          ...(context.userId ? { userId: context.userId } : {}),
        });
      } catch {
        logger.error('QQ 指令处理失败');
        result = { type: 'text', content: FAILURE_TEXT };
      }
      if (result == null) return;
      try {
        await client.reply({ ...context, result });
      } catch (error) {
        logger.error('QQ 指令回复失败', { status: error.status, code: error.code });
        // 已发送图文说明时，错误提示不能复用它的序号而被平台去重。
        if (result.type === 'text' && result.content === FAILURE_TEXT) return;
        try { await client.reply({ ...context, sequence: error.fallbackSequence ?? 1, result: { type: 'text', content: FAILURE_TEXT } }); } catch (fallbackError) {
          logger.error('QQ 错误提示发送失败', { status: fallbackError.status, code: fallbackError.code });
        }
      }
    }).catch(() => logger.error('QQ 指令任务处理失败')).finally(() => pending.delete(work));
    pending.add(work);
  });

  router.use((error, req, res, next) => {
    if (error.type === 'entity.too.large') return res.status(413).json({ error: '请求内容过大' });
    if (error.status === 415) return res.status(415).json({ error: '不支持压缩的回调请求' });
    logger.error('QQ 回调处理失败');
    res.status(500).json({ error: '回调处理失败' });
  });
  return router;
}

module.exports = { createQqBotRouter, createQqClient, signingKeys, MAX_IMAGE_BYTES };
