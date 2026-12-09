#!/usr/bin/env node
import os from 'node:os';
import { loadConfig } from '../src/config/config.js';
import { createLogger } from '../src/util/logger.js';
import { SearchEngine } from '../src/search/engine.js';
import { ImageEngine } from '../src/images/engine.js';
import { IndexManager } from '../src/storage/index-manager.js';

const USAGE = `OnSearch benchmark

Mede construção de índice e latência de consultas reais no processo atual.

Uso:
  node scripts/benchmark.js [opções]

Opções:
  --docs <n>        Documentos sintéticos (padrão: 5000)
  --images <n>      Imagens sintéticas (padrão: 2000)
  --queries <n>     Consultas medidas (padrão: 500)
  --seed <n>        Semente do gerador determinístico (padrão: 42)
  --from-index      Usa o índice canônico atual em vez do corpus sintético
  --json            Saída em JSON
  --help            Mostra esta ajuda
`;

function parseArgs(argv) {
  const options = {
    docs: 5000,
    images: 2000,
    queries: 500,
    seed: 42,
    fromIndex: false,
    json: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--from-index') {
      options.fromIndex = true;
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    const match = /^--(docs|images|queries|seed)(?:=(.*))?$/.exec(arg);
    if (!match) throw new Error(`opção desconhecida: ${arg}`);
    const value = match[2] !== undefined ? match[2] : argv[++i];
    const number = Number(value);
    if (!Number.isInteger(number) || number < 1) throw new Error(`--${match[1]} precisa ser um inteiro positivo`);
    options[match[1]] = number;
  }
  return options;
}

const WORDS = [
  'astronomia', 'planeta', 'estrela', 'galáxia', 'telescópio', 'órbita', 'satélite',
  'programação', 'algoritmo', 'software', 'servidor', 'memória', 'processamento',
  'cidade', 'história', 'cultura', 'música', 'cinema', 'literatura', 'fotografia',
  'ciência', 'pesquisa', 'experimento', 'laboratório', 'universidade', 'estudante',
  'natureza', 'floresta', 'oceano', 'clima', 'temperatura', 'ecologia', 'biodiversidade',
  'economia', 'mercado', 'trabalho', 'educação', 'escola', 'saúde', 'medicina',
  'tecnologia', 'internet', 'dados', 'segurança', 'privacidade', 'protocolo', 'rede',
  'governo', 'política', 'direito', 'documento', 'notícia', 'jornal', 'entrevista',
  'arquitetura', 'engenharia', 'energia', 'transporte', 'mobilidade', 'agricultura',
  'alimento', 'receita', 'viagem', 'turismo', 'montanha', 'deserto', 'rio', 'praia',
  'esporte', 'corrida', 'futebol', 'treino', 'competição', 'equipe', 'resultado',
  'image', 'photo', 'gallery', 'landscape', 'portrait', 'macro', 'nature', 'street',
  'search', 'index', 'ranking', 'query', 'document', 'crawler', 'engine', 'result'
];

const DOMAINS = [
  'observatorio.test', 'jornal.test', 'laboratorio.test', 'universidade.test',
  'biblioteca.test', 'museu.test', 'revista.test', 'arquivo.test'
];

const SYLLABLES = [
  'al', 'an', 'ar', 'bel', 'bra', 'cal', 'cer', 'ci', 'cor', 'dan', 'de', 'dor',
  'el', 'en', 'er', 'es', 'fal', 'fer', 'ga', 'gra', 'gu', 'in', 'ior', 'is',
  'la', 'len', 'li', 'lor', 'lu', 'ma', 'men', 'mi', 'mor', 'nal', 'ne', 'ni',
  'no', 'or', 'pa', 'pel', 'per', 'po', 'ra', 'ral', 'ren', 'ri', 'ro', 'sa',
  'sel', 'sen', 'ser', 'si', 'sol', 'ta', 'tal', 'ten', 'ter', 'ti', 'tor',
  'tu', 'ul', 'va', 'vel', 'ver', 'vi', 'vo', 'za', 'zel', 'zo'
];

