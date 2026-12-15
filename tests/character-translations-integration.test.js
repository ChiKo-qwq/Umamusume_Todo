const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { startTestServer } = require('../scripts/inventory-test-server');
const { createLocalHandler } = require('../scripts/qq-preview');
const { buildCharacterSvg } = require('../bot-images');
const { createCharacterTranslationsStore } = require('../character-translations');

async function backend(t, options = {}) {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const server = startTestServer({ port, ...options });
  t.after(() => server.stop());
  await server.ready;
  async function request(method = 'GET', id, body, password = server.password) {
    const response = await fetch(server.url + '/api/admin/translations' + (id === undefined ? '' : '/' + encodeURIComponent(id)), {
      method,
      headers: {
        Connection: 'close', ...(password === null ? {} : { 'X-Password': password }),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { response, status: response.status, data: await response.json() };
  }
  async function publicData(endpoint) {
    return (await fetch(server.url + endpoint, { headers: { Connection: 'close' } })).json();
  }
  return {
    ...server, request, publicData,
    translationsFile: path.join(server.directory, 'data', 'character-translations.json'),
    charactersFile: path.join(server.directory, 'characters.json'),
  };
}

async function refreshAndWait(server) {
  let stdout = '';
  let stderr = '';
  let complete;
  let timeout;
  const finished = new Promise((resolve, reject) => {
    complete = resolve;
    timeout = setTimeout(() => reject(new Error('离线刷新未完成')), 5000);
  });
  const check = () => {
    if (stdout.includes('刷新完成') || stderr.includes('刷新失败')) complete();
  };
  const onStdout = (chunk) => { stdout += chunk.toString(); check(); };
  const onStderr = (chunk) => { stderr += chunk.toString(); check(); };
  server.child.stdout.on('data', onStdout);
  server.child.stderr.on('data', onStderr);
  try {
    const response = await fetch(server.url + '/api/refresh', {
      method: 'POST', headers: { Connection: 'close', 'X-Password': server.password },
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).status, 'started');
    await finished;
  } finally {
    clearTimeout(timeout);
    server.child.stdout.off('data', onStdout);
    server.child.stderr.off('data', onStderr);
  }
}

const recoveryRoster = [
  { id: 'recovery_horse', english: 'Recovery Horse', japanese: 'リカバリーホース', chineseTraditional: '恢復馬', chineseSimplified: '恢复马' },
  { id: 'second_horse', english: 'Second Horse', japanese: 'セカンドホース', chineseTraditional: '第二馬', chineseSimplified: '第二马' },
];

test('启动时角色表为空、缺失或损坏会使用内置种子，保留制作进度和人工译名', async (t) => {
  for (const [name, source] of [['空数组', '[]'], ['缺失', undefined], ['损坏JSON', '{ broken roster'], ['错误结构', '{}']]) {
    await t.test(name, async (subtest) => {
      let progress;
      let translations;
      let seed;
      const server = await backend(subtest, {
        prepare(directory) {
          seed = JSON.stringify(recoveryRoster, null, 2);
          fs.writeFileSync(path.join(directory, 'characters-seed.json'), seed);
          const file = path.join(directory, 'characters.json');
          if (source === undefined) fs.unlinkSync(file);
          else fs.writeFileSync(file, source);
          const translationsFile = path.join(directory, 'data', 'character-translations.json');
          createCharacterTranslationsStore(translationsFile).update(recoveryRoster[0].id, { revision: 0, chineseSimplified: '启动保留人工译名' });
          translations = fs.readFileSync(translationsFile, 'utf8');
          progress = JSON.stringify({ version: 7, status: { recovery_horse: 'doing', second_horse: 'done' } });
          fs.writeFileSync(path.join(directory, 'data', 'state.json'), progress);
        },
      });
      const current = await server.publicData('/api/items');
      assert.equal(current.version, 7);
      assert.equal(current.total, recoveryRoster.length);
      assert.deepEqual(current.items.map(({ id, status }) => ({ id, status })), [
        { id: 'recovery_horse', status: 'doing' }, { id: 'second_horse', status: 'done' },
      ]);
      assert.equal(current.items[0].chineseSimplified, '启动保留人工译名');
      assert.equal(current.items[0].chineseSimplifiedAutomatic, '恢复马');
      assert.equal(current.items[0].chineseSimplifiedSource, 'manual');
      const admin = await server.request();
      assert.equal(admin.status, 200);
      assert.deepEqual(admin.data.items, current.items);
      const inventory = await server.publicData('/api/inventory');
      assert.deepEqual(inventory.items.map(({ id, chineseSimplified, status }) => ({ id, chineseSimplified, status })),
        current.items.map(({ id, chineseSimplified, status }) => ({ id, chineseSimplified, status })));
      assert.equal(fs.readFileSync(path.join(server.directory, 'characters-seed.json'), 'utf8'), seed);
      assert.equal(fs.readFileSync(path.join(server.directory, 'data', 'state.json'), 'utf8'), progress);
      assert.equal(fs.readFileSync(server.translationsFile, 'utf8'), translations);
    });
  }
});

test('合法的较小运行角色表优先于内置种子，启动不会用种子覆盖它', async (t) => {
  const runtime = [{ ...recoveryRoster[1], chineseSimplified: '运行表中的新译名' }];
  const source = JSON.stringify(runtime);
  const server = await backend(t, {
    prepare(directory) {
      fs.writeFileSync(path.join(directory, 'characters-seed.json'), JSON.stringify(recoveryRoster));
      fs.writeFileSync(path.join(directory, 'characters.json'), source);
    },
  });
  const current = await server.publicData('/api/items');
  assert.equal(current.total, 1);
  assert.deepEqual(current.items.map(({ id, chineseSimplified }) => ({ id, chineseSimplified })), [
    { id: 'second_horse', chineseSimplified: '运行表中的新译名' },
  ]);
  assert.equal(fs.readFileSync(server.charactersFile, 'utf8'), source);
});

test('空抓取结果不会清空清单、CSV或制作进度，之后合法的较小角色表仍可刷新', async (t) => {
  const rosterBytes = JSON.stringify(recoveryRoster, null, 2);
  const csvBytes = 'English,Chinese\nRecovery Horse,恢复马\nSecond Horse,第二马\n';
  const progressBytes = JSON.stringify({ version: 9, status: { recovery_horse: 'doing', second_horse: 'done' } });
  const server = await backend(t, {
    prepare(directory) {
      fs.writeFileSync(path.join(directory, 'characters.json'), rosterBytes);
      fs.writeFileSync(path.join(directory, 'umamusume_characters.csv'), csvBytes);
      fs.writeFileSync(path.join(directory, 'next-characters.json'), '[]');
      const file = path.join(directory, 'data', 'character-translations.json');
      createCharacterTranslationsStore(file).update('second_horse', { revision: 0, chineseSimplified: '刷新保留人工译名' });
      fs.writeFileSync(path.join(directory, 'data', 'state.json'), progressBytes);
      fs.writeFileSync(path.join(directory, 'scraper.js'), `
const fs = require('node:fs');
const path = require('node:path');
module.exports = {
  async scrapeCharacters() { return JSON.parse(fs.readFileSync(path.join(__dirname, 'next-characters.json'), 'utf8')); },
  charactersToCsv(characters) { return characters.map((item) => item.english + ',' + item.chineseSimplified).join('\\n'); },
};
`);
    },
  });
  const initial = await server.publicData('/api/items');
  const translations = fs.readFileSync(server.translationsFile, 'utf8');
  await refreshAndWait(server);
  assert.deepEqual(await server.publicData('/api/items'), initial);
  assert.equal(fs.readFileSync(server.charactersFile, 'utf8'), rosterBytes);
  assert.equal(fs.readFileSync(path.join(server.directory, 'umamusume_characters.csv'), 'utf8'), csvBytes);
  assert.equal(fs.readFileSync(path.join(server.directory, 'data', 'state.json'), 'utf8'), progressBytes);
  assert.equal(fs.readFileSync(server.translationsFile, 'utf8'), translations);

  const smaller = [{ ...recoveryRoster[1], chineseSimplified: '刷新后的自动译名' }];
  fs.writeFileSync(path.join(server.directory, 'next-characters.json'), JSON.stringify(smaller));
  await refreshAndWait(server);
  const refreshed = await server.publicData('/api/items');
  assert.equal(refreshed.total, 1);
  assert.equal(refreshed.items[0].id, 'second_horse');
  assert.equal(refreshed.items[0].status, 'done');
  assert.equal(refreshed.items[0].chineseSimplified, '刷新保留人工译名');
  assert.equal(refreshed.items[0].chineseSimplifiedAutomatic, '刷新后的自动译名');
  assert.deepEqual(JSON.parse(fs.readFileSync(server.charactersFile, 'utf8')), smaller);
  assert.equal(fs.readFileSync(path.join(server.directory, 'umamusume_characters.csv'), 'utf8'), 'Second Horse,刷新后的自动译名');
  assert.equal(fs.readFileSync(server.translationsFile, 'utf8'), translations);
});

test('译名管理需要密码，首次读取能区分自动简中与繁中回退且不创建覆盖文件', async (t) => {
  const server = await backend(t);
  for (const password of [null, 'wrong-password']) {
    const denied = await server.request('GET', undefined, undefined, password);
    assert.equal(denied.status, 401);
    assert.equal(Object.hasOwn(denied.data, 'items'), false);
    assert.equal((await server.request('POST', 'blast_onepiece', { revision: 0, chineseSimplified: '疾风装束' }, password)).status, 401);
  }
  const initial = await server.request();
  assert.equal(initial.status, 200);
  assert.equal(initial.response.headers.get('cache-control'), 'no-store');
  assert.equal(initial.data.revision, 0);
  assert.equal(initial.data.updatedAt, null);
  assert.ok(initial.data.items.length > 100);
  const automatic = initial.data.items.find((item) => item.chineseSimplifiedSource === 'automatic');
  const fallback = initial.data.items.find((item) => item.chineseSimplifiedSource === 'traditional');
  assert.ok(automatic);
  assert.equal(automatic.chineseSimplified, automatic.chineseSimplifiedAutomatic);
  assert.equal(automatic.chineseSimplifiedOverride, '');
  assert.ok(fallback);
  assert.match(fallback.chineseSimplified, /[（(]繁[）)]$/);
  assert.equal(fallback.chineseSimplifiedOverride, '');
  assert.equal(fs.existsSync(server.translationsFile), false);
  assert.equal(JSON.stringify(initial.data).includes(server.password), false);
  assert.equal(JSON.stringify(initial.data).includes(server.directory), false);
});

test('补全缺失简中后网页、库存和机器人使用人工译名，独立保存且可恢复自动数据', async (t) => {
  const server = await backend(t);
  const before = fs.readFileSync(server.charactersFile, 'utf8');
  const initial = (await server.request()).data;
  const fallback = initial.items.find((item) => item.chineseSimplifiedSource === 'traditional');
  const handler = createLocalHandler(server.directory);
  const roleResponse = await fetch(server.url + '/api/items/' + encodeURIComponent(fallback.id), {
    method: 'POST',
    headers: { Connection: 'close', 'Content-Type': 'application/json', 'X-Password': server.password },
    body: JSON.stringify({ status: 'doing' }),
  });
  assert.equal(roleResponse.status, 200);

  const saved = await server.request('POST', fallback.id, {
    revision: initial.revision, chineseSimplified: '  人工测试译名  ',
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.response.headers.get('cache-control'), 'no-store');
  assert.equal(saved.data.revision, 1);
  assert.ok(Number.isFinite(Date.parse(saved.data.updatedAt)));
  assert.equal(saved.data.item.id, fallback.id);
  assert.equal(saved.data.item.chineseSimplified, '人工测试译名');
  assert.equal(saved.data.item.chineseSimplifiedSource, 'manual');
  assert.equal(saved.data.item.chineseSimplifiedOverride, '人工测试译名');
  assert.equal(saved.data.item.chineseSimplifiedAutomatic, fallback.chineseSimplifiedAutomatic);
  assert.equal(saved.data.item.chineseTraditional, fallback.chineseTraditional);
  assert.equal(saved.data.item.status, 'doing');
  assert.equal(fs.readFileSync(server.charactersFile, 'utf8'), before, '人工译名不能写进每日抓取文件');
  const persisted = JSON.parse(fs.readFileSync(server.translationsFile, 'utf8'));
  assert.equal(persisted.revision, saved.data.revision);
  assert.equal(persisted.translations[fallback.id], '人工测试译名');

  const current = await server.publicData('/api/items');
  const publicItem = current.items.find((item) => item.id === fallback.id);
  assert.equal(publicItem.chineseSimplified, '人工测试译名');
  assert.equal(publicItem.status, 'doing');
  const stockItem = (await server.publicData('/api/inventory')).items.find((item) => item.id === fallback.id);
  assert.equal(stockItem.chineseSimplified, '人工测试译名');
  assert.equal(stockItem.quantity, null);
  assert.equal(stockItem.status, 'doing');
  const svg = buildCharacterSvg(current.items, { now: new Date('2026-12-14T04:00:00Z') });
  assert.match(svg, /人工测试译名/);

  // 已存在的本地机器人处理器也必须每次读取当前的人工译名覆盖文件。
  const image = await handler('/御守角色');
  assert.equal(image.type, 'image');
  assert.equal(image.filename, 'omamori-characters.png');
  assert.ok(image.buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')));
  assert.equal(image.buffer.readUInt32BE(16), 1080);

  // 模拟重启后重新读盘，以及下一次抓取返回不同自动译名。
  const reloaded = createCharacterTranslationsStore(server.translationsFile);
  const rawItem = JSON.parse(before).find((item) => item.id === fallback.id);
  const refreshed = { ...rawItem, chineseSimplified: '抓取到的新自动译名', chineseTraditional: '新的繁體譯名' };
  const applied = reloaded.apply(refreshed);
  assert.equal(applied.chineseSimplified, '人工测试译名');
  assert.equal(applied.chineseSimplifiedAutomatic, refreshed.chineseSimplified);
  assert.equal(applied.chineseTraditional, refreshed.chineseTraditional);
  assert.equal(reloaded.snapshot().revision, saved.data.revision);

  const restored = await server.request('POST', fallback.id, { revision: saved.data.revision, chineseSimplified: '' });
  assert.equal(restored.status, 200);
  assert.equal(restored.data.revision, 2);
  assert.equal(restored.data.item.chineseSimplified, fallback.chineseSimplified);
  assert.equal(restored.data.item.chineseSimplifiedSource, 'traditional');
  assert.equal(restored.data.item.chineseSimplifiedOverride, '');
  assert.equal(restored.data.item.status, 'doing');
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(server.translationsFile, 'utf8')).translations, fallback.id), false);
  assert.equal((await server.publicData('/api/items')).items.find((item) => item.id === fallback.id).chineseSimplified, fallback.chineseSimplified);
});

test('已有自动简中也可修正，同时保存同一版本会返回包含当前译名的冲突', async (t) => {
  const server = await backend(t);
  const initial = (await server.request()).data;
  const automatic = initial.items.find((item) => item.chineseSimplifiedSource === 'automatic');
  const results = await Promise.all([
    server.request('POST', automatic.id, { revision: initial.revision, chineseSimplified: '管理员甲译名' }),
    server.request('POST', automatic.id, { revision: initial.revision, chineseSimplified: '管理员乙译名' }),
  ]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
  const winner = results.find(({ status }) => status === 200).data;
  const conflict = results.find(({ status }) => status === 409).data;
  assert.equal(winner.item.chineseSimplifiedSource, 'manual');
  assert.equal(winner.item.chineseSimplifiedAutomatic, automatic.chineseSimplified);
  assert.equal(conflict.current.revision, winner.revision);
  assert.deepEqual(conflict.current.item, winner.item);
  const latest = (await server.request()).data;
  assert.equal(latest.revision, winner.revision);
  assert.equal(latest.items.find((item) => item.id === automatic.id).chineseSimplified, winner.item.chineseSimplified);
  const restored = await server.request('POST', automatic.id, { revision: latest.revision, chineseSimplified: '' });
  assert.equal(restored.status, 200);
  assert.equal(restored.data.item.chineseSimplified, automatic.chineseSimplified);
  assert.equal(restored.data.item.chineseSimplifiedSource, 'automatic');
});

test('未知角色、无效译名和无效版本不能改变已保存的译名', async (t) => {
  const server = await backend(t);
  const initial = (await server.request()).data;
  const id = initial.items[0].id;
  const saved = (await server.request('POST', id, { revision: initial.revision, chineseSimplified: '保留的译名' })).data;
  const bytes = fs.readFileSync(server.translationsFile, 'utf8');
  const valid = { revision: saved.revision, chineseSimplified: '待保存译名' };
  const cases = [
    null, [], {}, { chineseSimplified: '缺少版本' }, { revision: saved.revision },
    { ...valid, revision: -1 }, { ...valid, revision: '1' }, { ...valid, revision: 1.5 },
    { ...valid, chineseSimplified: null }, { ...valid, chineseSimplified: 123 },
    { ...valid, chineseSimplified: '字'.repeat(101) },
    { ...valid, chineseSimplified: '带\n换行' }, { ...valid, chineseSimplified: '带\u0000控制符' },
  ];
  for (const body of cases) {
    const result = await server.request('POST', id, body);
    assert.equal(result.status, 400, JSON.stringify(body));
    assert.equal(fs.readFileSync(server.translationsFile, 'utf8'), bytes);
  }
  for (const unknown of ['unknown-character', '__proto__']) {
    assert.equal((await server.request('POST', unknown, valid)).status, 404);
  }
  assert.equal((await server.request()).data.items.find((item) => item.id === id).chineseSimplified, saved.item.chineseSimplified);
  assert.equal(fs.readFileSync(server.translationsFile, 'utf8'), bytes);
});

test('译名写入失败保留已保存的内存数据与备份，返回错误不泄露服务器路径', async (t) => {
  const server = await backend(t);
  const initial = (await server.request()).data;
  const id = initial.items[0].id;
  const saved = (await server.request('POST', id, { revision: initial.revision, chineseSimplified: '已保存的译名' })).data;
  const bytes = fs.readFileSync(server.translationsFile, 'utf8');
  const preserved = server.translationsFile + '.saved';
  fs.renameSync(server.translationsFile, preserved);
  fs.mkdirSync(server.translationsFile);
  const result = await server.request('POST', id, { revision: saved.revision, chineseSimplified: '不能保存的译名' });
  assert.ok([500, 503].includes(result.status));
  assert.equal(JSON.stringify(result.data).includes(server.directory), false);
  const current = (await server.request()).data;
  assert.equal(current.revision, saved.revision);
  assert.equal(current.items.find((item) => item.id === id).chineseSimplified, saved.item.chineseSimplified);
  assert.equal((await server.publicData('/api/items')).items.find((item) => item.id === id).chineseSimplified, saved.item.chineseSimplified);
  assert.equal(fs.readFileSync(preserved, 'utf8'), bytes);
});

test('服务启动载入既有人工译名，离线模拟每日抓取后覆盖保留、恢复后跟随最新自动译名', async (t) => {
  const original = {
    id: 'test_horse', english: 'Test Horse', japanese: 'テストホース',
    chineseTraditional: '測試馬', chineseSimplified: '測試馬（繁）',
  };
  const refreshed = { ...original, chineseTraditional: '新的繁體譯名', chineseSimplified: '抓取的新简体译名' };
  const newcomer = {
    id: 'new_horse', english: 'New Horse', japanese: 'ニューホース',
    chineseTraditional: '新馬', chineseSimplified: '新馬（繁）',
  };
  const server = await backend(t, {
    prepare(directory) {
      fs.writeFileSync(path.join(directory, 'characters.json'), JSON.stringify([original]));
      fs.writeFileSync(path.join(directory, 'next-characters.json'), JSON.stringify([refreshed, newcomer]));
      const file = path.join(directory, 'data', 'character-translations.json');
      createCharacterTranslationsStore(file).update(original.id, { revision: 0, chineseSimplified: '启动前保存的译名' });
      // 抓取过程仅从临时夹具读取，不调用真实 wiki 或其他外网。
      fs.writeFileSync(path.join(directory, 'scraper.js'), `
const fs = require('node:fs');
const path = require('node:path');
module.exports = {
  async scrapeCharacters() { return JSON.parse(fs.readFileSync(path.join(__dirname, 'next-characters.json'), 'utf8')); },
  charactersToCsv(characters) { return characters.map((item) => item.english + ',' + item.chineseSimplified).join('\\n'); },
};
`);
    },
  });
  const initial = (await server.request()).data;
  assert.equal(initial.revision, 1);
  assert.equal(initial.items.length, 1);
  assert.equal(initial.items[0].chineseSimplified, '启动前保存的译名');
  assert.equal(initial.items[0].chineseSimplifiedSource, 'manual');
  const bytes = fs.readFileSync(server.translationsFile, 'utf8');
  const response = await fetch(server.url + '/api/refresh', {
    method: 'POST', headers: { Connection: 'close', 'X-Password': server.password },
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).status, 'started');
  let current;
  const deadline = Date.now() + 5000;
  do {
    current = (await server.request()).data;
    if (current.items.length === 2) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  } while (Date.now() < deadline);
  assert.equal(current.items.length, 2, '手动刷新应读取离线抓取的新角色表');
  const updated = current.items.find((item) => item.id === original.id);
  assert.equal(updated.chineseSimplified, '启动前保存的译名');
  assert.equal(updated.chineseSimplifiedAutomatic, refreshed.chineseSimplified);
  assert.equal(updated.chineseTraditional, refreshed.chineseTraditional);
  assert.equal(current.items.find((item) => item.id === newcomer.id).chineseSimplifiedSource, 'traditional');
  assert.equal(current.revision, initial.revision);
  assert.equal(fs.readFileSync(server.translationsFile, 'utf8'), bytes);
  assert.deepEqual(JSON.parse(fs.readFileSync(server.charactersFile, 'utf8')), [refreshed, newcomer]);
  const restored = await server.request('POST', original.id, { revision: current.revision, chineseSimplified: '' });
  assert.equal(restored.status, 200);
  assert.equal(restored.data.item.chineseSimplified, refreshed.chineseSimplified);
  assert.equal(restored.data.item.chineseSimplifiedSource, 'automatic');
});

test('损坏的人工译名文件不能被后台覆盖，公开清单仍可读取自动译名', async (t) => {
  const broken = '{ damaged translation data';
  const server = await backend(t, {
    prepare(directory) {
      fs.mkdirSync(path.join(directory, 'data'), { recursive: true });
      fs.writeFileSync(path.join(directory, 'data', 'character-translations.json'), broken);
    },
  });
  const deniedRead = await server.request();
  assert.equal(deniedRead.status, 503);
  const deniedWrite = await server.request('POST', 'blast_onepiece', { revision: 0, chineseSimplified: '不能覆盖坏文件' });
  assert.equal(deniedWrite.status, 503);
  assert.equal(JSON.stringify(deniedWrite.data).includes(server.directory), false);
  assert.equal(fs.readFileSync(server.translationsFile, 'utf8'), broken);
  const rawCharacters = JSON.parse(fs.readFileSync(server.charactersFile, 'utf8'));
  const publicItems = (await server.publicData('/api/items')).items;
  assert.equal(publicItems.length, rawCharacters.length);
  assert.equal(publicItems[0].chineseSimplified, rawCharacters[0].chineseSimplified);
});
