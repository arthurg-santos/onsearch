import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRobots,
  isPathAllowed,
  productToken,
  robotsPath,
  RobotsManager
} from '../src/crawler/robots.js';

function response(status, text = '', headers = {}) {
  return { status, headers, body: Buffer.from(text), finalUrl: '' };
}

class StubFetcher {
  constructor(responder) {
    this.responder = responder;
    this.calls = [];
  }

  async fetch(url, options) {
    this.calls.push({ url, options });
    return this.responder(url, options);
  }
}

test('productToken extrai o token do user-agent', () => {
  assert.equal(productToken('OnSearchBot/1.0 (+https://example.com)'), 'onsearchbot');
  assert.equal(productToken('*'), '*');
  assert.equal(productToken(''), '');
});

test('parseRobots combina grupos e respeita grupo específico', () => {
  const parsed = parseRobots(`
    User-agent: *
    Disallow: /privado
    Allow: /privado/publico
    Crawl-delay: 2

    User-agent: OnSearchBot
    Disallow: /bloqueado
  `, 'OnSearchBot/1.0');
  assert.equal(parsed.matched, true);
  assert.equal(parsed.crawlDelay, 0);
  assert.equal(isPathAllowed(parsed.rules, '/bloqueado'), false);
  assert.equal(isPathAllowed(parsed.rules, '/privado'), true);
});

test('parseRobots aplica regra mais longa e allow vence empate', () => {
  const parsed = parseRobots(`
    User-agent: *
    Disallow: /pasta
    Allow: /pasta/permitido
    Disallow: /*.pdf$
  `, 'OnSearchBot');
  assert.equal(isPathAllowed(parsed.rules, '/pasta/arquivo'), false);
  assert.equal(isPathAllowed(parsed.rules, '/pasta/permitido/arquivo'), true);
  assert.equal(isPathAllowed(parsed.rules, '/documento.pdf'), false);
  assert.equal(isPathAllowed(parsed.rules, '/documento.pdf?x=1'), true);
});

test('parseRobots aceita múltiplos user-agents no mesmo grupo', () => {
  const parsed = parseRobots(`
    User-agent: OutroBot
    User-agent: OnSearchBot
    Disallow: /x
  `, 'OnSearchBot');
  assert.equal(parsed.matched, true);
  assert.equal(isPathAllowed(parsed.rules, '/x'), false);
});

test('parseRobots trata disallow vazio como ausência de regra', () => {
  const parsed = parseRobots('User-agent: *\nDisallow:\n', 'OnSearchBot');
  assert.deepEqual(parsed.rules, []);
  assert.equal(isPathAllowed(parsed.rules, '/qualquer'), true);
});

test('robotsPath inclui caminho e query', () => {
  assert.equal(robotsPath('https://example.com/a/b?x=1'), '/a/b?x=1');
  assert.equal(robotsPath('https://example.com'), '/');
  assert.equal(robotsPath('invalida'), '/');
});

test('RobotsManager permite 404 e aplica 200', async () => {
  const fetcher = new StubFetcher((url) => {
    if (url.includes('permitido.test')) return response(404, 'not found');
    return response(200, 'User-agent: *\nDisallow: /x\nCrawl-delay: 1.5');
  });
  const manager = new RobotsManager({ fetcher, userAgent: 'OnSearchBot', ttlMs: 60_000 });
  const allowed = await manager.getForUrl('https://permitido.test/a');
  assert.equal(allowed.allowed, true);
  const blocked = await manager.getForUrl('https://exemplo.test/x');
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.crawlDelay, 1.5);
  assert.equal(fetcher.calls.length, 2);
});

test('RobotsManager bloqueia 500 sem cache e 429', async () => {
  const fetcher = new StubFetcher((url) => {
    if (url.includes('rate')) return response(429, 'slow down');
    return response(503, 'unavailable');
  });
  const manager = new RobotsManager({ fetcher, userAgent: 'OnSearchBot', ttlMs: 60_000 });
  assert.equal((await manager.getForUrl('https://erro.test/a')).allowed, false);
  assert.equal((await manager.getForUrl('https://rate.test/a')).allowed, false);
});

test('RobotsManager usa cache antigo quando o servidor falha', async () => {
  let mode = 'ok';
  const fetcher = new StubFetcher(() => {
    if (mode === 'ok') return response(200, 'User-agent: *\nDisallow: /bloqueado');
    return response(500, 'erro');
  });
  const manager = new RobotsManager({ fetcher, userAgent: 'OnSearchBot', ttlMs: 0, staleGraceMs: 60_000 });
  const first = await manager.getForUrl('https://exemplo.test/permitido');
  assert.equal(first.allowed, true);
  mode = 'fail';
  await new Promise((resolve) => setTimeout(resolve, 2));
  const second = await manager.getForUrl('https://exemplo.test/bloqueado');
  assert.equal(second.allowed, false);
  const callsAfterFail = fetcher.calls.length;
  const third = await manager.getForUrl('https://exemplo.test/permitido');
  assert.equal(third.allowed, true);
  assert.equal(fetcher.calls.length, callsAfterFail);
});

test('RobotsManager usa cache antigo quando a rede falha', async () => {
  let fail = false;
  const fetcher = new StubFetcher(() => {
    if (fail) throw new Error('rede indisponível');
    return response(200, 'User-agent: *\nAllow: /');
  });
  const manager = new RobotsManager({ fetcher, userAgent: 'OnSearchBot', ttlMs: 0, staleGraceMs: 60_000 });
  assert.equal((await manager.getForUrl('https://exemplo.test/a')).allowed, true);
  fail = true;
  await new Promise((resolve) => setTimeout(resolve, 2));
  assert.equal((await manager.getForUrl('https://exemplo.test/a')).allowed, true);
});

test('RobotsManager bloqueia quando não há cache e a rede falha', async () => {
  const fetcher = new StubFetcher(() => {
    throw new Error('sem rede');
  });
  const manager = new RobotsManager({ fetcher, userAgent: 'OnSearchBot', ttlMs: 60_000 });
  const result = await manager.getForUrl('https://exemplo.test/a');
  assert.equal(result.allowed, false);
  assert.equal(result.reason, 'robots-unavailable');
});

test('RobotsManager rejeita URL inválida e esquema não HTTP', async () => {
  const manager = new RobotsManager({ fetcher: new StubFetcher(() => response(200)), userAgent: 'OnSearchBot' });
  assert.equal((await manager.getForUrl('invalida')).allowed, false);
  assert.equal((await manager.getForUrl('ftp://example.com/a')).allowed, false);
});