function mulberry32(seed) {
  let state = seed >>> 0;
  return function random() {
    state += 0x6D2B79F5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(random, list) {
  return list[Math.floor(random() * list.length)];
}

function capitalize(value) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function buildVocabulary(seed) {
  const random = mulberry32(seed ^ 0x85ebca6b);
  const vocabulary = [...new Set(WORDS)];
  const seen = new Set(vocabulary);
  while (vocabulary.length < 2500) {
    const parts = Array.from({ length: 2 + Math.floor(random() * 3) }, () => pick(random, SYLLABLES));
    const word = parts.join('');
    if (word.length < 5 || seen.has(word)) continue;
    seen.add(word);
    vocabulary.push(word);
  }
  return vocabulary;
}

function weightedPick(random, list) {
  const index = Math.min(list.length - 1, Math.floor(Math.pow(random(), 1.8) * list.length));
  return list[index];
}

function buildSyntheticCorpus(documentCount, imageCount, seed) {
  const random = mulberry32(seed);
  const vocabulary = buildVocabulary(seed);
  const common = vocabulary.slice(0, 600);
  const now = Date.now();
  const docs = [];
  const images = [];
  const titleTerms = new Set();

  for (let index = 0; index < documentCount; index += 1) {
    const domain = DOMAINS[index % DOMAINS.length];
    const words = [pick(random, common), pick(random, common), pick(random, common)];
    const title = `${capitalize(words[0])} ${words[1]} ${words[2]}`;
    for (const word of words) titleTerms.add(word);
    const descriptionWords = Array.from({ length: 14 }, () => weightedPick(random, common)).join(' ');
    const bodyWords = Array.from({ length: 90 }, () => weightedPick(random, vocabulary));
    const slug = words.map((word) => word.normalize('NFD').replace(/\p{M}/gu, '')).join('-');
    docs.push({
      url: `https://${domain}/artigo/${index + 1}-${slug}`,
      originalUrl: `https://${domain}/artigo/${index + 1}-${slug}`,
      title,
      description: `${capitalize(descriptionWords)}.`,
      content: `${capitalize(bodyWords.join(' '))}.`,
      domain,
      language: 'pt',
      indexedAt: new Date(now - (index % 30) * 86_400_000).toISOString(),
      httpStatus: 200,
      keywords: [],
      contentHash: `bench-${index}`,
      quality: 0.6 + random() * 0.35,
      depth: index % 3
    });
  }

  for (let index = 0; index < imageCount; index += 1) {
    const page = docs[index % docs.length];
    const altWords = Array.from({ length: 3 }, () => pick(random, WORDS));
    const fileName = altWords.join('-').normalize('NFD').replace(/\p{M}/gu, '');
    images.push({
      imageUrl: `https://${page.domain}/imagens/${index + 1}-${fileName}.jpg`,
      pageUrl: page.url,
      alt: capitalize(altWords.join(' ')),
      domain: page.domain,
      indexedAt: page.indexedAt
    });
  }

  return { docs, images, titleTerms: [...titleTerms] };
}

function nowIso() {
  return new Date().toISOString();
}

function percentile(sorted, fraction) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
  return sorted[index];
}

function summarize(timings, totals) {
  const sorted = [...timings].sort((a, b) => a - b);
  const sum = sorted.reduce((total, value) => total + value, 0);
  const results = totals.reduce((total, value) => total + value, 0);
  return {
    count: sorted.length,
    meanMs: sum / sorted.length,
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    p99Ms: percentile(sorted, 0.99),
    maxMs: sorted.at(-1) || 0,
    queriesPerSecond: sum > 0 ? (sorted.length / sum) * 1000 : 0,
    averageResults: totals.length > 0 ? results / totals.length : 0,
    emptyQueries: totals.filter((total) => total === 0).length
  };
}

function measureQueries(engine, queries, limit) {
  const timings = [];
  const totals = [];
  for (const query of queries) {
    const started = performance.now();
    const result = engine.search(query, { limit, offset: 0 });
    timings.push(performance.now() - started);
    totals.push(result.total);
  }
  return summarize(timings, totals);
}

function environment() {
  const cpus = os.cpus();
  return {
    measuredAt: nowIso(),
    node: process.version,
    platform: `${os.platform()} ${os.release()}`,
    arch: process.arch,
    cpu: cpus[0]?.model?.trim() || 'desconhecida',
    cores: cpus.length,
    totalMemoryMb: Math.round(os.totalmem() / 1024 / 1024),
    rssMb: Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10
  };
}

function formatNumber(value, digits = 2) {
  return new Intl.NumberFormat('pt-BR', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  }).format(value);
}

