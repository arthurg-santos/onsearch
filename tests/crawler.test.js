import test from 'node:test';
import assert from 'node:assert/strict';
import { IndexManager } from '../src/storage/index-manager.js';
import { Crawler } from '../src/crawler/crawler.js';
import {
  makeTempDir,
  makeConfig,
  silentLogger,
  sampleSite,
  startHttpServer,
  sleep
} from './helpers.js';

async function makeCrawlHarness(t, routes, overrides = {}) {
  const dir = await makeTempDir(t);
  const requests = [];
  const fixture = await startHttpServer((req, res) => {
    requests.push({ url: req.url, at: Date.now() });
    const route = routes[req.url];
    if (typeof route === 'function') {
      route(req, res);
      return;
    }
    if (route === undefined) {
      res.writeHead(404, { 'Content-Type': 'text/html' });
      res.end('<html><title>Não encontrado</title><body>404</body></html>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(route);
  });
  const config = makeConfig(dir, {
    crawler: {
      seeds: [`${fixture.origin}/`],
      maxDepth: 1,
      maxTotalPages: 20,
      maxPagesPerDomain: 20,
      concurrency: 3,
      perDomainConcurrency: 1,
      requestIntervalMs: 0,
      timeoutMs: 2000,
      maxContentChars: 20_000,
      maxUrlsPerPage: 50,
      maxImagesPerPage: 20,
      flushIntervalMs: 50,
      retry: { maxAttempts: 1, baseDelayMs: 10, maxDelayMs: 30 },
      ...overrides.crawler
    },
    security: { allowPrivateHosts: true, ...(overrides.security || {}) }
  });
  const manager = new IndexManager(config, silentLogger, { writer: true });
  await manager.init();
  const crawler = new Crawler(config, { logger: silentLogger, indexManager: manager });
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    crawler.close();
    await manager.close();
    await fixture.close();
  };
  t.after(cleanup);
  return { dir, fixture, requests, config, manager, crawler, cleanup };
}

test('crawler respeita robots, noindex, profundidade, imagens e 404', async (t) => {
  const harness = await makeCrawlHarness(t, {
    '/robots.txt': (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('User-agent: *\nDisallow: /bloqueada\n');
    },
    '/': `<!doctype html><html lang="pt-BR"><head><title>Início</title><meta name="description" content="Página inicial do teste"></head>
      <body><p>Conteúdo sobre astronomia e programação.</p>
      <a href="/a">A</a> <a href="/b">B</a> <a href="/bloqueada">Bloqueada</a>
      <a href="/sumiu">Sumiu</a> <a href="/arquivo.pdf">PDF</a>
      <a href="/armadilha?page=9999">Armadilha</a>
      <a href="/loop/a/a/a">Loop</a> <a href="/redirecionada">Redirecionada</a>
      </body></html>`,
    '/a': `<!doctype html><html lang="pt-BR"><head><title>Página A</title></head>
      <body><p>Conteúdo sobre astronomia com planetas e estrelas.</p>
      <img src="/img/planeta.jpg" alt="Planeta Saturno"><a href="/">Início</a></body></html>`,
    '/b': `<!doctype html><html lang="pt-BR"><head><title>Página B</title><meta name="robots" content="noindex"></head>
      <body><p>Conteúdo que não deve ser indexado.</p></body></html>`,
    '/bloqueada': `<!doctype html><html><head><title>Bloqueada</title></head><body>Não deveria ser buscada.</body></html>`,
    '/redirecionada': (req, res) => {
      res.writeHead(302, { Location: '/c' });
      res.end();
    },
    '/c': `<!doctype html><html lang="pt-BR"><head><title>Página C</title></head>
      <body><p>Conteúdo sobre busca e recuperação de informação.</p></body></html>`
  });

  await harness.manager.applyPage(sampleSite({
    url: `${harness.fixture.origin}/sumiu`,
    originalUrl: `${harness.fixture.origin}/sumiu`,
    title: 'Página fantasma',
    content: 'Este documento deve ser removido pelo 404.',
    contentHash: 'fantasma'
  }));
  await harness.manager.flush();

  const stats = await harness.crawler.run({ seeds: harness.config.crawler.seeds });
  assert.equal(stats.indexed, 3);
  assert.equal(stats.robotsBlocked, 1);
  assert.equal(stats.skippedNoindex, 1);
  assert.equal(stats.notFound, 1);
  assert.equal(stats.errors, 0);
  assert.equal(harness.manager.getStats().documents, 3);
  assert.equal(harness.manager.getStats().images, 1);
  assert.equal(harness.manager.search.search('astronomia').total, 2);
  assert.equal(harness.manager.search.search('recuperação').total, 1);
  assert.equal(harness.manager.search.search('fantasma').total, 0);
  assert.equal(harness.manager.search.search('indexado').total, 0);
  assert.equal(harness.manager.imageSearch.search('saturno').results[0].alt, 'Planeta Saturno');

  const requested = harness.requests.map((item) => item.url);
  assert.ok(!requested.includes('/bloqueada'));
  assert.ok(!requested.includes('/arquivo.pdf'));
  assert.ok(!requested.includes('/armadilha?page=9999'));
  assert.ok(!requested.includes('/loop/a/a/a'));

  const urls = harness.manager.docs.filter(Boolean).map((doc) => doc.url).sort();
  assert.deepEqual(urls, [
    `${harness.fixture.origin}/`,
    `${harness.fixture.origin}/a`,
    `${harness.fixture.origin}/c`
  ]);
  await harness.cleanup();
});

test('crawler tenta novamente respostas 503 transitórias', async (t) => {
  let attempts = 0;
  const harness = await makeCrawlHarness(t, {
    '/robots.txt': (req, res) => {
      res.writeHead(404);
      res.end();
    },
    '/': `<!doctype html><html><head><title>Retry</title></head><body><p>Conteúdo de repetição.</p></body></html>`
  }, { crawler: { retry: { maxAttempts: 2, baseDelayMs: 10, maxDelayMs: 20 } } });

  const originalHandler = harness.fixture.server.listeners('request')[0];
  harness.fixture.server.removeAllListeners('request');
  harness.fixture.server.on('request', (req, res) => {
    if (req.url === '/') {
      attempts += 1;
      if (attempts <= 2) {
        res.writeHead(503, { 'Content-Type': 'text/html' });
        res.end('<html><title>Indisponível</title><body>tente depois</body></html>');
        return;
      }
    }
    originalHandler(req, res);
  });

  const stats = await harness.crawler.run({ seeds: harness.config.crawler.seeds });
  assert.equal(attempts, 3);
  assert.equal(stats.retries, 2);
  assert.equal(stats.indexed, 1);
  assert.equal(stats.errors, 0);
  assert.equal(harness.manager.search.search('repetição').total, 1);
  await harness.cleanup();
});

test('crawler aplica limite total de páginas e limite por domínio', async (t) => {
  const links = Array.from({ length: 10 }, (_, index) => `<a href="/p${index}">P${index}</a>`).join(' ');
  const routes = {
    '/robots.txt': (req, res) => {
      res.writeHead(404);
      res.end();
    },
    '/': `<!doctype html><html><head><title>Limites</title></head><body>${links}</body></html>`
  };
  for (let index = 0; index < 10; index += 1) {
    routes[`/p${index}`] = `<!doctype html><html><head><title>Página ${index}</title></head><body>conteúdo ${index}</body></html>`;
  }
  const harness = await makeCrawlHarness(t, routes, {
    crawler: { maxTotalPages: 3, maxPagesPerDomain: 20 }
  });
  const stats = await harness.crawler.run({ seeds: harness.config.crawler.seeds });
  assert.equal(stats.pageLimitReached, true);
  assert.equal(stats.indexed, 3);
  assert.equal(harness.manager.getStats().documents, 3);
  await harness.cleanup();
});

test('crawler respeita crawl-delay do robots.txt', async (t) => {
  const harness = await makeCrawlHarness(t, {
    '/robots.txt': (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('User-agent: *\nCrawl-delay: 0.12\n');
    },
    '/': `<!doctype html><html><head><title>Delay</title></head><body><a href="/a">A</a></body></html>`,
    '/a': `<!doctype html><html><head><title>Delay A</title></head><body>conteúdo</body></html>`
  });
  await harness.crawler.run({ seeds: harness.config.crawler.seeds });
  const pageRequests = harness.requests.filter((item) => item.url === '/' || item.url === '/a');
  assert.equal(pageRequests.length, 2);
  const gap = pageRequests[1].at - pageRequests[0].at;
  assert.ok(gap >= 90, `intervalo observado: ${gap}ms`);
  await harness.cleanup();
});

test('crawler usa canonical declarado como URL do documento', async (t) => {
  const harness = await makeCrawlHarness(t, {
    '/robots.txt': (req, res) => {
      res.writeHead(404);
      res.end();
    },
    '/': `<!doctype html><html lang="pt-BR"><head><title>Original</title>
      <link rel="canonical" href="/canonico"></head>
      <body><p>Conteúdo sobre canonicalização.</p></body></html>`
  });
  await harness.crawler.run({ seeds: harness.config.crawler.seeds });
  const docs = harness.manager.docs.filter(Boolean);
  assert.equal(docs.length, 1);
  assert.equal(docs[0].url, `${harness.fixture.origin}/canonico`);
  assert.equal(docs[0].originalUrl, `${harness.fixture.origin}/`);
  assert.equal(harness.manager.search.search('canonicalização').results[0].url, `${harness.fixture.origin}/canonico`);
  await harness.cleanup();
});
