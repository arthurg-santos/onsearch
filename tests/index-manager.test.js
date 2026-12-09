import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { IndexManager } from '../src/storage/index-manager.js';
import { makeTempDir, makeConfig, silentLogger, sampleSite } from './helpers.js';

function image(url, pageUrl, alt = '') {
  return { imageUrl: url, pageUrl, alt, indexedAt: new Date().toISOString() };
}

test('IndexManager persiste sites e imagens e recarrega da canonina', async (t) => {
  const dir = await makeTempDir(t);
  const config = makeConfig(dir);
  const manager = new IndexManager(config, silentLogger, { writer: true });
  await manager.init();

  const page = sampleSite({
    url: 'https://exemplo.test/noticia',
    originalUrl: 'https://exemplo.test/noticia',
    title: 'Notícia persistente',
    content: 'Conteúdo sobre astronomia e programação.',
    contentHash: 'hash-persistente'
  });
  await manager.applyPage(page, [
    image('https://exemplo.test/foto.jpg', 'https://exemplo.test/noticia', 'Foto do céu')
  ]);
  await manager.flush();

  const stats = manager.getStats();
  assert.equal(stats.documents, 1);
  assert.equal(stats.images, 1);
  assert.ok(stats.terms > 0);

  const sites = JSON.parse(await fs.readFile(path.join(config.paths.indexDir, 'sites.json'), 'utf8'));
  const images = JSON.parse(await fs.readFile(path.join(config.paths.indexDir, 'images.json'), 'utf8'));
  assert.equal(sites.length, 1);
  assert.equal(sites[0].url, 'https://exemplo.test/noticia');
  assert.equal(sites[0].domain, 'exemplo.test');
  assert.equal(images.length, 1);
  assert.deepEqual(Object.keys(images[0]).sort(), ['alt', 'domain', 'imageUrl', 'indexedAt', 'pageUrl']);
  assert.equal(images[0].alt, 'Foto do céu');

  await manager.close();

  const reopened = new IndexManager(config, silentLogger, { writer: false });
  await reopened.init();
  assert.equal(reopened.getStats().documents, 1);
  assert.equal(reopened.search.search('astronomia').total, 1);
  assert.equal(reopened.imageSearch.search('céu').total, 1);
  await reopened.close();
});

test('IndexManager atualiza a mesma URL e remove imagens antigas da página', async (t) => {
  const dir = await makeTempDir(t);
  const manager = new IndexManager(makeConfig(dir), silentLogger, { writer: true });
  await manager.init();

  const pageUrl = 'https://exemplo.test/pagina';
  await manager.applyPage(
    sampleSite({ url: pageUrl, originalUrl: pageUrl, title: 'Título antigo', contentHash: 'v1' }),
    [image('https://exemplo.test/a.jpg', pageUrl, 'A'), image('https://exemplo.test/b.jpg', pageUrl, 'B')]
  );
  await manager.applyPage(
    sampleSite({ url: pageUrl, originalUrl: pageUrl, title: 'Título novo', contentHash: 'v2' }),
    [image('https://exemplo.test/a.jpg', pageUrl, 'A'), image('https://exemplo.test/c.jpg', pageUrl, 'C')]
  );
  await manager.flush();

  assert.equal(manager.getStats().documents, 1);
  assert.equal(manager.getStats().images, 2);
  const images = JSON.parse(await fs.readFile(path.join(manager.indexDir, 'images.json'), 'utf8'));
  assert.deepEqual(images.map((item) => item.imageUrl).sort(), [
    'https://exemplo.test/a.jpg',
    'https://exemplo.test/c.jpg'
  ]);
  assert.equal(manager.search.search('antigo').total, 0);
  assert.equal(manager.search.search('novo').total, 1);
  await manager.close();
});