function formatInteger(value) {
  return new Intl.NumberFormat('pt-BR').format(value);
}

async function benchmarkSynthetic(options) {
  const corpusStarted = performance.now();
  const corpus = buildSyntheticCorpus(options.docs, options.images, options.seed);
  const corpusMs = performance.now() - corpusStarted;
  const config = loadConfig({});

  const siteBuildStarted = performance.now();
  const siteEngine = new SearchEngine(config.search, corpus.docs);
  siteEngine.buildFromDocs();
  const siteBuildMs = performance.now() - siteBuildStarted;

  const imageBuildStarted = performance.now();
  const imageEngine = new ImageEngine(config.search, corpus.images);
  imageEngine.buildFromImages();
  const imageBuildMs = performance.now() - imageBuildStarted;

  const random = mulberry32(options.seed ^ 0x9e3779b9);
  const siteQueries = Array.from({ length: options.queries }, () => {
    if (random() < 0.45) return pick(random, corpus.titleTerms);
    return `${pick(random, corpus.titleTerms)} ${pick(random, corpus.titleTerms)}`;
  });
  const imageQueries = Array.from({ length: options.queries }, () => pick(random, WORDS));

  for (let index = 0; index < Math.min(25, siteQueries.length); index += 1) {
    siteEngine.search(siteQueries[index], { limit: 10 });
    imageEngine.search(imageQueries[index], { limit: 12 });
  }

  const siteSearch = measureQueries(siteEngine, siteQueries, 10);
  const imageSearch = measureQueries(imageEngine, imageQueries, 12);
  const siteStats = siteEngine.getStats();
  const imageStats = imageEngine.getStats();

  return {
    mode: 'synthetic',
    environment: environment(),
    corpus: {
      seed: options.seed,
      documents: corpus.docs.length,
      images: corpus.images.length,
      generationMs: corpusMs
    },
    build: {
      sites: { documents: siteStats.documents, terms: siteStats.terms, domains: siteStats.domains, ms: siteBuildMs },
      images: { images: imageStats.images, domains: imageStats.domains, ms: imageBuildMs }
    },
    search: { ...siteSearch, limit: 10 },
    imageSearch: { ...imageSearch, limit: 12 },
    memoryAfterBuildMb: Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10
  };
}

function queriesFromVocabulary(engine, count, seed) {
  const random = mulberry32(seed);
  const terms = [...engine.index.postings.entries()]
    .filter(([term, posting]) => term.length >= 3 && posting.size > 1)
    .map(([term]) => term);
  if (terms.length === 0) return [];
  return Array.from({ length: count }, () => {
    if (random() < 0.5) return pick(random, terms);
    return `${pick(random, terms)} ${pick(random, terms)}`;
  });
}

