const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createCharacterTranslationsStore, resolveCharacterTranslation, MAX_TRANSLATIONS_BYTES,
} = require('../character-translations');

const character = (changes = {}) => ({
  id: 'blast_onepiece', english: 'Blast Onepiece', japanese: 'ブラストワンピース',
  chineseTraditional: '疾風裝束', chineseSimplified: '疾風裝束（繁）', ...changes,
});
const hasStatus = (status) => (error) => error.status === status && /[\u4e00-\u9fff]/u.test(error.message);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ura-translations-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, file: path.join(root, 'data', 'character-translations.json') };
}

test('缺少文件时保持只读，分别标记自动简中、繁体回退及无译名', (t) => {
  const { file } = fixture(t);
  const store = createCharacterTranslationsStore(file);
  assert.deepEqual(store.snapshot(), { revision: 0, updatedAt: null, translations: {} });
  assert.equal(store.get('blast_onepiece'), '');
  assert.equal(store.get('constructor'), '');
  const raw = character();
  const result = store.apply(raw);
  assert.deepEqual(result, {
    ...raw, chineseSimplifiedAutomatic: raw.chineseSimplified,
    chineseSimplifiedOverride: '', chineseSimplifiedSource: 'traditional',
  });
  assert.equal(Object.hasOwn(raw, 'chineseSimplifiedSource'), false);
  assert.equal(store.apply(character({ chineseSimplified: '疾风装束' })).chineseSimplifiedSource, 'automatic');
  assert.equal(store.apply(character({ chineseSimplified: '疾風裝束(繁)' })).chineseSimplifiedSource, 'traditional');
  const traditional = store.apply(character({ chineseSimplified: '' }));
  assert.equal(traditional.chineseSimplified, '疾風裝束（繁）');
  assert.equal(traditional.chineseSimplifiedAutomatic, '');
  assert.equal(traditional.chineseSimplifiedSource, 'traditional');
  const missing = store.apply(character({ chineseSimplified: '', chineseTraditional: '' }));
  assert.equal(missing.chineseSimplified, '');
  assert.equal(missing.chineseSimplifiedSource, 'missing');
  assert.equal(fs.existsSync(path.dirname(file)), false);
});

test('人工译名持久化并在重启和自动刷新后保留；清空恢复最新自动值', (t) => {
  const { file } = fixture(t);
  const store = createCharacterTranslationsStore(file);
  const saved = store.update('blast_onepiece', { revision: 0, chineseSimplified: '  疾风装束  ' });
  assert.equal(saved.revision, 1);
  assert.equal(new Date(saved.updatedAt).toISOString(), saved.updatedAt);
  assert.deepEqual(saved.translations, { blast_onepiece: '疾风装束' });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), saved);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const restarted = createCharacterTranslationsStore(file);
  const merged = restarted.apply(character());
  assert.equal(merged.chineseSimplified, '疾风装束');
  assert.equal(merged.chineseSimplifiedSource, 'manual');
  assert.equal(merged.chineseSimplifiedAutomatic, '疾風裝束（繁）');
  assert.equal(merged.chineseSimplifiedOverride, '疾风装束');
  assert.deepEqual(restarted.apply(merged), merged);
  const refreshed = character({ chineseSimplified: '新抓取的简体名' });
  assert.equal(restarted.apply(refreshed).chineseSimplified, '疾风装束');
  const reset = restarted.update('blast_onepiece', { revision: 1, chineseSimplified: '' });
  assert.equal(reset.revision, 2);
  assert.deepEqual(reset.translations, {});
  assert.equal(restarted.apply(refreshed).chineseSimplified, '新抓取的简体名');
  assert.equal(restarted.apply(refreshed).chineseSimplifiedSource, 'automatic');
  assert.equal(restarted.apply(merged).chineseSimplified, '疾風裝束（繁）');
  assert.equal(createCharacterTranslationsStore(file).get('blast_onepiece'), '');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['character-translations.json']);
});

test('全局版本保护多个角色的修改，冲突与对外快照不能污染持久化数据', (t) => {
  const { file } = fixture(t);
  const store = createCharacterTranslationsStore(file);
  store.update('blast_onepiece', { revision: 0, chineseSimplified: '疾风装束' });
  const second = store.update('efforia', { revision: 1, chineseSimplified: '乐透心' });
  const bytes = fs.readFileSync(file, 'utf8');
  assert.throws(() => store.update('blast_onepiece', { revision: 1, chineseSimplified: '旧版本修改' }), (error) => {
    assert.equal(error.status, 409);
    assert.deepEqual(error.current, second);
    error.current.translations.efforia = '不能影响内部状态';
    return true;
  });
  second.translations.blast_onepiece = '外部修改返回值';
  store.snapshot().translations.efforia = '外部修改快照';
  assert.equal(store.get('blast_onepiece'), '疾风装束');
  assert.equal(store.get('efforia'), '乐透心');
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  const unchanged = store.update('efforia', { revision: 2, chineseSimplified: '乐透心' });
  assert.equal(unchanged.revision, 2);
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
});