test('IndexManager reaproveita o documento quando a URL canônica muda', async (t) => {
  const dir = await makeTempDir(t);
  const manager = new IndexManager(makeConfig(dir), silentLogger, { writer: true });
  await manager.init();

  const original = 'https://exemplo.test/antiga';
  await manager.applyPage(
    sampleSite({ url: original, originalUrl: original, title: 'Antiga', contentHash: 'a' }),
    [image('https://exemplo.test/a.jpg', original, 'A')]
  );
  const canonical = 'https://exemplo.test/nova';
  await manager.applyPage(
    sampleSite({ url: canonical, originalUrl: original, title: 'Nova', contentHash: 'b' }),
    [image('https://exemplo.test/b.jpg', original, 'B')]
  );
  await manager.flush();

  assert.equal(manager.getStats().documents, 1);
  assert.equal(manager.getStats().images, 1);
  assert.equal(manager.search.search('antiga').total, 0);
  assert.equal(manager.search.search('nova').total, 1);
  const images = JSON.parse(await fs.readFile(path.join(manager.indexDir, 'images.json'), 'utf8'));
  assert.equal(images[0].imageUrl, 'https://exemplo.test/b.jpg');

  await manager.removeSite(canonical);
  await manager.flush();
  assert.equal(manager.getStats().documents, 0);
  assert.equal(manager.getStats().images, 0);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(manager.indexDir, 'sites.json'), 'utf8')), []);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(manager.indexDir, 'images.json'), 'utf8')), []);
  await manager.close();
});

test('IndexManager recupera journal e trunca após o flush', async (t) => {
  const dir = await makeTempDir(t);
  const config = makeConfig(dir);
  await fs.mkdir(config.paths.indexDir, { recursive: true });
  await fs.mkdir(config.paths.dataDir, { recursive: true });
  await fs.writeFile(path.join(config.paths.indexDir, 'sites.json'), '[]\n', 'utf8');
  await fs.writeFile(path.join(config.paths.indexDir, 'images.json'), '[]\n', 'utf8');

  const site = sampleSite({
    url: 'https://journal.test/pagina',
    originalUrl: 'https://journal.test/pagina',
    title: 'Recuperada do journal',
    contentHash: 'journal-1'
  });
  const entry = {
    t: 'page',
    site,
    images: [image('https://journal.test/foto.jpg', site.originalUrl, 'Foto')]
  };
  await fs.writeFile(path.join(config.paths.dataDir, 'journal.ndjson'), `${JSON.stringify(entry)}\n`, 'utf8');

  const manager = new IndexManager(config, silentLogger, { writer: true });
  await manager.init();
  assert.equal(manager.getStats().documents, 1);
  assert.equal(manager.getStats().images, 1);
  assert.equal(manager.search.search('recuperada').total, 1);

  const sites = JSON.parse(await fs.readFile(path.join(config.paths.indexDir, 'sites.json'), 'utf8'));
  assert.equal(sites.length, 1);
  const journalStat = await fs.stat(path.join(config.paths.dataDir, 'journal.ndjson'));
  assert.equal(journalStat.size, 0);
  await manager.close();
});

test('IndexManager aplica remoções do journal', async (t) => {
  const dir = await makeTempDir(t);
  const config = makeConfig(dir);
  const site = sampleSite({
    url: 'https://remover.test/pagina',
    originalUrl: 'https://remover.test/pagina',
    contentHash: 'remove-1'
  });
  await fs.mkdir(config.paths.indexDir, { recursive: true });
  await fs.mkdir(config.paths.dataDir, { recursive: true });
  await fs.writeFile(path.join(config.paths.indexDir, 'sites.json'), JSON.stringify([site]), 'utf8');
  await fs.writeFile(
    path.join(config.paths.indexDir, 'images.json'),
    JSON.stringify([image('https://remover.test/foto.jpg', site.originalUrl, 'X')]),
    'utf8'
  );
  await fs.writeFile(
    path.join(config.paths.dataDir, 'journal.ndjson'),
    `${JSON.stringify({ t: 'remove', url: site.url })}\n`,
    'utf8'
  );

  const manager = new IndexManager(config, silentLogger, { writer: true });
  await manager.init();
  assert.equal(manager.getStats().documents, 0);
  assert.equal(manager.getStats().images, 0);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(config.paths.indexDir, 'sites.json'), 'utf8')), []);
  await manager.close();
});