async function benchmarkCanonical(options) {
  const config = loadConfig({});
  const logger = createLogger('warn');
  const manager = new IndexManager(config, logger, { writer: false });
  await manager.init();
  try {
    const stats = manager.getStats();
    if (stats.documents === 0) {
      throw new Error('o índice canônico está vazio; rode npm run crawler ou use o modo sintético');
    }
    const siteQueries = queriesFromVocabulary(manager.search, options.queries, options.seed);
    const imageQueries = queriesFromVocabulary(manager.imageSearch, options.queries, options.seed ^ 0x51ed270b);
    const siteSearch = siteQueries.length > 0 ? measureQueries(manager.search, siteQueries, 10) : summarize([], []);
    const imageSearch = imageQueries.length > 0 ? measureQueries(manager.imageSearch, imageQueries, 12) : summarize([], []);
    return {
      mode: 'canonical',
      environment: environment(),
      corpus: {
        documents: stats.documents,
        images: stats.images,
        domains: stats.domains,
        terms: stats.terms,
        lastIndexedAt: stats.lastIndexedAt
      },
      build: null,
      search: { ...siteSearch, limit: 10 },
      imageSearch: { ...imageSearch, limit: 12 },
      memoryAfterBuildMb: Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10
    };
  } finally {
    await manager.close();
  }
}

function printReport(report) {
  const env = report.environment;
  const lines = [];
  lines.push('OnSearch benchmark');
  lines.push(`Medido em ${env.measuredAt}`);
  lines.push(`Node ${env.node} · ${env.platform} · ${env.arch}`);
  lines.push(`CPU ${env.cpu} (${env.cores} núcleos) · RAM total ${formatNumber(env.totalMemoryMb / 1024, 1)} GB`);
  if (report.mode === 'synthetic') {
    lines.push(`Corpus sintético determinístico: ${formatInteger(report.corpus.documents)} sites, ${formatInteger(report.corpus.images)} imagens, semente ${report.corpus.seed}`);
    lines.push(`Geração do corpus: ${formatNumber(report.corpus.generationMs)} ms`);
    lines.push(`Construção do índice de sites: ${formatNumber(report.build.sites.ms)} ms (${formatInteger(report.build.sites.terms)} termos)`);
    lines.push(`Construção do índice de imagens: ${formatNumber(report.build.images.ms)} ms`);
  } else {
    lines.push(`Índice canônico: ${formatInteger(report.corpus.documents)} sites, ${formatInteger(report.corpus.images)} imagens, ${formatInteger(report.corpus.terms)} termos`);
    lines.push(`Última indexação: ${report.corpus.lastIndexedAt || 'nenhuma'}`);
  }
  lines.push('');
  for (const [label, data] of [['Consultas de sites', report.search], ['Consultas de imagens', report.imageSearch]]) {
    lines.push(`${label} (${formatInteger(data.count)} consultas, limite ${data.limit})`);
    if (data.count === 0) {
      lines.push('  sem termos consultáveis no índice');
      continue;
    }
    lines.push(`  média ${formatNumber(data.meanMs, 3)} ms · p50 ${formatNumber(data.p50Ms, 3)} ms · p95 ${formatNumber(data.p95Ms, 3)} ms · p99 ${formatNumber(data.p99Ms, 3)} ms`);
    lines.push(`  máxima ${formatNumber(data.maxMs, 3)} ms · ${formatNumber(data.queriesPerSecond, 0)} consultas/s · média de ${formatNumber(data.averageResults, 1)} resultados`);
    lines.push(`  consultas sem resultado: ${formatInteger(data.emptyQueries)}`);
  }
  lines.push('');
  lines.push(`RSS após a medição: ${formatNumber(report.memoryAfterBuildMb, 1)} MB`);
  process.stdout.write(`${lines.join('\n')}\n`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (options.fromIndex && options.queries < 1) throw new Error('--queries precisa ser positivo');
  const report = options.fromIndex
    ? await benchmarkCanonical(options)
    : await benchmarkSynthetic(options);
  if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else printReport(report);
  return 0;
}

main().then((code) => {
  process.exitCode = code;
}).catch((error) => {
  process.stderr.write(`benchmark: ${error.message}\n`);
  process.exitCode = 1;
});
