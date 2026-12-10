// 本地命令行试玩，使用独立存档，不连接 QQ 或修改正式游戏积分。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { createGuessGame } = require('../guess-game');

function main() {
  const root = path.resolve(__dirname, '..');
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--data')) {
    throw new Error('用法：npm run guess:play -- [--data 存档路径]');
  }
  const file = args.length ? path.resolve(args[1]) : path.join(root, 'data', 'guess-game-local.json');
  const game = createGuessGame({
    file,
    getCharacters: () => JSON.parse(fs.readFileSync(path.join(root, 'characters.json'), 'utf8')),
  });
  const input = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: '> ' });
  console.log('猜马娘本地试玩（不限时）\n输入 /猜马娘、/提示、/猜 名称、/结束猜马娘、/猜马娘排行；输入 exit 退出。');
  input.on('line', (line) => {
    const command = line.trim();
    if (command === 'exit') { input.close(); return; }
    if (command) {
      try {
        const reply = game.handle(command, {
          kind: 'group', target: 'local-demo', actorId: 'local-player', messageId: crypto.randomUUID(),
        });
        console.log(reply ? reply.content : '可用指令：/猜马娘、/提示、/猜 名称、/结束猜马娘、/猜马娘排行');
      } catch (error) {
        console.error('试玩失败：' + error.message);
      }
    }
    input.prompt();
  });
  input.prompt();
}

if (require.main === module) {
  try { main(); } catch (error) {
    console.error('无法启动试玩：' + error.message);
    process.exitCode = 1;
  }
}
