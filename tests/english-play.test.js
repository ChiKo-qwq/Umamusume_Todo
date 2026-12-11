const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createEnglishGame } = require('../english-game');

const root = path.resolve(__dirname, '..');
const script = path.join(root, 'scripts', 'english-play.js');
const specialWeek = {
  id: 'special_week', english: 'Special Week', chineseSimplified: '特别周',
  chineseTraditional: '特別週', japanese: 'スペシャルウィーク',
};

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'uma-english-play-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'local.json');
  return {
    file,
    run(input, args = ['--data', file]) {
      const child = spawnSync(process.execPath, [script, ...args], {
        cwd: root, input, encoding: 'utf8', timeout: 10000,
      });
      if (child.error) throw child.error;
      return child;
    },
  };
}

test('本地试玩按 exit 停止，查看及重启保留开局随机提示，续题通关无加分或编号', (t) => {
  const f = fixture(t);
  const game = createEnglishGame({ file: f.file, getCharacters: () => [specialWeek], randomInt: () => 0 });
  const opened = game.handle('/猜马娘', { kind: 'group', target: 'local-demo', messageId: 'seed-round' });
  const openingMask = '英文名：S _ _ _ _ _ _   _ _ _ _';
  assert.ok(opened.content.includes(openingMask), opened.content);

  const first = f.run('/猜马娘\n/猜字母 E\nexit\n/结束猜马娘\n');
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stderr, '');
  assert.equal(first.stdout.match(/英文名：[^\r\n]+/u)?.[0], openingMask);
  const revealed = '英文名：S _ E _ _ _ _   _ E E _';
  assert.ok(first.stdout.includes(revealed), first.stdout);
  assert.doesNotMatch(first.stdout, /特别周/);

  const second = f.run('/猜马娘\n/猜答案 special week\nexit\n');
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stderr, '');
  assert.equal(second.stdout.match(/英文名：[^\r\n]+/u)?.[0], revealed);
  assert.match(second.stdout, /特别周/);
  assert.match(second.stdout, /Special Week/i);
  assert.doesNotMatch(second.stdout, /\+\s*\d+\s*分|玩家(?:编号|\s*\d+)/u);

  const savedBefore = fs.readFileSync(f.file, 'utf8');
  const third = f.run('/排行榜\nexit\n');
  assert.equal(third.status, 0, third.stderr);
  assert.equal(third.stderr, '');
  assert.match(third.stdout, /可用指令/);
  assert.doesNotMatch(third.stdout, /排行榜|积分|玩家编号|总榜|TOP\s*10/u);
  assert.equal(fs.readFileSync(f.file, 'utf8'), savedBefore);
});

test('本地试玩帮助可用，旧排行榜不识别且不建档；无效启动参数失败且不改动存档', (t) => {
  const f = fixture(t);
  const commands = f.run('/猜马娘帮助\n/排行榜\n/不存在\nexit\n');
  assert.equal(commands.status, 0, commands.stderr);
  assert.equal(commands.stderr, '');
  assert.match(commands.stdout, /猜字母/);
  assert.match(commands.stdout, /可用指令/);
  assert.doesNotMatch(commands.stdout, /排行榜|积分|玩家编号|总榜|TOP\s*10/u);
  assert.equal(fs.existsSync(f.file), false);

  const savedBefore = fs.existsSync(f.file) ? fs.readFileSync(f.file, 'utf8') : null;
  for (const args of [['--data'], ['--unknown', f.file], ['--data', ''], ['--data', f.file, 'extra']]) {
    const result = f.run('', args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /用法：npm run english:play/);
  }
  assert.equal(fs.existsSync(f.file) ? fs.readFileSync(f.file, 'utf8') : null, savedBefore);
});

test('本地试玩拒绝损坏存档并保留原文件', (t) => {
  const f = fixture(t);
  const broken = '{invalid-local-save';
  fs.writeFileSync(f.file, broken);
  const result = f.run('/猜马娘\nexit\n');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /无法启动试玩/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), broken);
});