test('IndexManager usa lock de escritor e permite leitores concorrentes', async (t) => {
  const dir = await makeTempDir(t);
  const config = makeConfig(dir);
  const writer = new IndexManager(config, silentLogger, { writer: true });
  await writer.init();

  const secondWriter = new IndexManager(config, silentLogger, { writer: true });
  await assert.rejects(secondWriter.init(), /outro escritor/);

  const reader = new IndexManager(config, silentLogger, { writer: false });
  await reader.init();
  assert.equal(reader.getStats().documents, 0);
  await reader.close();

  await writer.close();
  const after = new IndexManager(config, silentLogger, { writer: true });
  await after.init();
  await after.close();
});

test('IndexManager serializa gravações concorrentes', async (t) => {
  const dir = await makeTempDir(t);
  const manager = new IndexManager(makeConfig(dir), silentLogger, { writer: true });
  await manager.init();

  await Promise.all(Array.from({ length: 25 }, (_, index) => {
    const pageUrl = `https://concorrente.test/${index}`;
    return manager.applyPage(
      sampleSite({
        url: pageUrl,
        originalUrl: pageUrl,
        title: `Página ${index}`,
        content: `Conteúdo número ${index} sobre busca.`,
        contentHash: `concorrente-${index}`
      }),
      [image(`https://concorrente.test/${index}.jpg`, pageUrl, `Imagem ${index}`)]
    );
  }));
  await manager.flush();

  assert.equal(manager.getStats().documents, 25);
  assert.equal(manager.getStats().images, 25);
  const sites = JSON.parse(await fs.readFile(path.join(manager.indexDir, 'sites.json'), 'utf8'));
  const images = JSON.parse(await fs.readFile(path.join(manager.indexDir, 'images.json'), 'utf8'));
  assert.equal(sites.length, 25);
  assert.equal(images.length, 25);
  await manager.close();
});

test('IndexManager reconstrói o índice auxiliar sob demanda', async (t) => {
  const dir = await makeTempDir(t);
  const config = makeConfig(dir);
  const manager = new IndexManager(config, silentLogger, { writer: true });
  await manager.init();
  const pageUrl = 'https://aux.test/pagina';
  await manager.applyPage(sampleSite({ url: pageUrl, originalUrl: pageUrl, contentHash: 'aux' }));
  await manager.flush();
  await manager.close();

  const auxPath = path.join(config.paths.dataDir, 'aux-index.bin');
  const stat = await fs.stat(auxPath);
  assert.ok(stat.size > 0);

  const rebuild = new IndexManager(config, silentLogger, { writer: false });
  await rebuild.init();
  const stats = await rebuild.rebuildAuxiliaryIndex();
  assert.equal(stats.documents, 1);
  assert.ok((await fs.stat(auxPath)).size > 0);
  await rebuild.close();
});

test('auxiliar gravado após remoção de imagens carrega sem reconstrução', async (t) => {
  const dir = await makeTempDir(t);
  const config = makeConfig(dir);
  const pageUrl = 'https://aux2.test/pagina';
  const page = sampleSite({ url: pageUrl, originalUrl: pageUrl, contentHash: 'aux-2' });

  const manager = new IndexManager(config, silentLogger, { writer: true });
  await manager.init();
  await manager.applyPage(page, [
    image('https://aux2.test/a.jpg', pageUrl),
    image('https://aux2.test/b.jpg', pageUrl)
  ]);
  await manager.flush();
  await manager.applyPage(page, [image('https://aux2.test/a.jpg', pageUrl)]);
  await manager.close();

  const warnings = [];
  const logger = { ...silentLogger, warn: (message) => warnings.push(String(message)) };
  const reopened = new IndexManager(config, logger, { writer: false });
  await reopened.init();
  assert.equal(reopened.getStats().images, 1);
  assert.deepEqual(warnings, []);
  assert.equal(reopened.imageSearch.search('a.jpg').total, 1);
  await reopened.close();
});
