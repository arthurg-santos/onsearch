import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { JsonStore, writeFileAtomic } from '../src/storage/json-store.js';
import { makeTempDir, silentLogger, sleep } from './helpers.js';

test('writeFileAtomic grava conteúdo e não deixa temporários', async (t) => {
  const dir = await makeTempDir(t);
  const file = path.join(dir, 'nested', 'arquivo.json');
  await writeFileAtomic(file, '{"ok":true}\n');
  assert.equal(await fs.readFile(file, 'utf8'), '{"ok":true}\n');
  const entries = await fs.readdir(path.dirname(file));
  assert.deepEqual(entries, ['arquivo.json']);
});

test('JsonStore cria valor padrão quando o arquivo não existe', async (t) => {
  const dir = await makeTempDir(t);
  const store = new JsonStore(path.join(dir, 'sites.json'), { logger: silentLogger });
  const result = await store.load();
  assert.deepEqual(result, { value: [], recovered: false });
});

test('JsonStore grava e lê em sequência', async (t) => {
  const dir = await makeTempDir(t);
  const file = path.join(dir, 'sites.json');
  const store = new JsonStore(file, { logger: silentLogger });
  await store.write([{ url: 'https://a.test' }]);
  const result = await store.load();
  assert.deepEqual(result.value, [{ url: 'https://a.test' }]);
  assert.equal(result.recovered, false);
});

test('JsonStore recupera backup quando o arquivo principal está corrompido', async (t) => {
  const dir = await makeTempDir(t);
  const file = path.join(dir, 'index', 'sites.json');
  const backupDir = path.join(dir, 'data', 'backups');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.mkdir(backupDir, { recursive: true });
  await fs.writeFile(file, '{ isto não é json', 'utf8');
  const backup = path.join(backupDir, 'sites-2026-01-01T00-00-00-000Z.json');
  await fs.writeFile(backup, JSON.stringify([{ url: 'https://backup.test' }]), 'utf8');

  const store = new JsonStore(file, { backupDir, logger: silentLogger });
  const result = await store.load();
  assert.equal(result.recovered, true);
  assert.deepEqual(result.value, [{ url: 'https://backup.test' }]);

  const rewritten = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.deepEqual(rewritten, [{ url: 'https://backup.test' }]);
  const entries = await fs.readdir(path.dirname(file));
  assert.ok(entries.some((name) => name.includes('.corrupt-')));
});

test('JsonStore recupera arquivo temporário válido', async (t) => {
  const dir = await makeTempDir(t);
  const file = path.join(dir, 'sites.json');
  const tmp = `${file}.1234-abcdef.tmp`;
  await fs.writeFile(tmp, JSON.stringify([{ url: 'https://tmp.test' }]), 'utf8');
  const store = new JsonStore(file, { logger: silentLogger });
  const result = await store.load();
  assert.equal(result.recovered, true);
  assert.deepEqual(result.value, [{ url: 'https://tmp.test' }]);
  const entries = await fs.readdir(dir);
  assert.ok(!entries.some((name) => name.endsWith('.tmp')));
});

test('JsonStore valida o formato e preserva o arquivo inválido', async (t) => {
  const dir = await makeTempDir(t);
  const file = path.join(dir, 'sites.json');
  await fs.writeFile(file, '{"nao":"array"}', 'utf8');
  const store = new JsonStore(file, {
    validate: (value) => Array.isArray(value),
    logger: silentLogger
  });
  const result = await store.load();
  assert.deepEqual(result.value, []);
  const entries = await fs.readdir(dir);
  assert.ok(entries.some((name) => name.includes('.corrupt-')));
});

test('JsonStore rotaciona backups conforme o limite', async (t) => {
  const dir = await makeTempDir(t);
  const file = path.join(dir, 'index', 'sites.json');
  const backupDir = path.join(dir, 'data', 'backups');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '[1]', 'utf8');
  const store = new JsonStore(file, {
    backupDir,
    backupIntervalMs: 1,
    backupCount: 2,
    logger: silentLogger
  });

  await store.write([2]);
  await sleep(5);
  await store.write([3]);
  await sleep(5);
  await store.write([4]);

  const backups = (await fs.readdir(backupDir)).sort();
  assert.equal(backups.length, 2);
  const values = [];
  for (const name of backups) values.push(JSON.parse(await fs.readFile(path.join(backupDir, name), 'utf8')));
  assert.deepEqual(values, [[2], [3]]);
});

test('JsonStore serializa gravações concorrentes', async (t) => {
  const dir = await makeTempDir(t);
  const file = path.join(dir, 'sites.json');
  const store = new JsonStore(file, { logger: silentLogger });
  await Promise.all(Array.from({ length: 20 }, (_, index) => store.write([{ index }])));
  await store.drain();
  const result = await store.load();
  assert.deepEqual(result.value, [{ index: 19 }]);
});
