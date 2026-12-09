import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeText,
  tokenize,
  tokenizeWithOffsets,
  termFrequency,
  parseQuery,
  detectLanguage,
  extractKeywords,
  makeSnippet,
  collapseWhitespace,
  synonymVariants,
  resultSummary
} from '../src/search/tokenizer.js';

test('normalizeText remove acentos e caixa', () => {
  assert.equal(normalizeText('Programação AÇÃO Café'), 'programacao acao cafe');
  assert.equal(normalizeText('Über Straße'), 'uber straße');
  assert.equal(normalizeText(''), '');
  assert.equal(normalizeText(null), '');
});

test('tokenize separa letras e números e preserva ordem', () => {
  assert.deepEqual(tokenize('Node.js 20 e café'), ['node.js', 'node', 'js', '.js', '20', 'e', 'cafe']);
  assert.deepEqual(tokenize('Ação, coração!'), ['acao', 'coracao']);
  assert.deepEqual(tokenize('um dois três', { limit: 2 }), ['um', 'dois']);
  assert.deepEqual(tokenize('o a de', { keepStopwords: false }), []);
});

test('tokenizeWithOffsets devolve posições no texto original', () => {
  const text = 'Olá, mundo!';
  const tokens = tokenizeWithOffsets(text);
  assert.deepEqual(tokens.map((token) => token.normalized), ['ola', 'mundo']);
  assert.equal(text.slice(tokens[0].start, tokens[0].start + tokens[0].raw.length), 'Olá');
});

test('termFrequency conta ocorrências normalizadas', () => {
  const frequencies = termFrequency(tokenize('Café café CAFE'));
  assert.equal(frequencies.get('cafe'), 3);
  assert.equal(frequencies.size, 1);
});

test('parseQuery remove stopwords quando há termos significativos', () => {
  const parsed = parseQuery('A programação de sistemas no Brasil');
  assert.deepEqual(parsed.terms, ['programacao', 'sistemas', 'brasil']);
  assert.deepEqual(parsed.phrases, []);
  assert.equal(parsed.raw, 'A programação de sistemas no Brasil');
});

test('parseQuery mantém stopwords quando a consulta só tem stopwords', () => {
  assert.deepEqual(parseQuery('a de o').terms, ['a', 'de', 'o']);
});

test('parseQuery extrai frases entre aspas e normaliza acentos', () => {
  const parsed = parseQuery('"motor de busca" programação');
  assert.deepEqual(parsed.phrases, ['motor de busca']);
  assert.deepEqual(parsed.terms, ['programacao']);
});

test('parseQuery remove termos duplicados', () => {
  const parsed = parseQuery(`${'x'.repeat(200)} busca busca`);
  assert.deepEqual(parsed.terms.filter((term) => term === 'busca'), ['busca']);
});

test('parseQuery limita a entrada a 300 caracteres', () => {
  const parsed = parseQuery('x'.repeat(400));
  assert.equal(parsed.raw.length, 300);
  assert.deepEqual(parsed.terms, []);
});

test('detectLanguage usa declaração e heurística', () => {
  assert.equal(detectLanguage('texto', 'pt-BR'), 'pt');
  assert.equal(detectLanguage('texto', 'en_US'), 'en');
  assert.equal(detectLanguage('the and of to in is that for with this are from', ''), 'en');
  assert.equal(detectLanguage('de da do que não uma para com dos das por são como', ''), 'pt');
  assert.equal(detectLanguage('a b c', ''), null);
});

test('extractKeywords ignora stopwords, números e termos curtos', () => {
  const keywords = extractKeywords('Programação programação de de 123 sistemas web', 5);
  assert.ok(keywords.includes('programacao'));
  assert.ok(keywords.includes('sistemas'));
  assert.ok(!keywords.includes('de'));
  assert.ok(!keywords.includes('123'));
});

test('makeSnippet encontra o termo sem acento e adiciona reticências', () => {
  const content = `${'texto '.repeat(80)}A programação assíncrona é útil. ${'fim '.repeat(80)}`;
  const snippet = makeSnippet({ content }, ['programacao'], 120);
  assert.ok(snippet.includes('programação'));
  assert.ok(snippet.startsWith('…'));
  assert.ok(snippet.endsWith('…'));
  assert.ok(snippet.length <= 125);
});

