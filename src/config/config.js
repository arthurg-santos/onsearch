import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const packageJson = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));

export const SEEDS = [
  // Notícias
  'https://g1.globo.com/',
  'https://www.bbc.com/portuguese',
  'https://www.dw.com/pt-br/',
  'https://www.nexojornal.com.br/',
  'https://apublica.org/',
  'https://agenciabrasil.ebc.com.br/',
  'https://www.reuters.com/',
  'https://apnews.com/',
  'https://www.theguardian.com/',

  // Ciência e tecnologia
  'https://www.sciencedaily.com/',
  'https://phys.org/',
  'https://arstechnica.com/',
  'https://www.technologyreview.com/',
  'https://spectrum.ieee.org/',
  'https://techcrunch.com/',
  'https://www.nature.com/',
  'https://www.science.org/',
  'https://www.nasa.gov/',
  'https://www.esa.int/',
  'https://arxiv.org/',

  // Educação e conhecimento
  'https://pt.wikipedia.org/',
  'https://www.khanacademy.org/',
  'https://brasilescola.uol.com.br/',
  'https://mundoeducacao.uol.com.br/',
  'https://www.todamateria.com.br/',
  'https://openstax.org/',
  'https://ocw.mit.edu/',
  'https://www.britannica.com/',
  'https://plato.stanford.edu/',
  'https://www.gutenberg.org/',
  'https://www.wikidata.org/',

  // Programação e tecnologia
  'https://github.com/',
  'https://gitlab.com/',
  'https://stackoverflow.com/',
  'https://developer.mozilla.org/',
  'https://www.w3.org/',
  'https://web.dev/',
  'https://www.freecodecamp.org/',
  'https://dev.to/',
  'https://nodejs.org/',
  'https://nodejs.org/docs/latest/api/',
  'https://www.python.org/',
  'https://www.rust-lang.org/',
  'https://go.dev/',
  'https://wiki.archlinux.org/',
  'https://www.debian.org/doc/',
  'https://www.rfc-editor.org/',
  'https://docs.github.com/',

  // Cultura e entretenimento
  'https://www.imdb.com/',
  'https://www.rottentomatoes.com/',
  'https://letterboxd.com/',
  'https://www.themoviedb.org/',
  'https://www.si.edu/',
  'https://www.europeana.eu/',
  'https://artsandculture.google.com/',
  'https://museunacional.ufrj.br/',

  // Imagens
  'https://unsplash.com/',
  'https://www.pexels.com/',
  'https://commons.wikimedia.org/',
  'https://www.flickr.com/',
  'https://openverse.org/',
  'https://www.loc.gov/pictures/',

  // Governo e dados públicos
  'https://www.gov.br/',
  'https://dados.gov.br/',
  'https://portaldatransparencia.gov.br/',
  'https://www.ibge.gov.br/',
  'https://www.bcb.gov.br/',
  'https://www.gov.br/inpe/',
  'https://www.ipea.gov.br/',
  'https://www12.senado.leg.br/',
  'https://www12.senado.leg.br/noticias',
  'https://www.camara.leg.br/',
  'https://www.fiocruz.br/',
  'https://www.usp.br/',
  'https://www.unicamp.br/',
  'https://www.ufrgs.br/',
  'https://fapesp.br/',

  // Comunidades e blogs
  'https://medium.com/',
  'https://substack.com/',
  'https://hashnode.com/',
  'https://lobste.rs/',
  'https://www.reddit.com/',
  'https://wordpress.com/'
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
    fieldBoosts: { title: 4.2, description: 2.2, body: 1, keywords: 1.8 },
    prefix: { enabled: true, minLength: 3, maxExpansions: 8, weight: 0.55 },
    ranking: {
      homepagePenalty: 0.35,
      sectionPenalty: 0.55,
      genericTitlePenalty: 0.75,
      shortBodyPenalty: 0.45,
      titleCoverageBoost: 2.2,
      descriptionCoverageBoost: 0.9,
      proximityBoosts: { title: 2, description: 1, body: 0.6 },
      phraseBoosts: { title: 4, description: 2, body: 0.5 },
      nameProximityWindow: 10,
      proximityGateBase: 12,
      proximityGatePerTerm: 4,
      images: {
        fullCoverageBonus: 1.5,
        noAltPenalty: 0.55,
        shortAltPenalty: 0.75,
        genericPenalty: 0.45,
        tinyPenalty: 0.7,
        orderedBonus: 0.8,
        nameProximityWindow: 10,
        proximityGateBase: 12,
        proximityGatePerTerm: 4,
        proximityBoosts: { alt: 2.2, title: 1.8, description: 1, context: 0.8, page: 0.7, image: 0.6 }
      }
    }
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
