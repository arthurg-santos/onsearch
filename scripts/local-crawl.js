#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config/config.js';
import { createLogger } from '../src/util/logger.js';
import { IndexManager } from '../src/storage/index-manager.js';
import { Crawler } from '../src/crawler/crawler.js';

const USAGE = `OnSearch crawl local

Sobe um site de demonstração em 127.0.0.1, executa o crawler com segurança
liberada apenas para esse host e consulta o índice temporário. Não altera o
índice canônico do projeto.

Uso:
  npm run crawl:local
  node scripts/local-crawl.js --keep
`;

const keep = process.argv.includes('--keep');
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  process.stdout.write(USAGE);
  process.exit(0);
}

const pages = new Map([
  ['/', `<!doctype html>
    <html lang="pt-BR"><head><title>Estação de demonstração</title>
    <meta name="description" content="Página inicial do site local de demonstração do OnSearch.">
    </head><body>
    <h1>Estação de demonstração</h1>
    <p>Um site pequeno para verificar o rastreamento, a extração e o índice local.</p>
    <nav>
      <a href="/noticia">Notícia</a>
      <a href="/ciencia">Ciência</a>
      <a href="/bloqueada">Bloqueada pelo robots.txt</a>
      <a href="/oculta">Oculta por noindex</a>
    </nav>
    </body></html>`],
  ['/noticia', `<!doctype html>
    <html lang="pt-BR"><head><title>Notícia sobre astronomia</title>
    <meta name="description" content="Uma notícia de demonstração sobre observação do céu.">
    </head><body>
    <article><p>A equipe do observatório apresentou um novo mapa de estrelas e planetas.</p>
    <p>O trabalho combina imagens de telescópio com dados públicos de astronomia.</p></article>
    <img src="/imagens/saturno.jpg" alt="Saturno visto por um telescópio">
    <a href="/ciencia">Ciência</a>
    </body></html>`],
  ['/ciencia', `<!doctype html>
    <html lang="pt-BR"><head><title>Ciência no laboratório</title>
    <meta name="description" content="Experimentos de demonstração sobre clima e natureza.">
    </head><body>
    <p>O laboratório estuda clima, oceanos e biodiversidade com dados abertos.</p>
    <p>Pesquisadores da universidade publicaram os primeiros resultados.</p>
    <a href="/">Início</a>
    </body></html>`],
  ['/bloqueada', `<!doctype html><html><head><title>Não deveria ser rastreada</title></head>
    <body><p>Esta página está bloqueada pelo robots.txt.</p></body></html>`],
  ['/oculta', `<!doctype html><html><head><title>Não deveria ser indexada</title>
    <meta name="robots" content="noindex"></head>
    <body><p>Esta página tem noindex e não deve aparecer no índice.</p></body></html>`]
]);

const server = http.createServer((req, res) => {
  if (req.url === '/robots.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('User-agent: *\nDisallow: /bloqueada\n');
    return;
  }
  const page = pages.get(req.url);
  if (!page) {
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html><head><title>Não encontrado</title></head><body>404</body></html>');
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(page);
});

await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});

const origin = `http://127.0.0.1:${server.address().port}`;
const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'onsearch-local-crawl-'));
const config = loadConfig({
  paths: {
    indexDir: path.join(tempDir, 'index'),
    dataDir: path.join(tempDir, 'data')
  },
  crawler: {
    seeds: [`${origin}/`],
    maxDepth: 2,
    maxTotalPages: 20,
    maxPagesPerDomain: 20,
    concurrency: 3,
    perDomainConcurrency: 1,
    requestIntervalMs: 20,
    timeoutMs: 3000,
    flushIntervalMs: 100,
    flushEveryChanges: 8
  },
  security: { allowPrivateHosts: true }
});
const logger = createLogger('warn');
const manager = new IndexManager(config, logger, { writer: true });
const crawler = new Crawler(config, { logger, indexManager: manager });

try {
  await manager.init();
  process.stdout.write(`Crawler local em ${origin}\n`);
  const stats = await crawler.run({ seeds: config.crawler.seeds });
  process.stdout.write(
    `Concluído: ${stats.indexed} páginas indexadas, ${stats.images} imagens, ` +
    `${stats.robotsBlocked} bloqueio(s) por robots, ${stats.skippedNoindex} noindex, ` +
    `${stats.notFound} 404, ${stats.errors} erro(s).\n`
  );

  for (const [query, kind] of [['astronomia', 'sites'], ['saturno', 'imagens']]) {
    const result = kind === 'sites'
      ? manager.search.search(query, { limit: 5 })
      : manager.imageSearch.search(query, { limit: 5 });
    process.stdout.write(`\nConsulta "${query}" (${kind}): ${result.total} resultado(s) em ${result.tookMs.toFixed(2)} ms\n`);
    for (const item of result.results) {
      if (kind === 'sites') process.stdout.write(`- ${item.title} — ${item.url}\n`);
      else process.stdout.write(`- ${item.alt || '(sem alt)'} — ${item.imageUrl}\n`);
    }
  }

  await crawler.stop();
  await manager.close();
  if (keep) process.stdout.write(`\nDiretório temporário preservado: ${tempDir}\n`);
} finally {
  await manager.close().catch(() => {});
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
  if (!keep) await fs.rm(tempDir, { recursive: true, force: true });
}