test('makeSnippet trunca conteúdo sem termo', () => {
  const content = 'palavra '.repeat(100);
  const snippet = makeSnippet({ content }, ['inexistente'], 50);
  assert.ok(snippet.length <= 51);
  assert.ok(snippet.endsWith('…'));
});

test('resultSummary usa description armazenada, nunca trecho do content', () => {
  const doc = {
    title: 'GOV.BR bate recorde com 300 milhões de documentos assinados em 2026',
    description: 'O GOV.BR bateu recorde de documentos assinados em 2026, com 300 milhões de assinaturas digitais.',
    content: `Menu Início Notícias Serviços Acessibilidade ${'navegação genérica '.repeat(30)}trecho qualquer no meio ${'texto '.repeat(30)}`
  };
  const summary = resultSummary(doc);
  assert.equal(summary, doc.description);
  assert.ok(!summary.includes('trecho qualquer'));
  assert.ok(!summary.includes('Menu'));
});

test('resultSummary com description vazia usa só o início controlado do content', () => {
  const content = `Começo do texto ${'palavra '.repeat(100)}trecho final distante`;
  const summary = resultSummary({ description: '', content });
  assert.ok(summary.startsWith('Começo do texto'));
  assert.ok(summary.endsWith('…'));
  assert.ok(summary.length <= 231);
  assert.ok(!summary.includes('trecho final distante'));
  assert.equal(resultSummary({ description: '', content: '' }), '');
  assert.equal(resultSummary({}), '');
});

test('collapseWhitespace normaliza espaços', () => {
  assert.equal(collapseWhitespace('  a \n\t b  '), 'a b');
});

test('tokenize preserva termos técnicos como token único', () => {
  assert.deepEqual(tokenize('Aprenda C++ e C#'), ['aprenda', 'c++', 'e', 'c#']);
  assert.deepEqual(tokenize('Use .NET e asp.net'), ['use', '.net', 'net', 'e', 'asp.net', 'asp', 'net', '.net']);
  assert.deepEqual(tokenize('Taxa de 13,75% ou 100%'), ['taxa', 'de', '13,75%', 'ou', '100%']);
  assert.deepEqual(tokenize('Versão 20.11.0 estável'), ['versao', '20.11.0', '20', '11', '0', 'estavel']);
});

test('tokenize com expandTechnicalParts=false mantém só o token composto', () => {
  assert.deepEqual(tokenize('Node.js C++', { expandTechnicalParts: false }), ['node.js', 'c++']);
});

test('parseQuery trata C++, C#, .NET, percentuais e versões como termos únicos', () => {
  assert.deepEqual(parseQuery('C++').terms, ['c++']);
  assert.deepEqual(parseQuery('C#').terms, ['c#']);
  assert.deepEqual(parseQuery('.NET').terms, ['.net']);
  assert.deepEqual(parseQuery('100%').terms, ['100%']);
  assert.deepEqual(parseQuery('Node.js 20.11').terms, ['node.js', '20.11']);
});

test('tokenizeWithOffsets expõe o token técnico completo', () => {
  const tokens = tokenizeWithOffsets('Aprenda C++ hoje');
  assert.ok(tokens.some((token) => token.normalized === 'c++'));
});

test('parseQuery aceita aspas tipográficas como frase', () => {
  const parsed = parseQuery('“taxa selic” hoje');
  assert.deepEqual(parsed.phrases, ['taxa selic']);
  assert.deepEqual(parsed.terms, ['hoje']);
});

test('synonymVariants expande sinônimos reais e não vizinhos distintos', () => {
  assert.ok(synonymVariants('felino').includes('gato'));
  assert.ok(synonymVariants('gato').includes('felino'));
  assert.ok(synonymVariants('cat').includes('gato'));
  assert.ok(!synonymVariants('gato').includes('cachorro'));
  assert.ok(!synonymVariants('gato').includes('tartaruga'));
  assert.deepEqual(synonymVariants('termoqualquerxyz'), []);
});

test('tokenize de asp.net contribui .net para casar consulta .NET', () => {
  assert.ok(tokenize('Guia ASP.NET completo').includes('.net'));
  assert.deepEqual(parseQuery('.NET').terms, ['.net']);
});
