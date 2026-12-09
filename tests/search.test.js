import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config/config.js';
import { SearchEngine } from '../src/search/engine.js';
import { ImageEngine } from '../src/images/engine.js';

const config = loadConfig({});
const now = new Date().toISOString();

function doc(overrides) {
  return {
    url: 'https://a.test/pagina',
    originalUrl: 'https://a.test/pagina',
    title: 'Página',
    description: '',
    content: '',
    domain: 'a.test',
    language: 'pt',
    indexedAt: now,
    httpStatus: 200,
    keywords: [],
    contentHash: `hash-${Math.random()}`,
    quality: 0.7,
    ...overrides
  };
}

function makeEngine(docs) {
  const engine = new SearchEngine(config.search, docs);
  engine.buildFromDocs();
  return engine;
}

test('busca ignora acentos e caixa', () => {
  const docs = [
    doc({ title: 'Programação em JavaScript', content: 'Conteúdo sobre programação.', url: 'https://a.test/1', contentHash: '1' }),
    doc({ title: 'Culinária', content: 'Receitas de bolo.', url: 'https://a.test/2', contentHash: '2' })
  ];
  const engine = makeEngine(docs);
  const result = engine.search('PROGRAMACAO');
  assert.equal(result.total, 1);
  assert.equal(result.results[0].url, 'https://a.test/1');
});

test('busca por prefixo encontra termos maiores mesmo com correspondência exata', () => {
  const docs = [
    doc({ title: 'Node.js', content: 'Plataforma de execução.', url: 'https://a.test/node', contentHash: 'node' }),
    doc({ title: 'Nodejs avançado', content: 'Ambiente de servidor.', url: 'https://a.test/nodejs', contentHash: 'nodejs' }),
    doc({ title: 'Python', content: 'Linguagem de programação.', url: 'https://a.test/python', contentHash: 'python' })
  ];
  const engine = makeEngine(docs);
  const result = engine.search('node');
  assert.equal(result.total, 2);
  assert.deepEqual(new Set(result.results.map((item) => item.url)), new Set(['https://a.test/node', 'https://a.test/nodejs']));
});

test('título tem mais peso que corpo em empate de ocorrências', () => {
  const docs = [
    doc({ title: 'Astronomia', content: 'Texto genérico sobre ciência.', url: 'https://a.test/titulo', contentHash: 't' }),
    doc({ title: 'Ciência', content: 'Astronomia aparece apenas no corpo. Astronomia outra vez.', url: 'https://a.test/corpo', contentHash: 'c' })
  ];
  const engine = makeEngine(docs);
  const result = engine.search('astronomia');
  assert.equal(result.total, 2);
  assert.equal(result.results[0].url, 'https://a.test/titulo');
});

test('deduplica documentos com o mesmo contentHash', () => {
  const docs = [
    doc({ title: 'Cópia original', url: 'https://a.test/1', contentHash: 'igual' }),
    doc({ title: 'Cópia duplicada', url: 'https://a.test/2', contentHash: 'igual' }),
    doc({ title: 'Outro', url: 'https://a.test/3', contentHash: 'outro' })
  ];
  const engine = makeEngine(docs);
  assert.equal(engine.search('copia').total, 1);
});

test('frase entre aspas favorece correspondência exata no título', () => {
  const docs = [
    doc({ title: 'Motor de busca independente', content: 'Descrição.', url: 'https://a.test/frase', contentHash: 'f' }),
    doc({ title: 'Motor independente de busca', content: 'Descrição.', url: 'https://a.test/invertido', contentHash: 'i' })
  ];
  const engine = makeEngine(docs);
  const result = engine.search('"motor de busca"');
  assert.equal(result.total, 2);
  assert.equal(result.results[0].url, 'https://a.test/frase');
});

test('paginação devolve páginas sem sobreposição', () => {
  const docs = Array.from({ length: 5 }, (_, index) => doc({
    title: `Documento comum ${index}`,
    content: 'Termo comum repetido.',
    url: `https://a.test/${index}`,
    contentHash: `p${index}`
  }));
  const engine = makeEngine(docs);
  const first = engine.search('comum', { limit: 2, offset: 0 });
  const second = engine.search('comum', { limit: 2, offset: 2 });
  assert.equal(first.total, 5);
  assert.equal(first.results.length, 2);
  assert.equal(second.results.length, 2);
  const urls = new Set([...first.results, ...second.results].map((item) => item.url));
  assert.equal(urls.size, 4);
});

test('consulta vazia e sem correspondência devolvem total zero', () => {
  const engine = makeEngine([doc({ title: 'Algo', contentHash: 'x' })]);
  assert.equal(engine.search('').total, 0);
  assert.equal(engine.search('inexistente').total, 0);
  assert.equal(engine.search('inexistente').terms[0].term, 'inexistente');
});

