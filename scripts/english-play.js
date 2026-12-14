// 独立存档的本地试玩，不连接 QQ，也不启动清单服务器或同步任务。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { createEnglishGame } = require('../english-game');
const { createCharacterTranslationsStore } = require('../character-translations');

async function main(args = process.argv.slice(2)) {
  if (args.length && (args.length !== 2 || args[0] !== '--data' || !args[1].trim())) {
    throw new Error('用法：npm run english:play -- [--data 存档路径]');
  }
  const root = path.resolve(__dirname, '..');
  const file = args.length ? path.resolve(args[1]) : path.join(root, 'data', 'english-game-local.json');
  const game = createEnglishGame({
    file,
    getCharacters: () => {
      const translations = createCharacterTranslationsStore(path.join(root, 'data', 'character-translations.json'));
      return JSON.parse(fs.readFileSync(path.join(root, 'characters.json'), 'utf8')).map((character) => translations.apply(character));
    },
  });
  const input = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: '> ' });
  console.log('马娘英文名挑战 · 本地试玩\n输入 /猜马娘 开局，/猜字母 E 猜字母，/猜答案 Special Week 猜全名。\n/结束猜马娘 揭晓答案，/猜马娘帮助 查看规则；输入 exit 退出。');
  input.prompt();
  try {
    for await (const line of input) {
      const command = line.trim();
      if (command === 'exit') break;
      if (command) {
        try {
          const result = await game.handle(command, {
            kind: 'group', target: 'local-demo', messageId: crypto.randomUUID(),
          });
          console.log(result ? result.content : '可用指令：/猜马娘、/猜字母 E、/猜答案 英文名、/结束猜马娘、/猜马娘帮助');
        } catch (error) {
          console.error('试玩失败：' + error.message);
        }
      }
      input.prompt();
    }
  } finally {
    input.close();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error('无法启动试玩：' + error.message);
    process.exitCode = 1;
  });
}

module.exports = { main };
