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

test('frase entre aspas exige correspondência exata contígua', () => {
  const docs = [
    doc({ title: 'Motor de busca independente', content: 'Descrição.', url: 'https://a.test/frase', contentHash: 'f' }),
    doc({ title: 'Motor independente de busca', content: 'Descrição.', url: 'https://a.test/invertido', contentHash: 'i' })
  ];
  const engine = makeEngine(docs);
  const result = engine.search('"motor de busca"');
  assert.equal(result.total, 1);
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

test('homepage é rebaixada em relação a artigo específico', () => {
  const docs = [
    doc({ title: 'Portal de notícias', content: 'fotossíntese '.repeat(30), url: 'https://a.test/', contentHash: 'home' }),
    doc({ title: 'Fotossíntese nas plantas', content: 'A fotossíntese converte luz em energia química nas folhas.', url: 'https://a.test/ciencia/fotossintese', contentHash: 'art' })
  ];
  const engine = makeEngine(docs);
  const result = engine.search('fotossintese');
  assert.equal(result.results[0].url, 'https://a.test/ciencia/fotossintese');
});

test('página de seção de um segmento é rebaixada em relação a artigo', () => {
  const docs = [
    doc({ title: 'Ciência', content: 'termobárica '.repeat(20), url: 'https://a.test/ciencia', contentHash: 'sec' }),
    doc({ title: 'Pressão termobárica extrema', content: 'A pressão termobárica extrema muda materiais.', url: 'https://a.test/ciencia/pressao-termobarica', contentHash: 'art2' })
  ];
  const engine = makeEngine(docs);
  const result = engine.search('termobarica');
  assert.equal(result.results[0].url, 'https://a.test/ciencia/pressao-termobarica');
});

test('gate de cobertura exige os dois termos em consulta de dois termos', () => {
  const docs = [
    doc({ title: 'Machado em ação policial', content: 'machado machado machado machado', url: 'https://a.test/so-machado', contentHash: 'm1' }),
    doc({ title: 'Machado de Assis: o autor', content: 'Machado de Assis escreveu Dom Casmurro e Memorial de Aires.', url: 'https://a.test/autor', contentHash: 'm2' })
  ];
  const engine = makeEngine(docs);
  const result = engine.search('Machado de Assis');
  assert.equal(result.total, 1);
  assert.equal(result.results[0].url, 'https://a.test/autor');
});

test('proximidade premia termos adjacentes sobre termos espalhados', () => {
  const filler = 'texto de preenchimento neutro sobre outros assuntos '.repeat(30);
  const docs = [
    doc({ title: 'Documento sobre juros', content: `taxa selic ${filler}`, url: 'https://a.test/adjacente', contentHash: 'adj' }),
    doc({ title: 'Documento sobre juros', content: `taxa ${filler} selic fim`, url: 'https://a.test/espalhado', contentHash: 'esp' })
  ];
  const engine = makeEngine(docs);
  const result = engine.search('taxa selic');
  assert.equal(result.results[0].url, 'https://a.test/adjacente');
});

test('título e descrição pesam mais que corpo isolado', () => {
  const docs = [
    doc({
      title: 'Vacinação infantil no Brasil',
      description: 'Campanha de vacinação infantil amplia cobertura nacional.',
      content: 'Relatório geral sem detalhes específicos do tema desta página.',
      url: 'https://a.test/meta', contentHash: 'meta'
    }),
    doc({
      title: 'Informe semanal',
      description: 'Resumo de ocorrências da semana.',
      content: `${'vacinação infantil '.repeat(12)}${'outros temas variados. '.repeat(30)}`,
      url: 'https://a.test/corpo', contentHash: 'corpo2'
    })
  ];
  const engine = makeEngine(docs);
  const result = engine.search('vacinação infantil');
  assert.equal(result.results[0].url, 'https://a.test/meta');
});

test('frase exata só no corpo também é aceita; frase ausente retorna zero', () => {
  const docs = [
    doc({ title: 'Economia hoje', content: `Análise longa. ${'palavra neutra '.repeat(20)} O Copom manteve a taxa selic inalterada. Fim.`, url: 'https://a.test/corpo-frase', contentHash: 'cf' }),
    doc({ title: 'Taxa e Selic separados', content: 'taxa aqui. selic ali. nenhum dos dois juntos.', url: 'https://a.test/sem-frase', contentHash: 'sf' })
  ];
  const engine = makeEngine(docs);
  const found = engine.search('"taxa selic"');
  assert.equal(found.total, 1);
  assert.equal(found.results[0].url, 'https://a.test/corpo-frase');
  assert.equal(engine.search('"selic taxa"').total, 0);
});

test('prefixo não casa expansão longa (bolo não casa bolsonaro)', () => {
  const docs = [
    doc({ title: 'Bolsonaro anuncia medida', content: 'O presidente Bolsonaro anunciou nova medida econômica.', url: 'https://a.test/bolsonaro', contentHash: 'bol' }),
    doc({ title: 'Bolo de chocolate', content: 'Receita de bolo de chocolate com cobertura.', url: 'https://a.test/bolo', contentHash: 'bolo' })
  ];
  const engine = makeEngine(docs);
  const result = engine.search('bolo');
  assert.equal(result.total, 1);
  assert.equal(result.results[0].url, 'https://a.test/bolo');
});

test('busca por C++, C# e .NET não casa letra solta nem termos parciais', () => {
  const docs = [
    doc({ title: 'Curso de C++', content: 'Aprenda C++ com exercícios de ponteiros e templates.', url: 'https://a.test/cpp', contentHash: 'cpp' }),
    doc({ title: 'Curso de C#', content: 'Aprenda C# com .NET e exercícios práticos.', url: 'https://a.test/csharp', contentHash: 'cs' }),
    doc({ title: 'A letra C', content: 'A letra c aparece em muitos textos comuns.', url: 'https://a.test/letra', contentHash: 'letra' })
  ];
  const engine = makeEngine(docs);
  assert.deepEqual(engine.search('C++').results.map((item) => item.url), ['https://a.test/cpp']);
  assert.deepEqual(engine.search('C#').results.map((item) => item.url), ['https://a.test/csharp']);
  assert.deepEqual(engine.search('.NET').results.map((item) => item.url), ['https://a.test/csharp']);
});

test('percentual e versão de software casam como token único', () => {
  const docs = [
    doc({ title: 'Índice sobe 100%', content: 'O índice fechou em alta de 100% no mês.', url: 'https://a.test/pct', contentHash: 'pct' }),
    doc({ title: 'Cem pontos', content: 'O índice avançou 100 pontos no pregão.', url: 'https://a.test/pontos', contentHash: 'pontos' }),
    doc({ title: 'Node.js 20.11 lançado', content: 'Notas da versão 20.11 do Node.js com correções.', url: 'https://a.test/node2011', contentHash: 'n2011' }),
    doc({ title: 'Node e números', content: 'node 20 11 em lista separada de itens.', url: 'https://a.test/node-sep', contentHash: 'nsep' })
  ];
  const engine = makeEngine(docs);
  assert.deepEqual(engine.search('100%').results.map((item) => item.url), ['https://a.test/pct']);
  assert.deepEqual(engine.search('Node.js 20.11').results.map((item) => item.url), ['https://a.test/node2011']);
});

test('hub curto de manchetes sem o termo no título é rebaixado', () => {
  const docs = [
    doc({
      title: 'Especial do dia',
      description: 'Especial do dia',
      content: 'bolo receita bolo festa receita especial do dia bolo cobertura',
      keywords: ['bolo'],
      url: 'https://a.test/especial', contentHash: 'hub'
    }),
    doc({
      title: 'Receita de bolo caseiro',
      description: 'Aprenda uma receita de bolo caseiro simples e fofa.',
      content: 'Esta receita de bolo caseiro usa farinha, ovos, açúcar e fermento. O bolo fica macio e dourado no forno.',
      url: 'https://a.test/receita-bolo', contentHash: 'receita'
    })
  ];
  const engine = makeEngine(docs);
  const result = engine.search('receita de bolo');
  assert.equal(result.results[0].url, 'https://a.test/receita-bolo');
});

test('nome próprio exige termos próximos, não menções distantes', () => {
  const filler = 'notícia sobre ocorrências policiais na cidade durante a semana toda '.repeat(6);
  const docs = [
    doc({ title: 'Ocorrência policial', content: `machado foi citado no boletim. ${filler} assis aparece como testemunha no fim.`, url: 'https://a.test/distante', contentHash: 'dist' }),
    doc({ title: 'Machado de Assis', content: 'Machado de Assis é considerado o maior autor brasileiro.', url: 'https://a.test/autor-2', contentHash: 'autor2' })
  ];
  const engine = makeEngine(docs);
  const result = engine.search('Machado de Assis');
  assert.equal(result.total, 1);
  assert.equal(result.results[0].url, 'https://a.test/autor-2');
});

test('nome próprio sem nenhuma página próxima retorna zero, não falso positivo', () => {
  const filler = 'texto neutro de preenchimento sobre outros temas variados hoje '.repeat(8);
  const docs = [
    doc({ title: 'Menção distante', content: `marie assinou o documento. ${filler} curie consta na lista ao final.`, url: 'https://a.test/longe', contentHash: 'longe' })
  ];
  const engine = makeEngine(docs);
  assert.equal(engine.search('Marie Curie').total, 0);
});

test('consulta multi-termo sem página com todos os termos retorna zero', () => {
  const docs = [
    doc({ title: 'Só taxa', content: 'taxa taxa taxa', url: 'https://a.test/so-taxa', contentHash: 'st' }),
    doc({ title: 'Só selic', content: 'selic selic selic', url: 'https://a.test/so-selic', contentHash: 'ss' })
  ];
  const engine = makeEngine(docs);
  assert.equal(engine.search('taxa selic').total, 0);
});

test('termos espalhados no corpo não passam no gate de proximidade', () => {
  const filler = 'palavra neutra de preenchimento ocupa espaço no texto corrido aqui ';
  const docs = [
    doc({ title: 'Documento neutro', content: `constituicao ${filler.repeat(10)} brasileira apareceu longe no fim.`, url: 'https://a.test/espalhado2', contentHash: 'esp2' }),
    doc({ title: 'Documento neutro', content: 'A constituicao brasileira vigente data de 1988 e organiza o Estado.', url: 'https://a.test/junto', contentHash: 'junto' })
  ];
  const engine = makeEngine(docs);
  const result = engine.search('constituição brasileira');
  assert.equal(result.total, 1);
  assert.equal(result.results[0].url, 'https://a.test/junto');
});

test('aspas tipográficas exigem frase exata', () => {
  const docs = [
    doc({ title: 'Economia', content: 'O Copom manteve a taxa selic atual.', url: 'https://a.test/frase-curly', contentHash: 'fc' }),
    doc({ title: 'Economia', content: 'taxa de um lado. selic de outro lado.', url: 'https://a.test/sem-frase-curly', contentHash: 'sfc' })
  ];
  const engine = makeEngine(docs);
  const result = engine.search('“taxa selic”');
  assert.equal(result.total, 1);
  assert.equal(result.results[0].url, 'https://a.test/frase-curly');
});

test('consulta .NET encontra página de ASP.NET', () => {
  const docs = [
    doc({ title: 'Guia ASP.NET', content: 'Desenvolva aplicações com ASP.NET e C# passo a passo.', url: 'https://a.test/aspnet', contentHash: 'aspnet' }),
    doc({ title: 'Redes', content: 'O termo net aparece em outro contexto qualquer.', url: 'https://a.test/banner', contentHash: 'banner' })
  ];
  const engine = makeEngine(docs);
  assert.deepEqual(engine.search('.NET').results.map((item) => item.url), ['https://a.test/aspnet']);
});

test('imagem: nome próprio exige todos os termos próximos, não só um sobrenome', () => {
  const images = [
    {
      imageUrl: 'https://memoria.test/fotos/retrato-imperador.jpg',
      pageUrl: 'https://memoria.test/brasil/imperio',
      alt: 'Dom Pedro II em retrato oficial',
      pageTitle: 'Retrato de Dom Pedro II',
      domain: 'memoria.test',
      indexedAt: now
    },
    {
      imageUrl: 'https://memoria.test/fotos/pedro-evento.jpg',
      pageUrl: 'https://memoria.test/eventos',
      alt: 'Pedro em evento escolar',
      domain: 'memoria.test',
      indexedAt: now
    },
    {
      imageUrl: 'https://memoria.test/fotos/pedro-primeiro.jpg',
      pageUrl: 'https://memoria.test/brasil/reino',
      alt: 'Dom Pedro I',
      domain: 'memoria.test',
      indexedAt: now
    }
  ];
  const engine = new ImageEngine(config.search, images);
  engine.buildFromImages();
  const result = engine.search('Dom Pedro II');
  assert.equal(result.results[0].imageUrl, 'https://memoria.test/fotos/retrato-imperador.jpg');
  assert.ok(!result.results.some((item) => item.imageUrl.includes('pedro-evento')));
});

test('imagem: título da página de origem sustenta relevância com alt genérico', () => {
  const images = [
    {
      imageUrl: 'https://arquivo.test/img1.jpg',
      pageUrl: 'https://arquivo.test/acervo/imperio',
      alt: 'retrato antigo',
      pageTitle: 'Dom Pedro II, imperador do Brasil',
      domain: 'arquivo.test',
      indexedAt: now
    },
    {
      imageUrl: 'https://arquivo.test/img2.jpg',
      pageUrl: 'https://arquivo.test/acervo/visita',
      alt: 'imperador em museu',
      pageTitle: 'Visita escolar guiada',
      domain: 'arquivo.test',
      indexedAt: now
    }
  ];
  const engine = new ImageEngine(config.search, images);
  engine.buildFromImages();
  const result = engine.search('Dom Pedro II');
  assert.equal(result.total, 1);
  assert.equal(result.results[0].imageUrl, 'https://arquivo.test/img1.jpg');
});

test('imagem: contexto da página aproxima termos que o alt não tem', () => {
  const images = [
    {
      imageUrl: 'https://museu.test/quadro.jpg',
      pageUrl: 'https://museu.test/colecao',
      alt: 'quadro em moldura dourada',
      pageContext: 'A obra retrata Dom Pedro II aos sessenta anos, em trajes de gala, cercado pela corte.',
      domain: 'museu.test',
      indexedAt: now
    },
    {
      imageUrl: 'https://museu.test/paisagem.jpg',
      pageUrl: 'https://museu.test/paisagens',
      alt: 'paisagem com montanhas',
      pageContext: 'Montanhas e vales em uma paisagem serena ao entardecer.',
      domain: 'museu.test',
      indexedAt: now
    }
  ];
  const engine = new ImageEngine(config.search, images);
  engine.buildFromImages();
  const result = engine.search('Dom Pedro II');
  assert.deepEqual(result.results.map((item) => item.imageUrl), ['https://museu.test/quadro.jpg']);
});

test('imagem: proximidade e ordem no alt desempatam consulta multi-termo', () => {
  const images = [
    {
      imageUrl: 'https://a.test/gato-preto.jpg',
      pageUrl: 'https://a.test/fotos/1',
      alt: 'gato preto dormindo no sofá',
      domain: 'a.test',
      indexedAt: now
    },
    {
      imageUrl: 'https://a.test/gato-pelucia.jpg',
      pageUrl: 'https://a.test/fotos/2',
      alt: 'gato de pelúcia com pelo preto e branco e manchas',
      domain: 'a.test',
      indexedAt: now
    }
  ];
  const engine = new ImageEngine(config.search, images);
  engine.buildFromImages();
  const result = engine.search('gato preto');
  assert.equal(result.results[0].imageUrl, 'https://a.test/gato-preto.jpg');
});

test('imagem: logo genérico é penalizado mesmo com termos no alt', () => {
  const images = [
    {
      imageUrl: 'https://a.test/logo-gato-preto.png',
      pageUrl: 'https://a.test/marca',
      alt: 'gato preto logo gato preto marca registrada',
      domain: 'a.test',
      indexedAt: now
    },
    {
      imageUrl: 'https://a.test/foto-gato-preto.jpg',
      pageUrl: 'https://a.test/fotos/gato',
      alt: 'gato preto na janela',
      domain: 'a.test',
      indexedAt: now
    }
  ];
  const engine = new ImageEngine(config.search, images);
  engine.buildFromImages();
  const result = engine.search('gato preto');
  assert.equal(result.results[0].imageUrl, 'https://a.test/foto-gato-preto.jpg');
});

test('imagem: miniatura minúscula é penalizada em relação à foto normal', () => {
  const images = [
    {
      imageUrl: 'https://a.test/foto.jpg?w=40&h=40',
      pageUrl: 'https://a.test/pagina-thumb',
      alt: 'cachorro na praia',
      domain: 'a.test',
      indexedAt: now
    },
    {
      imageUrl: 'https://b.test/foto.jpg',
      pageUrl: 'https://b.test/pagina-grande',
      alt: 'cachorro na praia',
      domain: 'b.test',
      indexedAt: now
    }
  ];
  const engine = new ImageEngine(config.search, images);
  engine.buildFromImages();
  const result = engine.search('cachorro praia');
  assert.equal(result.results[0].imageUrl, 'https://b.test/foto.jpg');
});

test('imagem: variações da mesma foto em tamanhos diferentes deduplicam', () => {
  const images = [
    {
      imageUrl: 'https://a.test/fotos/gato.jpg?w=240',
      pageUrl: 'https://a.test/pagina-1',
      alt: 'gato preto',
      domain: 'a.test',
      indexedAt: now
    },
    {
      imageUrl: 'https://a.test/fotos/gato.jpg?w=1024',
      pageUrl: 'https://a.test/pagina-2',
      alt: 'gato preto',
      domain: 'a.test',
      indexedAt: now
    }
  ];
  const engine = new ImageEngine(config.search, images);
  engine.buildFromImages();
  assert.equal(engine.search('gato preto').total, 1);
});

test('imagem: sem alt perde para imagem com alt equivalente', () => {
  const images = [
    {
      imageUrl: 'https://a.test/gato-preto.jpg',
      pageUrl: 'https://a.test/galeria/gato-preto',
      alt: '',
      domain: 'a.test',
      indexedAt: now
    },
    {
      imageUrl: 'https://b.test/foto.jpg',
      pageUrl: 'https://b.test/galeria/foto-1',
      alt: 'gato preto dormindo',
      domain: 'b.test',
      indexedAt: now
    }
  ];
  const engine = new ImageEngine(config.search, images);
  engine.buildFromImages();
  const result = engine.search('gato preto');
  assert.equal(result.results[0].imageUrl, 'https://b.test/foto.jpg');
});

test('site: menção única incidental no corpo não sustenta resultado', () => {
  const docs = [
    doc({
      title: 'Animais domésticos: guia geral',
      description: 'Guia de cuidados com animais de estimação.',
      content: `${'texto corrido sobre tema variado e neutro para preencher. '.repeat(40)}mencionou gato uma vez só aqui no fim.`,
      url: 'https://a.test/incidental', contentHash: 'inc1'
    }),
    doc({
      title: 'Guia completo de gatos',
      description: 'Tudo sobre gatos domésticos.',
      content: 'gato gato gato. O gato doméstico dorme muito e o gato filhote brinca.',
      url: 'https://a.test/gatos', contentHash: 'gatos1'
    })
  ];
  const engine = makeEngine(docs);
  const result = engine.search('gato');
  assert.equal(result.total, 1);
  assert.equal(result.results[0].url, 'https://a.test/gatos');
});

test('site: sinônimo encontra documento sem a palavra exata', () => {
  const docs = [
    doc({
      title: 'Gatos domésticos',
      description: 'Cuidados com gatos em apartamento.',
      content: 'O gato doméstico dorme no sofá e o gato filhote brinca com novelos.',
      url: 'https://a.test/gato-doc', contentHash: 'gd1'
    }),
    doc({
      title: 'Cachorros dóceis',
      description: 'Raças de cachorro para apartamentos.',
      content: 'O cachorro passeia duas vezes ao dia com o tutor.',
      url: 'https://a.test/caes', contentHash: 'caes1'
    })
  ];
  const engine = makeEngine(docs);
  const bySynonym = engine.search('felino');
  assert.equal(bySynonym.results[0].url, 'https://a.test/gato-doc');
  const direct = engine.search('gato');
  assert.ok(!direct.results.some((item) => item.url === 'https://a.test/caes'));
});

test('imagem: consulta gato exclui cachorro, tartaruga e polvo de páginas relacionadas', () => {
  const images = [
    {
      imageUrl: 'https://pets.test/fotos/gato-preto-dormindo.jpg',
      pageUrl: 'https://pets.test/animais-domesticos',
      alt: 'gato preto dormindo no sofá',
      domain: 'pets.test',
      indexedAt: now
    },
    {
      imageUrl: 'https://pets.test/fotos/cachorro-brincando.jpg',
      pageUrl: 'https://pets.test/animais-domesticos',
      alt: 'cachorro brincando no parque',
      pageTitle: 'Gatos e cachorros: convivência',
      domain: 'pets.test',
      indexedAt: now
    },
    {
      imageUrl: 'https://pets.test/fotos/tartaruga-marinha.jpg',
      pageUrl: 'https://pets.test/animais/gatos-e-tartarugas',
      alt: 'tartaruga marinha nadando',
      domain: 'pets.test',
      indexedAt: now
    },
    {
      imageUrl: 'https://pets.test/fotos/polvo.jpg',
      pageUrl: 'https://pets.test/vida-marinha',
      alt: 'polvo colorido',
      pageDescription: 'artigo sobre gatos marinhos e outros animais',
      domain: 'pets.test',
      indexedAt: now
    }
  ];
  const engine = new ImageEngine(config.search, images);
  engine.buildFromImages();
  const result = engine.search('gato');
  assert.deepEqual(result.results.map((item) => item.imageUrl), ['https://pets.test/fotos/gato-preto-dormindo.jpg']);
});

test('imagem: sinônimo encontra imagem pelo alt', () => {
  const images = [
    {
      imageUrl: 'https://a.test/siames.jpg',
      pageUrl: 'https://a.test/felinos',
      alt: 'gato siamês de olhos azuis',
      domain: 'a.test',
      indexedAt: now
    },
    {
      imageUrl: 'https://a.test/rex.jpg',
      pageUrl: 'https://a.test/caes',
      alt: 'cachorro pastor alemão',
      domain: 'a.test',
      indexedAt: now
    }
  ];
  const engine = new ImageEngine(config.search, images);
  engine.buildFromImages();
  const result = engine.search('felino');
  assert.deepEqual(result.results.map((item) => item.imageUrl), ['https://a.test/siames.jpg']);
});

test('imagem: evidência só na página não é descartada sem alternativa direta', () => {
  const images = [
    {
      imageUrl: 'https://a.test/retrato.jpg',
      pageUrl: 'https://a.test/acervo',
      alt: 'retrato em moldura antiga',
      pageTitle: 'Gato siamês em retrato clássico',
      domain: 'a.test',
      indexedAt: now
    }
  ];
  const engine = new ImageEngine(config.search, images);
  engine.buildFromImages();
  const result = engine.search('gato');
  assert.equal(result.total, 1);
  assert.equal(result.results[0].imageUrl, 'https://a.test/retrato.jpg');
});

test('resultado exibe description armazenada, não trecho ancorado do content', () => {
  const docs = [
    doc({
      title: 'GOV.BR bate recorde de documentos assinados',
      description: 'Resumo oficial armazenado no índice sobre o recorde de documentos assinados.',
      content: `Menu navegação ${'item de menu '.repeat(20)} O recorde de documentos assinados foi anunciado hoje. ${'rodapé '.repeat(30)}`,
      url: 'https://a.test/govbr', contentHash: 'govbr'
    }),
    doc({
      title: 'Sem descrição cadastrada',
      description: '',
      content: `Início controlado do conteúdo ${'palavra neutra '.repeat(25)}marcação distante no fim`,
      url: 'https://a.test/sem-desc', contentHash: 'semdesc'
    })
  ];
  const engine = makeEngine(docs);
  const first = engine.search('documentos assinados');
  assert.equal(first.results[0].url, 'https://a.test/govbr');
  assert.equal(first.results[0].snippet, 'Resumo oficial armazenado no índice sobre o recorde de documentos assinados.');
  assert.equal(first.results[0].description, first.results[0].snippet);

  const second = engine.search('controlado');
  assert.equal(second.results[0].url, 'https://a.test/sem-desc');
  assert.ok(second.results[0].snippet.startsWith('Início controlado do conteúdo'));
  assert.ok(!second.results[0].snippet.includes('marcação distante'));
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
