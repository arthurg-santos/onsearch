import test from 'node:test';
import assert from 'node:assert/strict';
import { extractPage, decodeHtml } from '../src/crawler/extractor.js';

test('extractPage lê título, descrição, canonical, idioma e data', () => {
  const html = `<!doctype html>
    <html lang="pt-BR">
      <head>
        <title>Notícia &amp; Análise</title>
        <base href="https://example.com/base/">
        <meta name="description" content="Descrição &quot;teste&quot; com acentos.">
        <meta name="keywords" content="Programação, Node.js">
        <meta name="robots" content="noindex, nofollow">
        <meta property="article:published_time" content="2026-01-02T03:04:05Z">
        <link rel="canonical" href="canonica">
      </head>
      <body><p>Conteúdo.</p></body>
    </html>`;
  const page = extractPage(html, 'https://example.com/artigo');
  assert.equal(page.baseUrl, 'https://example.com/base/');
  assert.equal(page.title, 'Notícia & Análise');
  assert.equal(page.description, 'Descrição "teste" com acentos.');
  assert.equal(page.canonicalUrl, 'https://example.com/base/canonica');
  assert.equal(page.language, 'pt');
  assert.equal(page.publishedAt, '2026-01-02T03:04:05.000Z');
  assert.equal(page.robots.noindex, true);
  assert.equal(page.robots.nofollow, true);
  assert.ok(page.keywords.includes('programacao'));
  assert.ok(page.keywords.includes('node'));
});

test('extractPage interpreta a diretiva robots none', () => {
  const page = extractPage(
    '<html><head><title>X</title><meta name="robots" content="none"></head><body>texto</body></html>',
    'https://example.com/'
  );
  assert.equal(page.robots.noindex, true);
  assert.equal(page.robots.nofollow, true);
});

test('extractPage extrai links resolvidos, deduplicados e nofollow', () => {
  const html = `<html><body>
    <a href="pagina">Relativo</a>
    <a href="/absoluto">Absoluto</a>
    <a href="https://outro.test/x" rel="nofollow">Externo</a>
    <a href="mailto:teste@example.com">Email</a>
    <a href="/absoluto#fragmento">Duplicado</a>
  </body></html>`;
  const page = extractPage(html, 'https://example.com/base/');
  assert.deepEqual(page.links.map((link) => link.url), [
    'https://example.com/base/pagina',
    'https://example.com/absoluto',
    'https://outro.test/x'
  ]);
  assert.equal(page.links[0].nofollow, false);
  assert.equal(page.links[2].nofollow, true);
});

test('extractPage ignora atributos malformados sem entrar em laço', () => {
  const html = '<html><body><div / foo="bar" =baz><a href="/ok">OK</a></div></body></html>';
  const page = extractPage(html, 'https://example.com/');
  assert.deepEqual(page.links.map((link) => link.url), ['https://example.com/ok']);
  assert.ok(page.content.includes('OK'));
});

test('extractPage escolhe imagens reais e ignora placeholders e ícones', () => {
  const html = `<html><body>
    <img src="/img/a.jpg" alt="Primeira">
    <img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP" data-src="/img/lazy.jpg" alt="">
    <img src="/img/spacer.gif" data-original="/img/real.jpg" alt="Real">
    <img srcset="/img/small.jpg 1x, /img/large.jpg 2x" alt="Srcset">
    <img src="/img/icon.png" alt="Ícone">
    <img src="/img/icone.svg" alt="Vetor">
    <img src="/img/tiny.jpg" width="16" height="16" alt="Pequena">
    <img src="/img/a.jpg" alt="Duplicada">
    <img src="/img/sem-alt.jpg">
  </body></html>`;
  const page = extractPage(html, 'https://example.com/noticia');
  const urls = page.images.map((image) => image.imageUrl);
  assert.deepEqual(urls, [
    'https://example.com/img/a.jpg',
    'https://example.com/img/lazy.jpg',
    'https://example.com/img/real.jpg',
    'https://example.com/img/small.jpg',
    'https://example.com/img/sem-alt.jpg'
  ]);
  assert.equal(page.images[0].alt, 'Primeira');
  assert.equal(page.images[1].alt, '');
  assert.equal(page.images[4].alt, '');
  assert.ok(page.images.every((image) => image.domain === 'example.com'));
});

test('extractPage remove scripts e estilos do conteúdo', () => {
  const html = `<html><body>
    <script>alert('não deve aparecer')</script>
    <style>.x { color: red; }</style>
    <main><p>Conteúdo principal sobre astronomia.</p></main>
    <noscript>fallback</noscript>
  </body></html>`;
  const page = extractPage(html, 'https://example.com/');
  assert.ok(page.content.includes('Conteúdo principal sobre astronomia'));
  assert.ok(!page.content.includes('alert'));
  assert.ok(!page.content.includes('color'));
  assert.ok(!page.content.includes('fallback'));
});

test('extractPage usa fallback de descrição a partir do conteúdo', () => {
  const text = 'Uma frase longa sobre programação e tecnologia que serve de resumo para a página. '.repeat(4);
  const page = extractPage(`<html><body><p>${text}</p></body></html>`, 'https://example.com/');
  assert.ok(page.description.length > 0);
  assert.ok(page.description.length <= 500);
  assert.ok(page.description.startsWith('Uma frase longa'));
});

test('extractPage respeita limites de conteúdo', () => {
  const page = extractPage(`<html><body><p>${'palavra '.repeat(1000)}</p></body></html>`, 'https://example.com/', {
    maxContentChars: 200
  });
  assert.ok(page.content.length <= 200);
});

test('decodeHtml usa charset do cabeçalho', () => {
  const buffer = Buffer.from([0x63, 0x61, 0x66, 0xe9]);
  assert.equal(decodeHtml(buffer, 'text/html; charset=windows-1252'), 'café');
});

test('decodeHtml usa meta charset quando o cabeçalho não informa', () => {
  const html = '<html><head><meta charset="windows-1252"></head><body>café</body></html>';
  const buffer = Buffer.from(html, 'latin1');
  const decoded = decodeHtml(buffer, 'text/html');
  assert.ok(decoded.includes('café'));
});

test('decodeHtml cai para UTF-8 em charset desconhecido', () => {
  const buffer = Buffer.from('conteúdo em utf-8', 'utf8');
  assert.equal(decodeHtml(buffer, 'text/html; charset=charset-inexistente'), 'conteúdo em utf-8');
});
