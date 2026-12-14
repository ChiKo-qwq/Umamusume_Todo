const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createVotingStore, ANNOUNCEMENT } = require('../voting');
const { createVotingService } = require('../voting-service');

const openAt = Date.parse('2026-12-01T00:00:00+08:00');
const groupOpenid = 'service-voting-group';
const roster = [{ id: 'special_week', chineseSimplified: '特别周' }];

function fixture(t, { file, instant = openAt, bound = true, enabled = true, send } = {}) {
  const directory = file ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'uma-voting-service-'));
  file ||= path.join(directory, 'voting.json');
  let current = instant;
  const now = () => current;
  const store = createVotingStore({ file, now, getCharacters: () => roster });
  if (bound) store.configureGroup(groupOpenid);
  const calls = [];
  const logs = [];
  const timers = new Map();
  const cleared = [];
  let nextTimer = 0;
  const service = createVotingService({
    store, enabled, now,
    sendAnnouncement: async (announcement) => {
      calls.push({ at: now(), ...announcement });
      if (send) await send(announcement);
    },
    logger: { error: (...args) => logs.push(args) },
    setTimer(callback, delay) {
      const handle = { id: ++nextTimer, unref() {} };
      timers.set(handle, { callback, delay, at: current + delay });
      return handle;
    },
    clearTimer(handle) { cleared.push(handle); timers.delete(handle); },
  });
  t.after(() => {
    service.stop();
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  });
  return {
    file, store, service, calls, logs, timers, cleared,
    setTime(value) { current = typeof value === 'string' ? Date.parse(value) : value; },
    async runNextTimer() {
      const [handle, timer] = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0] || [];
      assert.ok(handle, '应有待执行的定时器');
      timers.delete(handle);
      current = timer.at;
      await timer.callback();
    },
  };
}

test('调度器对齐北京时间月初零点，重复启动只保留一个计时器并且只发一条公告', async (t) => {
  const f = fixture(t, { instant: openAt - 500 });
  f.service.start();
  f.service.start();
  await f.service.tick();
  assert.deepEqual(f.calls, []);
  assert.equal(f.timers.size, 1);
  assert.equal([...f.timers.values()][0].delay, 500);
  await f.runNextTimer();
  assert.deepEqual(f.calls, [{ at: openAt, month: '2026-12', target: groupOpenid, content: ANNOUNCEMENT }]);
  assert.equal(f.store.snapshot().announcement.status, 'sent');
  assert.equal(f.timers.size, 1);
  assert.equal([...f.timers.values()][0].delay, 60000);
  await f.runNextTimer();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.logs, []);
});

test('投票日内启动补发未发送公告，截止之后不补发，未绑定或禁用时不发送', async (t) => {
  const catchup = fixture(t, { instant: Date.parse('2026-12-01T18:30:00+08:00') });
  catchup.service.start();
  await catchup.service.tick();
  assert.equal(catchup.calls.length, 1);
  assert.equal(catchup.calls[0].month, '2026-12');
  const closed = fixture(t, { instant: Date.parse('2026-12-02T00:00:00+08:00') });
  closed.service.start();
  await closed.service.tick();
  assert.deepEqual(closed.calls, []);
  const unbound = fixture(t, { bound: false });
  unbound.service.start();
  await unbound.service.tick();
  assert.deepEqual(unbound.calls, []);
  const disabled = fixture(t, { enabled: false });
  disabled.service.start();
  await disabled.service.tick();
  assert.deepEqual(disabled.calls, []);
  assert.equal(disabled.timers.size, 0);
});

test('并发检查共用一次发送，重启读取已发送记录不重发，下个月重新发送', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const f = fixture(t, { send: () => gate });
  const first = f.service.tick();
  const second = f.service.tick();
  assert.equal(first, second);
  await Promise.resolve();
  assert.equal(f.calls.length, 1);
  release();
  await Promise.all([first, second]);
  await f.service.tick();
  assert.equal(f.calls.length, 1);
  const restarted = fixture(t, { file: f.file });
  await restarted.service.tick();
  assert.deepEqual(restarted.calls, []);
  assert.equal(restarted.store.snapshot().announcement.status, 'sent');
  restarted.setTime('2027-01-01T00:00:00+08:00');
  await restarted.service.tick();
  assert.equal(restarted.calls.length, 1);
  assert.equal(restarted.calls[0].month, '2027-01');
  assert.equal(restarted.store.snapshot({ month: '2026-12' }).announcement.status, 'sent');
});

test('发送失败保留失败状态，五分钟后重试成功，投票截止后停止重试', async (t) => {
  let attempts = 0;
  const f = fixture(t, {
    send() {
      if (++attempts === 1) throw Object.assign(new Error('upstream rejected'), { status: 403, code: 40034105 });
    },
  });
  await f.service.tick();
  assert.equal(f.calls.length, 1);
  assert.equal(f.store.snapshot().announcement.status, 'failed');
  assert.equal(f.logs.length, 1);
  assert.deepEqual(f.logs[0][1], { status: 403, code: 40034105 });
  f.setTime(openAt + 5 * 60 * 1000 - 1);
  await f.service.tick();
  assert.equal(f.calls.length, 1);
  f.setTime(openAt + 5 * 60 * 1000);
  await f.service.tick();
  assert.equal(f.calls.length, 2);
  assert.equal(f.store.snapshot().announcement.status, 'sent');
  await f.service.tick();
  assert.equal(f.calls.length, 2);

  const late = fixture(t, {
    instant: Date.parse('2026-12-01T23:59:00+08:00'),
    send() { throw new Error('temporary failure'); },
  });
  await late.service.tick();
  late.setTime('2026-12-02T00:04:00+08:00');
  await late.service.tick();
  assert.equal(late.calls.length, 1);
  assert.equal(late.store.snapshot().announcement.status, 'failed');
});

test('停止任务清除定时器，正在发送的任务完成后也不会重新排队', async (t) => {
  let release;
  const f = fixture(t, { send: () => new Promise((resolve) => { release = resolve; }) });
  f.service.start();
  await Promise.resolve();
  assert.equal(f.timers.size, 1);
  f.service.stop();
  assert.equal(f.timers.size, 0);
  assert.equal(f.cleared.length, 1);
  release();
  await f.service.tick();
  assert.equal(f.timers.size, 0);
  assert.equal(f.calls.length, 1);
  f.service.stop();
  assert.equal(f.cleared.length, 1);
});

test('绑定口令十分钟后失效，新口令立即使旧口令失效，私聊不能消耗有效口令', (t) => {
  const f = fixture(t, { bound: false });
  const context = { kind: 'group', target: groupOpenid };
  const first = f.service.createBinding();
  assert.equal(Date.parse(first.expiresAt), openAt + 10 * 60 * 1000);
  f.setTime(Date.parse(first.expiresAt));
  assert.match(f.service.handleBinding(first.command, context).content, /无效|过期/);
  assert.equal(f.store.getGroupOpenid(), null);
  const older = f.service.createBinding();
  const latest = f.service.createBinding();
  assert.notEqual(older.command, latest.command);
  assert.match(f.service.handleBinding(older.command, context).content, /无效|过期/);
  assert.equal(f.store.getGroupOpenid(), null);
  f.service.handleBinding(latest.command, { kind: 'c2c', target: 'private-user' });
  assert.equal(f.store.getGroupOpenid(), null);
  assert.match(f.service.handleBinding(latest.command, context).content, /已绑定/);
  assert.equal(f.store.getGroupOpenid(), groupOpenid);
  assert.equal(f.service.handleBinding('普通聊天', context), null);
});
