import test from 'node:test';
import assert from 'node:assert/strict';
import { IndexManager } from '../src/storage/index-manager.js';
import { createOnSearchServer } from '../src/api/server.js';
import {
  makeTempDir,
  makeConfig,
  silentLogger,
  sampleSite,
  requestJson
} from './helpers.js';

async function buildApi(t, overrides = {}) {
  const dir = await makeTempDir(t);
  const config = makeConfig(dir, overrides);
  const seed = new IndexManager(config, silentLogger, { writer: true });
  await seed.init();

  const pages = [
    sampleSite({
      url: 'https://busca.test/programacao',
      originalUrl: 'https://busca.test/programacao',
      title: 'Programação moderna',
      description: 'Um guia de programação',
      content: 'Conteúdo sobre programação e desenvolvimento de software.',
      domain: 'busca.test',
      contentHash: 'api-1'
    }),
    sampleSite({
      url: 'https://busca.test/astronomia',
      originalUrl: 'https://busca.test/astronomia',
      title: 'Astronomia prática',
      description: 'Observação do céu',
      content: 'Conteúdo sobre planetas e estrelas.',
      domain: 'busca.test',
      contentHash: 'api-2'
    }),
    sampleSite({
      url: 'https://outro.test/noticia',
      originalUrl: 'https://outro.test/noticia',
      title: 'Programação no jornal',
      description: 'Notícia sobre tecnologia',
      content: 'Uma notícia sobre programação e software.',
      domain: 'outro.test',
      contentHash: 'api-3'
    })
  ];
  for (const page of pages) await seed.applyPage(page, []);
  await seed.applyPage(pages[0], [
    { imageUrl: 'https://busca.test/codigo.jpg', pageUrl: pages[0].originalUrl, alt: 'Código de programação' },
    { imageUrl: 'https://busca.test/sem-alt.jpg', pageUrl: pages[0].originalUrl, alt: '' }
  ]);
  await seed.flush();
  await seed.close();

  const indexManager = new IndexManager(config, silentLogger, { writer: false });
  await indexManager.init();
  const server = createOnSearchServer({ config, indexManager, logger: silentLogger });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeIdleConnections?.();
    await new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
    await indexManager.close();
  });
  return { dir, config, origin, indexManager, server };
}

test('API expõe busca de sites com paginação real', async (t) => {
  const api = await buildApi(t);
  const all = await requestJson(api.origin, '/api/search?q=programacao&limit=1');
  assert.equal(all.response.status, 200);
  assert.equal(all.body.total, 2);
  assert.equal(all.body.page, 1);
  assert.equal(all.body.totalPages, 2);
  assert.equal(all.body.results.length, 1);
  assert.equal(all.body.hasMore, true);
  assert.ok(all.body.terms.some((term) => term.term === 'programacao' && term.docs === 2));

  const second = await requestJson(api.origin, '/api/search?q=programacao&limit=1&page=2');
  assert.equal(second.body.total, 2);
  assert.equal(second.body.page, 2);
  assert.equal(second.body.totalPages, 2);
  assert.equal(second.body.results.length, 1);
  assert.equal(second.body.hasMore, false);
  assert.notEqual(second.body.results[0].url, all.body.results[0].url);
});

test('API expõe busca de imagens somente com metadados', async (t) => {
  const api = await buildApi(t);
  const result = await requestJson(api.origin, '/api/images?q=codigo');
  assert.equal(result.response.status, 200);
  assert.equal(result.body.total, 1);
  assert.equal(result.body.results[0].imageUrl, 'https://busca.test/codigo.jpg');
  assert.equal(result.body.results[0].alt, 'Código de programação');
  assert.equal(result.body.results[0].pageUrl, 'https://busca.test/programacao');
  assert.ok(!('body' in result.body.results[0]));
  assert.ok(!('buffer' in result.body.results[0]));
});

test('API expõe estatísticas e saúde', async (t) => {
  const api = await buildApi(t);
  const stats = await requestJson(api.origin, '/api/stats');
  assert.equal(stats.response.status, 200);
  assert.equal(stats.body.name, 'OnSearch');
  assert.equal(stats.body.documents, 3);
  assert.equal(stats.body.images, 2);
  assert.equal(stats.body.domains, 2);
  assert.ok(stats.body.terms > 0);
  assert.ok(stats.body.uptimeSeconds >= 0);
  assert.ok(stats.body.memoryMb > 0);

  const health = await requestJson(api.origin, '/api/health');
  assert.equal(health.response.status, 200);
  assert.equal(health.body.status, 'ok');
  assert.equal(health.body.index.documents, 3);
  assert.equal(health.body.index.images, 2);
});

