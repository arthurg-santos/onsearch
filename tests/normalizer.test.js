import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeUrl,
  urlTemplate,
  analyzeUrl,
  domainOf,
  matchesDomain,
  domainAllowed,
  isHttpUrl
} from '../src/crawler/normalizer.js';

test('normalizeUrl canonicaliza caixa, porta, barra final e fragmento', () => {
  assert.equal(
    normalizeUrl('HTTPS://Example.COM:443/a//b/?utm_source=x&b=2&a=1#frag'),
    'https://example.com/a/b?a=1&b=2'
  );
  assert.equal(normalizeUrl('https://example.com/'), 'https://example.com/');
  assert.equal(normalizeUrl('http://example.com:80'), 'http://example.com/');
});

test('normalizeUrl remove parâmetros de rastreamento e sessão', () => {
  assert.equal(
    normalizeUrl('https://example.com/a?phpsessid=1&OSCSID=2&utm_source=z&fbclid=3&x=1'),
    'https://example.com/a?x=1'
  );
  assert.equal(normalizeUrl('https://example.com/a?page='), 'https://example.com/a');
});

test('normalizeUrl resolve URLs relativas e rejeita protocolos inválidos', () => {
  assert.equal(normalizeUrl('/a', 'https://example.com/base/'), 'https://example.com/a');
  assert.equal(normalizeUrl('ftp://example.com/a'), null);
  assert.equal(normalizeUrl('https://user:pass@example.com/'), null);
  assert.equal(normalizeUrl('não é url'), null);
});

test('analyzeUrl bloqueia armadilhas comuns', () => {
  assert.equal(analyzeUrl('https://example.com/a?page=2').allowed, true);
  assert.equal(analyzeUrl('https://example.com/a?page=9999').reason, 'pagination-trap');
  assert.equal(analyzeUrl('https://example.com/a?offset=999999').reason, 'pagination-trap');
  assert.equal(analyzeUrl('https://example.com/a/a/a').reason, 'repeated-path-segment');
  assert.equal(analyzeUrl(`https://example.com/${'a/'.repeat(12)}`).reason, 'path-too-deep');
  assert.equal(analyzeUrl('https://example.com/a?1=1&2=2&3=3&4=4&5=5&6=6&7=7').reason, 'too-many-query-params');
  assert.equal(analyzeUrl('https://example.com/arquivo.pdf').reason, 'non-html-extension');
  assert.equal(analyzeUrl('https://example.com/calendar/2026/12/08').reason, 'calendar-trap');
  assert.equal(analyzeUrl('https://example.com/a').allowed, true);
});

test('urlTemplate agrupa URLs por forma', () => {
  assert.equal(
    urlTemplate('https://example.com/2026/12/08/noticia/123/abcdef0123456789'),
    'example.com/:n/:n/:n/noticia/:n/:hash'
  );
  assert.equal(urlTemplate('https://example.com/produto/42?utm_source=x'), 'example.com/produto/:n');
  assert.equal(urlTemplate('https://example.com/Foo/Bar'), 'example.com/foo/bar');
});

test('domainOf normaliza host e ignora porta', () => {
  assert.equal(domainOf('https://WWW.Example.COM:8443/a'), 'www.example.com');
  assert.equal(domainOf('example.com'), 'example.com');
  assert.equal(domainOf(''), '');
});

test('matchesDomain aceita subdomínios e rejeita sufixos falsos', () => {
  assert.equal(matchesDomain('www.example.com', ['example.com']), true);
  assert.equal(matchesDomain('www.example.com', ['.example.com']), true);
  assert.equal(matchesDomain('www.example.com', ['*.example.com']), true);
  assert.equal(matchesDomain('badexample.com', ['example.com']), false);
  assert.equal(matchesDomain('qualquer.test', ['*']), true);
});

test('domainAllowed aplica bloqueio antes da permissão', () => {
  assert.equal(domainAllowed('example.com', { allowDomains: ['example.com'], blockDomains: [] }), true);
  assert.equal(domainAllowed('example.com', { allowDomains: ['example.com'], blockDomains: ['example.com'] }), false);
  assert.equal(domainAllowed('outro.test', { allowDomains: ['example.com'], blockDomains: [] }), false);
  assert.equal(domainAllowed('outro.test', { allowDomains: [], blockDomains: [] }), true);
});

test('isHttpUrl só aceita http e https', () => {
  assert.equal(isHttpUrl('https://example.com'), true);
  assert.equal(isHttpUrl('http://example.com'), true);
  assert.equal(isHttpUrl('javascript:alert(1)'), false);
  assert.equal(isHttpUrl('data:text/html,oi'), false);
});