test('índice aceita atualização e remoção incrementais', () => {
  const docs = [doc({ title: 'Primeiro', content: 'termo alfa', url: 'https://a.test/1', contentHash: '1' })];
  const engine = makeEngine(docs);
  assert.equal(engine.search('alfa').total, 1);

  engine.setDocument(1, doc({ title: 'Segundo', content: 'termo beta', url: 'https://a.test/2', contentHash: '2' }));
  assert.equal(engine.search('beta').total, 1);
  assert.equal(engine.search('alfa').total, 1);

  engine.replaceDocument(0, doc({ title: 'Primeiro atualizado', content: 'termo gama', url: 'https://a.test/1', contentHash: '3' }));
  assert.equal(engine.search('alfa').total, 0);
  assert.equal(engine.search('gama').total, 1);

  assert.equal(engine.removeDocument(1), true);
  assert.equal(engine.search('beta').total, 0);
  assert.deepEqual(engine.getStats(), { documents: 1, terms: 4, domains: 1 });
});

test('estado do índice pode ser salvo e recarregado', () => {
  const docs = [
    doc({ title: 'Cache de busca', content: 'conteúdo persistente', url: 'https://a.test/1', contentHash: '1' }),
    doc({ title: 'Outro documento', content: 'mais conteúdo', url: 'https://b.test/2', contentHash: '2' })
  ];
  const engine = makeEngine(docs);
  const state = engine.toState();
  const restored = new SearchEngine(config.search, docs);
  restored.loadState(state);
  assert.equal(restored.search('persistente').total, 1);
  assert.deepEqual(restored.getStats(), engine.getStats());
  assert.equal(restored.stateLoaded, true);
});

test('cache de busca rejeita estado desatualizado', () => {
  const docs = [doc({ title: 'Original', content: 'x', contentHash: '1' })];
  const engine = makeEngine(docs);
  const state = engine.toState();
  docs[0] = { ...docs[0], indexedAt: new Date(Date.now() + 1000).toISOString() };
  const restored = new SearchEngine(config.search, docs);
  assert.throws(() => restored.loadState(state), /desatualizado|não corresponde/);
});

test('busca de imagens usa alt, página, domínio e URL da imagem', () => {
  const images = [
    {
      imageUrl: 'https://a.test/fotos/cachorro-correndo.jpg',
      pageUrl: 'https://a.test/animais',
      alt: 'Cachorro correndo no parque',
      domain: 'a.test',
      indexedAt: now
    },
    {
      imageUrl: 'https://b.test/galeria/gato.jpg',
      pageUrl: 'https://b.test/galeria/gatos',
      alt: '',
      domain: 'b.test',
      indexedAt: now
    },
    {
      imageUrl: 'https://observatorio.test/astronomia/planeta.jpg',
      pageUrl: 'https://observatorio.test/ciencia',
      alt: 'Planeta Saturno',
      domain: 'observatorio.test',
      indexedAt: now
    }
  ];
  const engine = new ImageEngine(config.search, images);
  engine.buildFromImages();

  const byAlt = engine.search('cachorro');
  assert.equal(byAlt.total, 1);
  assert.equal(byAlt.results[0].alt, 'Cachorro correndo no parque');

  const byPath = engine.search('galeria');
  assert.equal(byPath.total, 1);
  assert.equal(byPath.results[0].alt, '');

  const byDomain = engine.search('observatorio');
  assert.equal(byDomain.total, 1);
  assert.equal(byDomain.results[0].domain, 'observatorio.test');

  const byFile = engine.search('astronomia');
  assert.equal(byFile.total, 1);
  assert.equal(byFile.results[0].imageUrl, 'https://observatorio.test/astronomia/planeta.jpg');
});

test('busca de imagens deduplica URLs e pagina resultados', () => {
  const images = Array.from({ length: 5 }, (_, index) => ({
    imageUrl: `https://a.test/${index}.jpg`,
    pageUrl: `https://a.test/pagina-${index}`,
    alt: 'imagem de teste',
    domain: 'a.test',
    indexedAt: now
  }));
  images.push({ ...images[0], pageUrl: 'https://a.test/outra' });
  const engine = new ImageEngine(config.search, images);
  engine.buildFromImages();
  const first = engine.search('imagem', { limit: 2, offset: 0 });
  const second = engine.search('imagem', { limit: 2, offset: 2 });
  assert.equal(first.total, 5);
  assert.equal(first.results.length, 2);
  assert.equal(second.results.length, 2);
  assert.equal(new Set([...first.results, ...second.results].map((item) => item.imageUrl)).size, 4);
});

test('estado de imagens pode ser salvo e recarregado', () => {
  const images = [{
    imageUrl: 'https://a.test/foo.jpg',
    pageUrl: 'https://a.test/foo',
    alt: 'Foo',
    domain: 'a.test',
    indexedAt: now
  }];
  const engine = new ImageEngine(config.search, images);
  engine.buildFromImages();
  const state = engine.toState();
  const restored = new ImageEngine(config.search, images);
  restored.loadState(state);
  assert.equal(restored.search('foo').total, 1);
});
