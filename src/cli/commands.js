#!/usr/bin/env node
import { loadConfig } from '../config/config.js';
import { createLogger } from '../util/logger.js';
import { IndexManager } from '../storage/index-manager.js';
import { Crawler } from '../crawler/crawler.js';

const USAGE = `OnSearch

Uso:
  node src/cli/commands.js crawl [opções]
  node src/cli/commands.js rebuild
  node src/cli/commands.js stats [--json]

Opções do crawler:
  --seed <url>                    Semente adicional (repetível)
  --seeds <url1,url2>             Lista de sementes
  --depth <n>                     Profundidade máxima
  --max-pages <n>                 Máximo total de páginas
  --max-pages-per-domain <n>      Máximo de páginas por domínio
  --concurrency <n>               Concorrência global
  --per-domain-concurrency <n>    Concorrência por domínio
  --interval <ms>                 Intervalo entre requisições por domínio
  --timeout <ms>                  Timeout por requisição
  --max-bytes <n>                 Tamanho máximo de resposta em bytes
  --allow-domain <domínio>        Domínio permitido (repetível)
  --block-domain <domínio>        Domínio bloqueado (repetível)
  --continuous                    Executa ciclos contínuos
  --no-journal                    Desabilita o journal de recuperação
  --quiet                         Reduz o log
  --verbose                       Log de depuração
  --json                          Resumo final em JSON
`;

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    let name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    let value = eq === -1 ? undefined : arg.slice(eq + 1);
    const repeatable = new Set(['seed', 'allow-domain', 'block-domain']);
    if (value === undefined) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        value = next;
        i += 1;
      } else {
        value = true;
      }
    }
    if (repeatable.has(name)) {
      flags[name] = flags[name] || [];
      flags[name].push(value === true ? '' : value);
    } else {
      flags[name] = value;
    }
  }
  return { positionals, flags };
}

function intFlag(flags, name, fallback) {
  if (flags[name] === undefined) return fallback;
  const value = Number(flags[name]);
  if (!Number.isInteger(value) || value < 0) throw new Error(`--${name} precisa ser um número inteiro não negativo`);
  return value;
}

function buildConfig(flags) {
  const overrides = { crawler: {} };
  const seedFlags = [];
  if (Array.isArray(flags.seed)) seedFlags.push(...flags.seed.filter(Boolean));
  if (typeof flags.seeds === 'string') seedFlags.push(...flags.seeds.split(',').map((seed) => seed.trim()).filter(Boolean));
  if (seedFlags.length > 0) overrides.crawler.seeds = seedFlags;

  const mapping = {
    depth: 'maxDepth',
    'max-pages': 'maxTotalPages',
    'max-pages-per-domain': 'maxPagesPerDomain',
    concurrency: 'concurrency',
    'per-domain-concurrency': 'perDomainConcurrency',
    interval: 'requestIntervalMs',
    timeout: 'timeoutMs',
    'max-bytes': 'maxResponseBytes'
  };
  for (const [flag, key] of Object.entries(mapping)) {
    if (flags[flag] !== undefined) overrides.crawler[key] = intFlag(flags, flag);
  }

  if (Array.isArray(flags['allow-domain'])) overrides.crawler.allowDomains = flags['allow-domain'].filter(Boolean);
  if (Array.isArray(flags['block-domain'])) overrides.crawler.blockDomains = flags['block-domain'].filter(Boolean);
  if (flags.continuous) overrides.crawler.continuous = true;
  if (flags['no-journal']) overrides.crawler.journal = false;
  if (flags['no-aux']) overrides.crawler.auxCache = false;

  return loadConfig(overrides);
}

async function commandCrawl(flags) {
  const config = buildConfig(flags);
  const logger = createLogger(flags.verbose ? 'debug' : (flags.quiet ? 'warn' : 'info'));
  const indexManager = new IndexManager(config, logger, { writer: true });
  const crawler = new Crawler(config, { logger, indexManager });

  let stopping = false;
  const onSignal = () => {
    if (stopping) {
      logger.warn('segundo sinal recebido; encerrando imediatamente');
      process.exit(130);
    }
    stopping = true;
    logger.info('interrompendo após as requisições em andamento...');
    void crawler.stop();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    await indexManager.init();
    const seeds = config.crawler.seeds;
    const stats = await crawler.run({ seeds, continuous: config.crawler.continuous });
    crawler.close();
    await indexManager.close();

    if (flags.json) {
      process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`);
    } else {
      const seconds = (stats.durationMs / 1000).toFixed(1);
      process.stdout.write(
        `Crawl concluído em ${seconds}s\n` +
        `Páginas indexadas: ${stats.indexed}\n` +
        `Imagens: ${stats.images}\n` +
        `Requisições: ${stats.requests}\n` +
        `Retries: ${stats.retries}\n` +
        `Bloqueios por robots: ${stats.robotsBlocked}\n` +
        `Erros: ${stats.errors}\n` +
        `Armadilhas evitadas: ${Object.values(stats.traps).reduce((sum, value) => sum + value, 0)}\n`
      );
    }
    return 0;
  } catch (error) {
    logger.error(error.stack || error.message);
    crawler.close();
    await indexManager.close().catch(() => {});
    return 1;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}

async function commandRebuild(flags) {
  const config = buildConfig(flags);
  const logger = createLogger(flags.verbose ? 'debug' : 'info');
  const indexManager = new IndexManager(config, logger, { writer: false });
  try {
    await indexManager.init();
    const started = performance.now();
    const stats = await indexManager.rebuildAuxiliaryIndex();
    await indexManager.close();
    const took = (performance.now() - started).toFixed(1);
    process.stdout.write(
      `Índice auxiliar reconstruído em ${took}ms\n` +
      `Documentos: ${stats.documents}\n` +
      `Imagens: ${stats.images}\n` +
      `Termos: ${stats.terms}\n` +
      `Domínios: ${stats.domains}\n`
    );
    return 0;
  } catch (error) {
    logger.error(error.stack || error.message);
    await indexManager.close().catch(() => {});
    return 1;
  }
}

async function commandStats(flags) {
  const config = buildConfig(flags);
  const logger = createLogger(flags.verbose ? 'debug' : 'warn');
  const indexManager = new IndexManager(config, logger, { writer: false });
  try {
    await indexManager.init();
    const stats = indexManager.getStats();
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`);
    } else {
      process.stdout.write(
        `Documentos: ${stats.documents}\n` +
        `Imagens: ${stats.images}\n` +
        `Domínios: ${stats.domains}\n` +
        `Termos no índice: ${stats.terms}\n` +
        `Última indexação: ${stats.lastIndexedAt || 'nenhuma'}\n` +
        `Conteúdo médio: ${stats.averageContentLength} caracteres\n` +
        `Idiomas: ${Object.entries(stats.languages).map(([language, count]) => `${language} (${count})`).join(', ') || 'não identificados'}\n`
      );
    }
    await indexManager.close();
    return 0;
  } catch (error) {
    logger.error(error.stack || error.message);
    await indexManager.close().catch(() => {});
    return 1;
  }
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const command = positionals[0] || 'help';
  if (flags.help || command === 'help') {
    process.stdout.write(USAGE);
    return 0;
  }
  if (command === 'crawl') return commandCrawl(flags);
  if (command === 'rebuild' || command === 'index:rebuild') return commandRebuild(flags);
  if (command === 'stats') return commandStats(flags);
  process.stderr.write(`Comando desconhecido: ${command}\n\n${USAGE}`);
  return 1;
}

main().then((code) => {
  process.exitCode = code;
}).catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
