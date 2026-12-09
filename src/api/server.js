import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.webmanifest': 'application/manifest+json'
};

function applySecurityHeaders(res) {
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "img-src 'self' https: http: data:",
    "style-src 'self' https://fonts.googleapis.com",
    "script-src 'self'",
    "font-src 'self' https://fonts.gstatic.com",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'"
  ].join('; '));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('X-Frame-Options', 'DENY');
}

export function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

function sendApiError(res, status, code, message, extraHeaders = {}) {
  sendJson(res, status, { error: { code, message } }, extraHeaders);
}

function parseIntParam(value, fallback, name) {
  if (value === null || value === undefined || value === '') return fallback;
  if (!/^\d+$/.test(String(value))) throw new Error(`${name} deve ser um número inteiro positivo`);
  return Number(value);
}

function validateSearchParams(url, config) {
  const rawQuery = (url.searchParams.get('q') || '').trim();
  if (!rawQuery) throw Object.assign(new Error('informe q'), { status: 400, code: 'MISSING_QUERY' });
  if (rawQuery.length > 200) throw Object.assign(new Error('q deve ter no máximo 200 caracteres'), { status: 400, code: 'QUERY_TOO_LONG' });
  const limit = Math.min(config.search.maxLimit, Math.max(1, parseIntParam(url.searchParams.get('limit'), config.search.defaultLimit, 'limit')));
  const page = Math.max(1, parseIntParam(url.searchParams.get('page'), 1, 'page'));
  const offset = (page - 1) * limit;
  if (offset > config.search.maxOffset) {
    throw Object.assign(new Error(`paginação limitada a ${config.search.maxOffset} resultados`), { status: 400, code: 'PAGINATION_LIMIT' });
  }
  return { query: rawQuery, limit, page, offset };
}

class RateLimiter {
  constructor({ windowMs, max }) {
    this.windowMs = windowMs;
    this.max = max;
    this.buckets = new Map();
    this.lastCleanup = Date.now();
  }

  check(key) {
    const now = Date.now();
    if (now - this.lastCleanup > this.windowMs * 2 || this.buckets.size > 20_000) {
      for (const [bucketKey, bucket] of this.buckets) {
        if (bucket.resetAt <= now) this.buckets.delete(bucketKey);
      }
      this.lastCleanup = now;
    }
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + this.windowMs };
      this.buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > this.max) {
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
    }
    return { allowed: true };
  }
}

function cacheHeadersFor(filePath) {
  if (filePath.endsWith('.html')) return 'no-cache';
  if (filePath.endsWith('.woff2') || filePath.endsWith('.woff')) return 'public, max-age=31536000, immutable';
  return 'public, max-age=3600';
}

async function serveStatic(req, res, pathname, config, logger, publicRoot) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Requisição inválida');
    return;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Requisição inválida');
    return;
  }
  if (decoded === '/' || decoded === '') decoded = '/index.html';

  const candidate = path.resolve(publicRoot, `.${decoded}`);
  if (candidate !== publicRoot && !candidate.startsWith(`${publicRoot}${path.sep}`)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Acesso negado');
    return;
  }

  let stat;
  try {
    stat = await fsp.stat(candidate);
    if (!stat.isFile()) throw new Error('not a file');
    const realCandidate = await fsp.realpath(candidate);
    const realRoot = await fsp.realpath(publicRoot);
    if (!realCandidate.startsWith(`${realRoot}${path.sep}`) && realCandidate !== realRoot) throw new Error('outside root');
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Não encontrado');
    return;
  }

  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': cacheHeadersFor(candidate) });
    res.end();
    return;
  }

  const extension = path.extname(candidate).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[extension] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': cacheHeadersFor(candidate),
    ETag: etag,
    'Last-Modified': stat.mtime.toUTCString()
  });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(candidate);
  stream.on('error', (error) => {
    logger.error?.(`falha ao servir ${candidate}: ${error.message}`);
    res.destroy();
  });
  stream.pipe(res);
}

export function createRequestHandler({ config, indexManager, logger, startedAt = Date.now() }) {
  const limiter = new RateLimiter(config.server.apiRateLimit || { windowMs: 60_000, max: 240 });
  const publicRoot = config.paths.publicDir;
  const counters = { apiRequests: 0, searches: 0, imageSearches: 0 };

  return async function handle(req, res) {
    applySecurityHeaders(res);

    if (req.url && req.url.length > 4096) {
      sendApiError(res, 414, 'URI_TOO_LONG', 'URL da requisição muito longa');
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      sendApiError(res, 400, 'BAD_REQUEST', 'URL inválida');
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      sendApiError(res, 405, 'METHOD_NOT_ALLOWED', 'método não permitido');
      return;
    }

    const { pathname } = url;
    if (pathname.startsWith('/api/')) {
      counters.apiRequests += 1;
      const client = req.socket.remoteAddress || 'unknown';
      const limit = limiter.check(client);
      if (!limit.allowed) {
        sendApiError(res, 429, 'RATE_LIMITED', 'muitas requisições; tente novamente em instantes', {
          'Retry-After': String(limit.retryAfterSeconds)
        });
        return;
      }

      if (pathname === '/api/search' || pathname === '/api/images') {
        let params;
        try {
          params = validateSearchParams(url, config);
        } catch (error) {
          sendApiError(res, error.status || 400, error.code || 'BAD_REQUEST', error.message);
          return;
        }
        const engine = pathname === '/api/search' ? indexManager.search : indexManager.imageSearch;
        const result = engine.search(params.query, { limit: params.limit, offset: params.offset });
        const totalPages = result.total === 0 ? 0 : Math.ceil(result.total / params.limit);
        const response = {
          query: result.query,
          page: params.page,
          limit: params.limit,
          total: result.total,
          totalPages,
          hasMore: params.offset + result.results.length < result.total,
          terms: result.terms,
          results: result.results,
          tookMs: Math.round(result.tookMs * 100) / 100
        };
        if (pathname === '/api/search') counters.searches += 1;
        else counters.imageSearches += 1;
        sendJson(res, 200, response);
        return;
      }

      if (pathname === '/api/stats') {
        const stats = indexManager.getStats();
        const memory = process.memoryUsage();
        sendJson(res, 200, {
          name: config.project.name,
          version: config.project.version,
          ...stats,
          uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
          memoryMb: Math.round((memory.rss / 1024 / 1024) * 10) / 10,
          api: counters
        });
        return;
      }

      if (pathname === '/api/health') {
        const stats = indexManager.getStats();
        sendJson(res, 200, {
          status: 'ok',
          name: config.project.name,
          version: config.project.version,
          uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
          index: { documents: stats.documents, images: stats.images, lastIndexedAt: stats.lastIndexedAt }
        });
        return;
      }

      sendApiError(res, 404, 'NOT_FOUND', 'endpoint não encontrado');
      return;
    }

    try {
      await serveStatic(req, res, pathname, config, logger, publicRoot);
    } catch (error) {
      logger.error?.(`falha ao servir estático: ${error.message}`);
      if (!res.headersSent) sendApiError(res, 500, 'INTERNAL', 'erro interno');
      else res.destroy();
    }
  };
}

export function createOnSearchServer({ config, indexManager, logger }) {
  const startedAt = Date.now();
  const handler = createRequestHandler({ config, indexManager, logger, startedAt });
  const server = http.createServer((req, res) => {
    handler(req, res).catch((error) => {
      logger.error?.(`erro não tratado na requisição: ${error.stack || error.message}`);
      if (!res.headersSent) sendApiError(res, 500, 'INTERNAL', 'erro interno');
      else res.destroy();
    });
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  return server;
}
