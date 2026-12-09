import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const packageJson = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));

export const SEEDS = [
  'https://www.gov.br/',
  'https://agenciabrasil.ebc.com.br/',
  'https://www12.senado.leg.br/noticias',
  'https://www.camara.leg.br/',
  'https://www.fiocruz.br/',
  'https://www.ipea.gov.br/',
  'https://www.ibge.gov.br/',
  'https://www.ufrgs.br/',
  'https://www.usp.br/',
  'https://www.unicamp.br/',
  'https://www.fapesp.br/',
  'https://pt.wikipedia.org/',
  'https://www.wikidata.org/',
  'https://www.britannica.com/',
  'https://plato.stanford.edu/',
  'https://developer.mozilla.org/',
  'https://nodejs.org/docs/latest/api/',
  'https://docs.github.com/',
  'https://www.rfc-editor.org/',
  'https://www.w3.org/',
  'https://web.dev/',
  'https://www.nasa.gov/',
  'https://www.esa.int/',
  'https://www.nature.com/',
  'https://arxiv.org/',
  'https://www.science.org/'
];

export const DEFAULTS = {
  project: {
    name: 'OnSearch',
    version: packageJson.version,
    repository: 'https://github.com/arthurg-santos/onsearch'
  },
  paths: {
    indexDir: 'index',
    dataDir: 'data',
    publicDir: 'public'
  },
  server: {
    host: '127.0.0.1',
    port: 3000,
    apiRateLimit: { windowMs: 60_000, max: 240 },
    bodyLimit: 2_048
  },
  search: {
    defaultLimit: 10,
    maxLimit: 50,
    maxOffset: 1000,
    k1: 1.2,
    b: 0.75,
    fieldBoosts: { title: 3.2, description: 1.7, body: 1, keywords: 1.6 },
    prefix: { enabled: true, minLength: 3, maxExpansions: 8, weight: 0.55 }
  },
  crawler: {
    seeds: SEEDS,
    userAgent: 'OnSearchBot/1.0 (+https://github.com/arthurg-santos/onsearch)',
    maxDepth: 3,
    maxPagesPerDomain: 60,
    maxTotalPages: 400,
    concurrency: 8,
    perDomainConcurrency: 1,
    requestIntervalMs: 1000,
    timeoutMs: 15_000,
    maxResponseBytes: 5 * 1024 * 1024,
    maxContentChars: 200_000,
    maxRedirects: 5,
    maxQueue: 20_000,
    maxUrlsPerPage: 150,
    maxImagesPerPage: 200,
    maxQueryParams: 6,
    maxPathDepth: 10,
    maxUrlLength: 2000,
    maxUrlsPerTemplate: 120,
    pageParamMax: 200,
    retry: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 30_000, maxRetryAfterMs: 300_000 },
    robotsTtlMs: 24 * 60 * 60 * 1000,
    robotsMaxBytes: 512 * 1024,
    allowDomains: [],
    blockDomains: [],
    requestAcceptLanguage: 'pt-BR,pt;q=0.9,en;q=0.7',
    flushIntervalMs: 20_000,
    flushEveryChanges: 60,
    journal: true,
    auxCache: true,
    backupIntervalMs: 5 * 60 * 1000,
    backupCount: 3,
    continuous: false,
    continuousDelayMs: 10 * 60 * 1000,
    recrawlAfterMs: 24 * 60 * 60 * 1000,
    logEvery: 25
  },
  security: {
    allowPrivateHosts: false,
    allowedPorts: [80, 443],
    maxHeaderBytes: 32 * 1024,
    blockHostnames: [
      'localhost',
      'localhost.localdomain',
      'metadata.google.internal',
      'instance-data',
      'metadata',
      'metadata.azure.com'
    ]
  }
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function deepMerge(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) return override;
  const out = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    out[key] = key in base ? deepMerge(base[key], value) : value;
  }
  return out;
}

function readJsonIfExists(filePath) {
  try {
    if (!fs.existsSync(filePath)) return {};
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new Error(`Falha ao ler ${filePath}: ${error.message}`);
  }
}

export function loadConfig(overrides = {}) {
  const configFile = overrides.configFile || path.join(projectRoot, 'config', 'local.json');
  const fromFile = readJsonIfExists(configFile);
  const merged = deepMerge(deepMerge(DEFAULTS, fromFile), overrides);
  delete merged.configFile;

  merged.projectRoot = projectRoot;
  merged.paths = {
    ...merged.paths,
    indexDir: path.resolve(projectRoot, merged.paths.indexDir),
    dataDir: path.resolve(projectRoot, merged.paths.dataDir),
    publicDir: path.resolve(projectRoot, merged.paths.publicDir)
  };

  if (process.env.ONSEARCH_HOST) merged.server.host = process.env.ONSEARCH_HOST;
  if (process.env.ONSEARCH_PORT) merged.server.port = Number(process.env.ONSEARCH_PORT);

  if (!Number.isInteger(merged.server.port) || merged.server.port < 0 || merged.server.port > 65535) {
    throw new Error('server.port inválido');
  }
  if (!Array.isArray(merged.crawler.seeds) || merged.crawler.seeds.length === 0) {
    throw new Error('crawler.seeds deve conter ao menos uma URL');
  }
  merged.crawler.seeds = merged.crawler.seeds.map((seed) => String(seed));
  merged.crawler.allowDomains = (merged.crawler.allowDomains || []).map((d) => String(d).toLowerCase());
  merged.crawler.blockDomains = (merged.crawler.blockDomains || []).map((d) => String(d).toLowerCase());

  return merged;
}