test('API valida parâmetros e métodos', async (t) => {
  const api = await buildApi(t);

  const missing = await requestJson(api.origin, '/api/search');
  assert.equal(missing.response.status, 400);
  assert.equal(missing.body.error.code, 'MISSING_QUERY');

  const long = await requestJson(api.origin, `/api/search?q=${'x'.repeat(201)}`);
  assert.equal(long.response.status, 400);
  assert.equal(long.body.error.code, 'QUERY_TOO_LONG');

  const invalidLimit = await requestJson(api.origin, '/api/search?q=teste&limit=abc');
  assert.equal(invalidLimit.response.status, 400);
  assert.equal(invalidLimit.body.error.code, 'BAD_REQUEST');

  const tooDeep = await requestJson(api.origin, '/api/search?q=teste&limit=10&page=1000');
  assert.equal(tooDeep.response.status, 400);
  assert.equal(tooDeep.body.error.code, 'PAGINATION_LIMIT');

  const unknown = await requestJson(api.origin, '/api/desconhecido');
  assert.equal(unknown.response.status, 404);
  assert.equal(unknown.body.error.code, 'NOT_FOUND');

  const post = await fetch(`${api.origin}/api/search?q=teste`, { method: 'POST' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET, HEAD');
  await post.text();

  const head = await fetch(`${api.origin}/api/health`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal((await head.text()).length, 0);

  const headMissing = await fetch(`${api.origin}/api/search`, { method: 'HEAD' });
  assert.equal(headMissing.status, 400);
  assert.equal((await headMissing.text()).length, 0);

  const headUnknown = await fetch(`${api.origin}/api/desconhecido`, { method: 'HEAD' });
  assert.equal(headUnknown.status, 404);
  assert.equal((await headUnknown.text()).length, 0);
});

test('servidor entrega UI estática com cabeçalhos de segurança', async (t) => {
  const api = await buildApi(t);
  const home = await fetch(`${api.origin}/`);
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type'), /text\/html/);
  assert.match(home.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
  assert.match(home.headers.get('content-security-policy'), /font-src 'self' https:\/\/fonts\.gstatic\.com/);
  const html = await home.text();
  assert.match(html, /OnSearch/);
  assert.match(html, /Source\+Sans\+3/);
  assert.match(html, /wght@400;500;600;700/);
  assert.match(html, /data-mode="sites"/);
  assert.match(html, /data-mode="images"/);
  assert.doesNotMatch(html, /data-stat=/);
  assert.doesNotMatch(html, /IBM Plex/);

  const css = await fetch(`${api.origin}/css/style.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /text\/css/);
  const etag = css.headers.get('etag');
  assert.ok(etag);
  const cssText = await css.text();
  assert.match(cssText, /font-family: 'Source Sans 3', sans-serif;/);

  const cached = await fetch(`${api.origin}/css/style.css`, { headers: { 'If-None-Match': etag } });
  assert.equal(cached.status, 304);
  await cached.text();

  const traversal = await fetch(`${api.origin}/%2e%2e%2fpackage.json`);
  assert.ok([403, 404].includes(traversal.status), `status: ${traversal.status}`);
  await traversal.text();

  const missing = await fetch(`${api.origin}/nao-existe`);
  assert.equal(missing.status, 404);
  await missing.text();

  const invalidMethod = await fetch(`${api.origin}/`, { method: 'DELETE' });
  assert.equal(invalidMethod.status, 405);
  assert.equal(invalidMethod.headers.get('allow'), 'GET, HEAD');
  await invalidMethod.text();
});

test('API aplica limite de requisições por cliente', async (t) => {
  const dir = await makeTempDir(t);
  const config = makeConfig(dir, {
    server: { apiRateLimit: { windowMs: 60_000, max: 2 } }
  });
  const manager = new IndexManager(config, silentLogger, { writer: false });
  await manager.init();
  const server = createOnSearchServer({ config, indexManager: manager, logger: silentLogger });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeIdleConnections?.();
    await new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
    await manager.close();
  });

  assert.equal((await requestJson(origin, '/api/health')).response.status, 200);
  assert.equal((await requestJson(origin, '/api/health')).response.status, 200);
  const limited = await requestJson(origin, '/api/health');
  assert.equal(limited.response.status, 429);
  assert.equal(limited.body.error.code, 'RATE_LIMITED');
  assert.ok(Number(limited.response.headers.get('retry-after')) >= 1);
});
