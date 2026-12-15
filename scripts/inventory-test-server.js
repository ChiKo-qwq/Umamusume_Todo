// 在临时目录运行真实 Express 后端，测试写入不会触碰项目的清单状态。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

function startTestServer({ port = 3000, password = 'inventory-local-test', qqBot, prepare } = {}) {
  const root = path.resolve(__dirname, '..');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'umamusume-inventory-'));
  for (const file of ['server.js', 'scraper.js', 'characters.json', 'characters-seed.json', 'character-translations.js', 'inventory.js', 'taobao.js', 'bot-constants.js', 'bot-config.js', 'bot-settings.js', 'bot-commands.js', 'english-game.js', 'voting.js', 'voting-service.js', 'bot-images.js', 'bot-image-worker.js', 'qq-bot.js']) {
    fs.copyFileSync(path.join(root, file), path.join(directory, file));
  }
  fs.cpSync(path.join(root, 'public'), path.join(directory, 'public'), { recursive: true });
  fs.cpSync(path.join(root, 'config'), path.join(directory, 'config'), { recursive: true });
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(directory, 'node_modules'), 'dir');
  if (prepare) prepare(directory);
  const child = spawn(process.execPath, [path.join(directory, 'server.js')], {
    cwd: directory,
    env: {
      ...process.env, PORT: String(port), PASSWORD: password, TAOBAO_SYNC_ENABLED: 'false',
      QQ_BOT_ENABLED: qqBot ? 'true' : 'false',
      QQ_BOT_APP_ID: qqBot?.appId || '', QQ_BOT_APP_SECRET: qqBot?.appSecret || '',
      QQ_BOT_CONFIG: path.join(directory, 'config', 'qq-bot.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error('测试后端启动超时'));
    }, 10000);
    child.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('running at')) {
        clearTimeout(timeout);
        resolve();
      }
    });
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`测试后端已退出：${code}`));
    });
  });
  let stopped;
  function stop() {
    if (!stopped) {
      stopped = new Promise((resolve) => {
        const cleanup = () => {
          fs.rmSync(directory, { recursive: true, force: true });
          resolve();
        };
        if (child.exitCode !== null || child.signalCode !== null) cleanup();
        else {
          child.once('exit', cleanup);
          child.kill();
        }
      });
    }
    return stopped;
  }
  return { child, ready, stop, directory, url: `http://127.0.0.1:${port}`, password };
}

module.exports = { startTestServer };
