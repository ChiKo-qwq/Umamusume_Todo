const crypto = require('node:crypto');

const BINDING_TTL = 10 * 60 * 1000;
const RETRY_INTERVAL = 5 * 60 * 1000;

function createVotingService({
  store, sendAnnouncement, enabled = true, now = Date.now, logger = console,
  setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) {
  let binding;
  let running = false;
  let timer;
  let inFlight;
  let retryAt = 0;
  // 即使成功后的落盘失败，同一进程也不会再次发出已送达的公告。
  const delivered = new Set();

  function createBinding() {
    if (store.getGroupOpenid()) {
      throw Object.assign(new Error('投票群已绑定，无需重复绑定'), { status: 409 });
    }
    binding = { token: crypto.randomBytes(16).toString('hex'), expires: Number(now()) + BINDING_TTL };
    return { command: '/绑定投票群 ' + binding.token, expiresAt: new Date(binding.expires).toISOString() };
  }

  function handleBinding(command, context) {
    if (typeof command !== 'string' || !/^\/绑定投票群(?:\s|$)/u.test(command)) return null;
    const reply = (content) => ({ type: 'text', content });
    if (context?.kind !== 'group' || typeof context.target !== 'string' || !context.target.trim()) {
      return reply('请在群 790740680 内 @机器人发送后台生成的绑定口令。');
    }
    if (store.getGroupOpenid()) return reply('御守投票群已绑定，请在网页后台查看。');
    const token = command.slice('/绑定投票群'.length).trim();
    if (!binding || Number(now()) >= binding.expires || !/^[a-f0-9]{32}$/.test(token) ||
        !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(binding.token))) {
      return reply('绑定口令无效或已过期，请在网页后台重新生成。');
    }
    store.configureGroup(context.target);
    binding = undefined;
    return reply('已绑定御守投票群（790740680）。每月1日0点开始投票，2日0点截止，均为北京时间。');
  }

  async function attempt() {
    if (!enabled) return;
    const pending = store.pendingAnnouncement();
    if (!pending) return;
    if (delivered.has(pending.month)) {
      store.markAnnouncementSent(pending.month);
      return;
    }
    if (Number(now()) < retryAt) return;
    try {
      await sendAnnouncement(pending);
    } catch (error) {
      retryAt = Number(now()) + RETRY_INTERVAL;
      store.markAnnouncementFailed(pending.month);
      logger.error('御守投票公告发送失败，投票期内将重试；请检查 QQ 主动消息权限', {
        status: error.status, code: error.code,
      });
      return;
    }
    delivered.add(pending.month);
    retryAt = 0;
    store.markAnnouncementSent(pending.month);
  }

  function tick() {
    if (!inFlight) {
      inFlight = Promise.resolve().then(attempt)
        .catch(() => logger.error('御守投票任务失败，请检查投票数据文件或服务器存储'))
        .finally(() => { inFlight = undefined; });
    }
    return inFlight;
  }

  function schedule() {
    if (!running) return;
    // 对齐整分钟，月初 00:00 即触发；不依赖服务器本地时区，也不使用超长定时器。
    const delay = 60000 - (Number(now()) % 60000);
    timer = setTimer(async () => {
      timer = undefined;
      await tick();
      schedule();
    }, delay);
    timer?.unref?.();
  }

  return {
    createBinding, handleBinding, tick,
    start() {
      if (running || !enabled) return;
      running = true;
      // 投票日内重启时补发未成功的公告，过了截止时间不补发。
      void tick();
      schedule();
    },
    stop() {
      running = false;
      if (timer !== undefined) clearTimer(timer);
      timer = undefined;
    },
  };
}

module.exports = { createVotingService };
