import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { Fetcher, isBlockedAddress } from '../src/crawler/fetcher.js';
import { makeTempDir, makeConfig, silentLogger, startHttpServer } from './helpers.js';

test('isBlockedAddress cobre faixas privadas e reservadas', () => {
  for (const address of [
    '0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254',
    '172.16.0.1', '192.168.1.1', '192.0.2.1', '198.18.0.1', '198.51.100.1',
    '203.0.113.1', '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'ff02::1',
    '2001:db8::1', '2002::1', '::ffff:127.0.0.1', 'invalido'
  ]) {
    assert.equal(isBlockedAddress(address), true, address);
  }
  for (const address of ['8.8.8.8', '1.1.1.1', '192.0.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
    assert.equal(isBlockedAddress(address), false, address);
  }
});

test('Fetcher bloqueia IP privado literal e hostnames reservados', async (t) => {
  const dir = await makeTempDir(t);
  const fetcher = new Fetcher(makeConfig(dir), silentLogger);
  for (const url of [
    'http://127.0.0.1/',
    'http://[::1]/',
    'http://10.0.0.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://0.0.0.0/'
  ]) {
    await assert.rejects(fetcher.fetch(url), (error) => error.code === 'SSRF_BLOCKED', url);
  }
  await assert.rejects(fetcher.fetch('http://localhost/'), (error) => error.code === 'SSRF_BLOCKED');
  await assert.rejects(fetcher.fetch('http://metadata.google.internal/'), (error) => error.code === 'SSRF_BLOCKED');
  await assert.rejects(fetcher.fetch('http://8.8.8.8:8080/'), (error) => error.code === 'BAD_PORT');
  fetcher.close();
});

test('Fetcher busca HTML, envia identification e descomprime gzip', async (t) => {
  const dir = await makeTempDir(t);
  const fixture = await startHttpServer((req, res) => {
    if (req.url === '/echo') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        url: req.url,
        host: req.headers.host,
        userAgent: req.headers['user-agent'],
        acceptEncoding: req.headers['accept-encoding']
      }));
      return;
    }
    if (req.url === '/gzip') {
      const body = zlib.gzipSync(Buffer.from('<html>compactado</html>'));
      res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' });
      res.end(body);
      return;
    }
    if (req.url === '/big') {
      const body = Buffer.alloc(4096, 0x61);
      res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': body.length });
      res.end(body);
      return;
    }
    if (req.url === '/retry') {
      res.writeHead(429, { 'Retry-After': '2' });
      res.end('later');
      return;
    }
    if (req.url === '/slow') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('devagar');
      }, 500);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  t.after(() => fixture.close());

  const config = makeConfig(dir, {
    security: { allowPrivateHosts: true, blockHostnames: [] },
    crawler: { timeoutMs: 1000, maxResponseBytes: 1024, maxRedirects: 3 }
  });
  const fetcher = new Fetcher(config, silentLogger);
  t.after(() => fetcher.close());

  const echo = await fetcher.fetch(`${fixture.origin}/echo`);
  assert.equal(echo.status, 200);
  const payload = JSON.parse(echo.body.toString('utf8'));
  assert.equal(payload.url, '/echo');
  assert.equal(payload.host, `127.0.0.1:${fixture.port}`);
  assert.equal(payload.userAgent, config.crawler.userAgent);
  assert.match(payload.acceptEncoding, /gzip/);

  const byHostname = await fetcher.fetch(`http://localhost:${fixture.port}/echo`);
  assert.equal(byHostname.status, 200);
  assert.equal(JSON.parse(byHostname.body.toString('utf8')).url, '/echo');

  const gzip = await fetcher.fetch(`${fixture.origin}/gzip`);
  assert.equal(gzip.body.toString('utf8'), '<html>compactado</html>');

  const big = await fetcher.fetch(`${fixture.origin}/big`).then(
    () => null,
    (error) => error
  );
  assert.equal(big?.code, 'BODY_TOO_LARGE');

  const retry = await fetcher.fetch(`${fixture.origin}/retry`);
  assert.equal(retry.status, 429);
  assert.equal(retry.retryAfterMs, 2000);

  const slow = await fetcher.fetch(`${fixture.origin}/slow`, { timeoutMs: 150 }).then(
    () => null,
    (error) => error
  );
  assert.equal(slow?.code, 'TIMEOUT');
});

test('Fetcher segue redirecionamentos, bloqueia loops e valida destinos', async (t) => {
  const dir = await makeTempDir(t);
  const fixture = await startHttpServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/final' });
      res.end();
      return;
    }
    if (req.url === '/loop') {
      res.writeHead(302, { Location: '/loop' });
      res.end();
      return;
    }
    if (req.url?.startsWith('/chain/')) {
      const remaining = Number(req.url.split('/').pop());
      if (remaining > 0) {
        res.writeHead(302, { Location: `/chain/${remaining - 1}` });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('fim');
      return;
    }
    if (req.url === '/private-redirect') {
      res.writeHead(302, { Location: `http://localhost:${fixture.port}/final` });
      res.end();
      return;
    }
    if (req.url === '/final') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('final');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => fixture.close());

  const config = makeConfig(dir, {
    security: { allowPrivateHosts: true },
    crawler: { maxRedirects: 3, timeoutMs: 1000 }
  });
  const fetcher = new Fetcher(config, silentLogger);
  t.after(() => fetcher.close());

  const redirected = await fetcher.fetch(`${fixture.origin}/redirect`);
  assert.equal(redirected.status, 200);
  assert.equal(redirected.finalUrl, `${fixture.origin}/final`);
  assert.equal(redirected.redirects, 1);
  assert.equal(redirected.body.toString('utf8'), 'final');

  const blocked = await fetcher.fetch(`${fixture.origin}/redirect`, {
    validateRedirect: async () => false
  }).then(() => null, (error) => error);
  assert.equal(blocked?.code, 'REDIRECT_BLOCKED');

  const loop = await fetcher.fetch(`${fixture.origin}/loop`).then(() => null, (error) => error);
  assert.equal(loop?.code, 'REDIRECT_LOOP');

  const chain = await fetcher.fetch(`${fixture.origin}/chain/10`).then(() => null, (error) => error);
  assert.equal(chain?.code, 'TOO_MANY_REDIRECTS');

  const privateRedirect = await fetcher.fetch(`${fixture.origin}/private-redirect`).then(
    () => null,
    (error) => error
  );
  assert.equal(privateRedirect?.code, 'SSRF_BLOCKED');
});
