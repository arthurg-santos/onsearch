import { loadConfig } from './config/config.js';
import { createLogger } from './util/logger.js';
import { IndexManager } from './storage/index-manager.js';
import { createOnSearchServer } from './api/server.js';

const config = loadConfig();
const logger = createLogger();
const indexManager = new IndexManager(config, logger, { writer: false });
let server = null;
let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`${signal} recebido; encerrando`);
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await indexManager.close();
  process.exit(0);
}

try {
  await indexManager.init();
  server = createOnSearchServer({ config, indexManager, logger });
  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') logger.error(`porta ${config.server.port} já está em uso`);
    else logger.error(error.stack || error.message);
    process.exitCode = 1;
    void shutdown('erro');
  });
  server.listen(config.server.port, config.server.host, () => {
    const stats = indexManager.getStats();
    const host = config.server.host === '0.0.0.0' ? '127.0.0.1' : config.server.host;
    logger.info(`OnSearch disponível em http://${host}:${config.server.port}`);
    logger.info(`${stats.documents} documentos, ${stats.images} imagens, ${stats.terms} termos`);
  });
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
} catch (error) {
  logger.error(error.stack || error.message);
  await indexManager.close().catch(() => {});
  process.exitCode = 1;
}
