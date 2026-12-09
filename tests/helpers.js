import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config/config.js';

export const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {}
};

export async function makeTempDir(t, prefix = 'onsearch-test-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

export function makeConfig(dir, overrides = {}) {
  const paths = {
    indexDir: path.join(dir, 'index'),
    dataDir: path.join(dir, 'data'),
    publicDir: path.resolve('public'),
    ...(overrides.paths || {})
  };
  const crawler = {
    seeds: ['https://example.test/'],
    requestIntervalMs: 0,
    timeoutMs: 3000,
    flushIntervalMs: 50,
    flushEveryChanges: 4,
    retry: { maxAttempts: 1, baseDelayMs: 10, maxDelayMs: 50 },
    ...(overrides.crawler || {})
  };
  const security = {
    allowPrivateHosts: false,
    ...(overrides.security || {})
  };
  const server = {
    apiRateLimit: { windowMs: 60_000, max: 10_000 },
    ...(overrides.server || {})
  };
  return loadConfig({
    ...overrides,
    paths,
    crawler,
    security,
    server
  });
}

export async function startHttpServer(handler) {
  const server = http.createServer(handler);
  server.keepAliveTimeout = 250;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    server,
    port,
    origin: `http://127.0.0.1:${port}`,
    async close() {
      server.closeIdleConnections?.();
      await new Promise((resolve) => server.close(resolve));
      server.closeAllConnections?.();
    }
  };
}

export async function requestJson(origin, pathname, options = {}) {
  const response = await fetch(`${origin}${pathname}`, {
    ...options,
    headers: { Accept: 'application/json', ...(options.headers || {}) }
  });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { response, body, text };
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function sampleSite(overrides = {}) {
  const now = new Date().toISOString();
  const record = {
    url: 'https://exemplo.test/noticia',
    originalUrl: 'https://exemplo.test/noticia',
    title: 'Notícia de exemplo',
    description: 'Descrição de exemplo sobre programação',
    content: 'Conteúdo de exemplo sobre programação, astronomia e tecnologia.',
    language: 'pt',
    indexedAt: now,
    httpStatus: 200,
    keywords: [],
    contentHash: `hash-${Math.random().toString(16).slice(2)}`,
    quality: 0.8,
    depth: 0,
    publishedAt: null,
    contentType: 'text/html',
    ...overrides
  };
  return record;
}