test('译名和版本严格校验，空白清空覆盖且支持 100 个 Unicode 字符', (t) => {
  const { file } = fixture(t);
  const store = createCharacterTranslationsStore(file);
  const body = { revision: 0, chineseSimplified: '疾风装束' };
  for (const invalid of [
    null, [], {}, { chineseSimplified: '缺少版本' }, { ...body, revision: -1 },
    { ...body, revision: '0' }, { ...body, revision: 0.5 }, { ...body, unexpected: true },
    { revision: 0 }, { ...body, chineseSimplified: null }, { ...body, chineseSimplified: 123 },
    ...['前\n后', '\t名称', '名称\u0000', '名\u007f称', '名\u0085称', '长'.repeat(101)].map((name) => ({ ...body, chineseSimplified: name })),
  ]) assert.throws(() => store.update('blast_onepiece', invalid), hasStatus(400));
  for (const id of ['', '../blast', '含中文', 'has space', 'x'.repeat(129), null]) {
    assert.throws(() => store.update(id, body), hasStatus(400));
  }
  assert.equal(fs.existsSync(file), false);
  assert.equal(store.update('blast_onepiece', { revision: 0, chineseSimplified: '  ' }).revision, 0);
  assert.equal(fs.existsSync(file), false);
  const name = '𠮷'.repeat(100);
  const saved = store.update('blast_onepiece', { revision: 0, chineseSimplified: name });
  assert.equal(saved.translations.blast_onepiece, name);
  const reset = store.update('blast_onepiece', { revision: 1, chineseSimplified: '  ' });
  assert.deepEqual(reset.translations, {});
});

test('损坏或不合法文件不得被空记录替换，也不修改原始字节', (t) => {
  const { file } = fixture(t);
  fs.mkdirSync(path.dirname(file));
  const valid = { revision: 1, updatedAt: '2026-12-09T04:00:00.000Z', translations: { blast_onepiece: '疾风装束' } };
  const sources = [
    '{broken', JSON.stringify(null), ' '.repeat(MAX_TRANSLATIONS_BYTES + 1),
    ...[
      { ...valid, revision: -1 }, { ...valid, revision: '1' }, { ...valid, revision: 1.5 },
      { ...valid, updatedAt: 'yesterday' }, { ...valid, updatedAt: '2026-02-30T00:00:00.000Z' },
      { ...valid, updatedAt: undefined }, { ...valid, translations: [] }, { ...valid, translations: null },
      { ...valid, translations: { blast_onepiece: '' } }, { ...valid, translations: { blast_onepiece: '  疾风装束  ' } },
      { ...valid, translations: { blast_onepiece: '名\n称' } }, { ...valid, translations: { blast_onepiece: '名'.repeat(101) } },
      { ...valid, translations: { '../invalid': '无效角色' } }, { ...valid, unexpected: true },
    ].map((value) => JSON.stringify(value)),
  ];
  for (const source of sources) {
    fs.writeFileSync(file, source);
    assert.throws(() => createCharacterTranslationsStore(file), hasStatus(503));
    assert.equal(fs.readFileSync(file, 'utf8'), source);
  }
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.throws(() => createCharacterTranslationsStore(file), hasStatus(503));
});

test('磁盘写入中断不改变覆盖或原文件，并清理临时文件', (t) => {
  const { file } = fixture(t);
  const store = createCharacterTranslationsStore(file);
  const before = store.update('blast_onepiece', { revision: 0, chineseSimplified: '疾风装束' });
  const bytes = fs.readFileSync(file, 'utf8');
  const writeFile = fs.writeFileSync;
  const rename = fs.renameSync;
  try {
    fs.writeFileSync = function (target, source, options) {
      if (typeof target === 'string' && target.startsWith(file + '.') && target.endsWith('.tmp')) {
        writeFile.call(this, target, 'partial', options);
        throw new Error('simulated disk full');
      }
      return writeFile.apply(this, arguments);
    };
    assert.throws(() => store.update('blast_onepiece', { revision: 1, chineseSimplified: '不能写入' }), hasStatus(503));
  } finally { fs.writeFileSync = writeFile; }
  assert.deepEqual(store.snapshot(), before);
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['character-translations.json']);
  try {
    fs.renameSync = function (source, target) {
      if (target === file) throw new Error('simulated rename error');
      return rename.apply(this, arguments);
    };
    assert.throws(() => store.update('blast_onepiece', { revision: 1, chineseSimplified: '不能改名' }), hasStatus(503));
  } finally { fs.renameSync = rename; }
  assert.deepEqual(store.snapshot(), before);
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['character-translations.json']);
});

test('超大或不可序列化直接调用会失败，特殊对象键仍可安全保存', (t) => {
  const { file } = fixture(t);
  const store = createCharacterTranslationsStore(file);
  const huge = { revision: 0, chineseSimplified: '字'.repeat(MAX_TRANSLATIONS_BYTES) };
  assert.throws(() => store.update('blast_onepiece', huge), hasStatus(413));
  const circular = { revision: 0 }; circular.chineseSimplified = circular;
  assert.throws(() => store.update('blast_onepiece', circular), hasStatus(400));
  const saved = store.update('__proto__', { revision: 0, chineseSimplified: '测试角色' });
  assert.equal(Object.hasOwn(saved.translations, '__proto__'), true);
  assert.equal(store.get('__proto__'), '测试角色');
  assert.equal(createCharacterTranslationsStore(file).get('__proto__'), '测试角色');
  assert.equal(Object.prototype.chineseSimplified, undefined);
});

test('独立的译名解析器在没有覆盖存储时也能提供完整元数据', () => {
  const raw = character();
  const manual = resolveCharacterTranslation(raw, '疾风装束');
  assert.equal(manual.chineseSimplifiedSource, 'manual');
  assert.equal(manual.chineseSimplifiedAutomatic, raw.chineseSimplified);
  const restored = resolveCharacterTranslation(manual);
  assert.equal(restored.chineseSimplifiedSource, 'traditional');
  assert.equal(restored.chineseSimplified, raw.chineseSimplified);
  assert.equal(restored.chineseSimplifiedOverride, '');
});
