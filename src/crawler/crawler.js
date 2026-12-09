import crypto from 'node:crypto';
import { Fetcher, FetchError } from './fetcher.js';
import { RobotsManager } from './robots.js';
import { MinHeap } from './queue.js';
import { DomainScheduler } from './scheduler.js';
import { extractPage, decodeHtml } from './extractor.js';
import {
  normalizeUrl,
  domainOf,
  domainAllowed,
  analyzeUrl,
  urlTemplate
} from './normalizer.js';
import { normalizeText } from '../search/tokenizer.js';
import { computeQuality } from '../search/ranking.js';

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const RETRYABLE_ERRORS = new Set(['TIMEOUT', 'NETWORK_ERROR', 'HTTP_ERROR']);

function headerValue(headers, name) {
  const value = headers?.[name];
  if (Array.isArray(value)) return value.join(', ');
  return value || '';
}

function htmlContentType(headers, body) {
  const contentType = headerValue(headers, 'content-type').split(';')[0].trim().toLowerCase();
  if (contentType === 'text/html' || contentType === 'application/xhtml+xml') return true;
  if (contentType) return false;
  const head = body.subarray(0, 512).toString('latin1');
  return /^\s*(<!doctype html|<html)/i.test(head);
}

export class Crawler {
  constructor(config, dependencies = {}) {
    this.config = config;
    this.crawlerConfig = config.crawler;
    this.logger = dependencies.logger || console;
    this.indexManager = dependencies.indexManager;
    this.fetcher = dependencies.fetcher || new Fetcher(config, this.logger);
    this.robots = dependencies.robots || new RobotsManager({
      fetcher: this.fetcher,
      userAgent: this.crawlerConfig.userAgent,
      ttlMs: this.crawlerConfig.robotsTtlMs,
      maxBytes: this.crawlerConfig.robotsMaxBytes,
      logger: this.logger
    });
    this.scheduler = new DomainScheduler({
      perDomainConcurrency: this.crawlerConfig.perDomainConcurrency,
      intervalMs: this.crawlerConfig.requestIntervalMs
    });
    this.queue = new MinHeap((a, b) => a.depth - b.depth || a.seq - b.seq);
    this.seen = new Set();
    this.domainQueued = new Map();
    this.templateCounts = new Map();
    this.waiters = [];
    this.running = false;
    this.active = 0;
    this.pagesEnqueued = 0;
    this.cycles = 0;
    this.stats = this.#emptyStats();
  }

  #emptyStats() {
    return {
      startedAt: null,
      finishedAt: null,
      durationMs: 0,
      cycles: 0,
      discovered: 0,
      fetched: 0,
      indexed: 0,
      images: 0,
      requests: 0,
      retries: 0,
      errors: 0,
      robotsBlocked: 0,
      skippedNonHtml: 0,
      skippedNoindex: 0,
      skippedEmpty: 0,
      notFound: 0,
      bytes: 0,
      traps: {},
      queueLimitReached: false,
      pageLimitReached: false,
      lastError: null
    };
  }

  #notify() {
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve();
  }

  #wait(ms) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((waiter) => waiter !== finish);
        finish();
      }, Math.max(1, ms));
      this.waiters.push(finish);
    });
  }

  #trap(reason, url) {
    this.stats.traps[reason] = (this.stats.traps[reason] || 0) + 1;
    this.logger.debug?.(`ignorado (${reason}): ${url}`);
  }

  #enqueue(rawUrl, depth = 0, options = {}) {
    if (!this.running) return false;
    const normalized = normalizeUrl(rawUrl);
    if (!normalized) return false;
    if (this.seen.has(normalized)) return false;

    let parsed;
    try {
      parsed = new URL(normalized);
    } catch {
      return false;
    }
    const domain = parsed.hostname;
    if (!domainAllowed(domain, this.crawlerConfig)) {
      this.#trap('domain-blocked', normalized);
      return false;
    }

    const analysis = analyzeUrl(normalized, this.crawlerConfig);
    if (!analysis.allowed) {
      this.#trap(analysis.reason || 'url-rejected', normalized);
      return false;
    }

    if (this.pagesEnqueued >= this.crawlerConfig.maxTotalPages) {
      this.stats.pageLimitReached = true;
      this.#trap('page-limit', normalized);
      return false;
    }
    const domainCount = this.domainQueued.get(domain) || 0;
    if (domainCount >= this.crawlerConfig.maxPagesPerDomain) {
      this.#trap('domain-page-limit', normalized);
      return false;
    }
    if (this.queue.size >= this.crawlerConfig.maxQueue) {
      this.stats.queueLimitReached = true;
      this.#trap('queue-limit', normalized);
      return false;
    }

    const templateKey = `${domain}\u0000${urlTemplate(normalized)}`;
    const templateCount = this.templateCounts.get(templateKey) || 0;
    if (templateCount >= this.crawlerConfig.maxUrlsPerTemplate) {
      this.#trap('url-template-budget', normalized);
      return false;
    }

    this.seen.add(normalized);
    this.domainQueued.set(domain, domainCount + 1);
    this.templateCounts.set(templateKey, templateCount + 1);
    this.pagesEnqueued += 1;
    this.stats.discovered += 1;
    this.queue.push({ url: normalized, domain, depth, attempts: 0, notBefore: options.notBefore || 0 });
    this.#notify();
    return true;
  }

  #reschedule(item, delayMs) {
    if (!this.running) return;
    this.queue.push({ ...item, notBefore: Date.now() + Math.max(0, delayMs) });
    this.#notify();
  }

  #shouldRetry(item, delayMs) {
    const attempts = (item.attempts || 0) + 1;
    if (attempts > this.crawlerConfig.retry.maxAttempts) {
      this.stats.errors += 1;
      this.stats.lastError = { url: item.url, message: 'tentativas esgotadas' };
      return false;
    }
    const maxRetryAfter = this.crawlerConfig.retry.maxRetryAfterMs ?? 300_000;
    const base = delayMs
      ? Math.min(maxRetryAfter, delayMs)
      : Math.min(this.crawlerConfig.retry.maxDelayMs, this.crawlerConfig.retry.baseDelayMs * 2 ** (attempts - 1));
    const jitter = base * (delayMs ? 1 : 0.75 + Math.random() * 0.5);
    this.stats.retries += 1;
    this.logger.debug?.(`retry ${attempts}/${this.crawlerConfig.retry.maxAttempts} em ${Math.round(jitter)}ms: ${item.url}`);
    this.#reschedule({ ...item, attempts }, jitter);
    return true;
  }

  async #nextItem() {
    while (this.running) {
      const now = Date.now();
      const held = [];
      let candidate = null;
      let earliestNotBefore = Infinity;

      while (this.queue.size > 0) {
        const item = this.queue.pop();
        if (item.notBefore && item.notBefore > now) {
          earliestNotBefore = Math.min(earliestNotBefore, item.notBefore);
          held.push(item);
          continue;
        }
        if (!this.scheduler.canAcquire(item.domain, now)) {
          held.push(item);
          continue;
        }
        candidate = item;
        break;
      }
      for (const item of held) this.queue.push(item);

      if (candidate) {
        if (!this.scheduler.acquire(candidate.domain, Date.now())) {
          this.queue.push(candidate);
          await this.#wait(10);
          continue;
        }
        this.active += 1;
        return candidate;
      }

      if (this.queue.size === 0 && this.active === 0) return null;

      const nextDomain = this.scheduler.nextAvailableAt();
      let waitMs = 250;
      if (Number.isFinite(earliestNotBefore) || Number.isFinite(nextDomain)) {
        waitMs = Math.min(1000, Math.max(10, Math.min(earliestNotBefore, nextDomain) - now));
      }
      await this.#wait(waitMs);
    }
    return null;
  }

  async #worker() {
    while (this.running) {
      const item = await this.#nextItem();
      if (!item) return;
      await this.#process(item);
      this.active = Math.max(0, this.active - 1);
      this.#notify();
    }
  }

  async #process(item) {
    const domain = item.domain;
    try {
      const robots = await this.robots.getForUrl(item.url);
      this.scheduler.setCrawlDelay(domain, robots.crawlDelay);
      if (!robots.allowed) {
        this.stats.robotsBlocked += 1;
        this.logger.debug?.(`robots bloqueou: ${item.url}`);
        return;
      }

      const response = await this.fetcher.fetch(item.url, {
        validateRedirect: async (target) => {
          let targetUrl;
          try {
            targetUrl = new URL(target);
          } catch {
            return false;
          }
          if (!domainAllowed(targetUrl.hostname, this.crawlerConfig)) return false;
          if (!analyzeUrl(target, this.crawlerConfig).allowed) return false;
          const targetRobots = await this.robots.getForUrl(target);
          this.scheduler.setCrawlDelay(targetUrl.hostname, targetRobots.crawlDelay);
          return targetRobots.allowed;
        }
      });

      this.stats.requests += 1;
      this.stats.bytes += response.body?.length || 0;
      await this.#handleResponse(item, response);
    } catch (error) {
      if (this.running) {
        const code = error.code || 'CRAWL_ERROR';
        if (error instanceof FetchError && RETRYABLE_ERRORS.has(code) && this.#shouldRetry(item, this.crawlerConfig.retry.baseDelayMs)) {
          return;
        }
        this.stats.errors += 1;
        this.stats.lastError = { url: item.url, code, message: error.message };
        this.logger.warn?.(`falha ao rastrear ${item.url}: ${code} ${error.message}`);
      }
    } finally {
      this.scheduler.release(domain);
    }
  }

  async #handleResponse(item, response) {
    const status = response.status;
    this.stats.fetched += 1;

    if (RETRYABLE_STATUS.has(status)) {
      const delay = response.retryAfterMs || this.crawlerConfig.retry.baseDelayMs * 2 ** (item.attempts || 0);
      this.scheduler.defer(item.domain, delay);
      if (this.#shouldRetry(item, delay)) return;
      this.logger.warn?.(`HTTP ${status} após tentativas: ${item.url}`);
      return;
    }

    if (status === 404 || status === 410) {
      this.stats.notFound += 1;
      if (this.indexManager) await this.indexManager.removeSite(item.url);
      return;
    }

    if (status < 200 || status >= 300) {
      this.stats.errors += 1;
      this.stats.lastError = { url: item.url, code: `HTTP_${status}`, message: 'status HTTP não indexável' };
      this.logger.debug?.(`HTTP ${status}: ${item.url}`);
      return;
    }

    if (!htmlContentType(response.headers, response.body)) {
      this.stats.skippedNonHtml += 1;
      return;
    }

    const html = decodeHtml(response.body, headerValue(response.headers, 'content-type'));
    const finalUrl = normalizeUrl(response.finalUrl) || item.url;
    const canonicalCandidate = extractPage(html, finalUrl, {
      maxContentChars: this.crawlerConfig.maxContentChars,
      maxUrlsPerPage: this.crawlerConfig.maxUrlsPerPage,
      maxImagesPerPage: this.crawlerConfig.maxImagesPerPage
    });

    const headerRobots = headerValue(response.headers, 'x-robots-tag').toLowerCase();
    const headerNoindex = /\b(noindex|none)\b/.test(headerRobots);
    const headerNofollow = /\b(nofollow|none)\b/.test(headerRobots);
    const noindex = canonicalCandidate.robots.noindex || headerNoindex;
    const nofollow = canonicalCandidate.robots.nofollow || headerNofollow;

    if (finalUrl) this.seen.add(finalUrl);

    if (!nofollow) {
      const nextDepth = item.depth + 1;
      if (nextDepth <= this.crawlerConfig.maxDepth) {
        for (const link of canonicalCandidate.links) {
          if (link.nofollow) continue;
          this.#enqueue(link.url, nextDepth);
        }
      }
    }

    if (noindex) {
      this.stats.skippedNoindex += 1;
      this.logger.debug?.(`noindex: ${finalUrl}`);
      return;
    }

    const title = canonicalCandidate.title || finalUrl;
    if (!canonicalCandidate.content && !canonicalCandidate.title && !canonicalCandidate.description) {
      this.stats.skippedEmpty += 1;
      return;
    }

    const canonicalUrl = normalizeUrl(canonicalCandidate.canonicalUrl || finalUrl) || finalUrl;
    if (canonicalUrl) this.seen.add(canonicalUrl);
    const pageDomain = domainOf(finalUrl);
    const indexedAt = new Date().toISOString();
    const contentHash = crypto
      .createHash('sha1')
      .update(normalizeText(`${title}\n${canonicalCandidate.content}`))
      .digest('hex');

    const record = {
      url: canonicalUrl,
      originalUrl: finalUrl,
      title,
      description: canonicalCandidate.description,
      content: canonicalCandidate.content,
      domain: domainOf(canonicalUrl),
      language: canonicalCandidate.language,
      indexedAt,
      httpStatus: status,
      keywords: canonicalCandidate.keywords,
      contentHash,
      quality: computeQuality({
        httpStatus: status,
        title,
        description: canonicalCandidate.description,
        content: canonicalCandidate.content
      }),
      depth: item.depth,
      publishedAt: canonicalCandidate.publishedAt,
      contentType: headerValue(response.headers, 'content-type').split(';')[0] || null
    };

    const images = canonicalCandidate.images.map((image) => ({
      imageUrl: image.imageUrl,
      pageUrl: finalUrl,
      alt: image.alt,
      domain: pageDomain,
      indexedAt
    }));

    if (this.indexManager) {
      const stored = await this.indexManager.applyPage(record, images);
      if (stored) {
        this.stats.indexed += 1;
        this.stats.images += images.length;
      }
    }

    this.logger.debug?.(`indexado [${status}] ${canonicalUrl} (${canonicalCandidate.content.length} chars, ${images.length} imagens)`);
    if (this.stats.indexed > 0 && this.stats.indexed % (this.crawlerConfig.logEvery || 25) === 0) {
      this.logger.info?.(
        `progresso: ${this.stats.indexed} páginas indexadas, ${this.stats.images} imagens, ` +
        `${this.queue.size} na fila, ${Object.values(this.scheduler.getStats()).join('/')}`
      );
    }
  }

  #resetCycle() {
    this.seen.clear();
    this.domainQueued.clear();
    this.templateCounts.clear();
    this.pagesEnqueued = 0;
  }

  async run(options = {}) {
    if (this.running) throw new Error('crawler já está em execução');
    this.running = true;
    this.stats.startedAt = new Date().toISOString();
    const started = performance.now();
    const seeds = Array.isArray(options.seeds) && options.seeds.length > 0 ? options.seeds : this.crawlerConfig.seeds;
    const continuous = options.continuous ?? this.crawlerConfig.continuous;

    try {
      for (const seed of seeds) this.#enqueue(seed, 0);
      do {
        this.cycles += 1;
        this.stats.cycles = this.cycles;
        this.logger.info?.(
          `crawler iniciado: ${seeds.length} sementes, concorrência ${this.crawlerConfig.concurrency}, ` +
          `profundidade ${this.crawlerConfig.maxDepth}, limite ${this.crawlerConfig.maxTotalPages}`
        );
        const workers = Array.from({ length: Math.max(1, this.crawlerConfig.concurrency) }, () => this.#worker());
        await Promise.all(workers);
        if (!continuous || !this.running) break;

        this.logger.info?.(
          `ciclo concluído (${this.stats.indexed} páginas indexadas). ` +
          `Próximo ciclo em ${Math.round(this.crawlerConfig.continuousDelayMs / 1000)}s`
        );
        await this.#wait(this.crawlerConfig.continuousDelayMs);
        if (!this.running) break;
        this.#resetCycle();
        for (const seed of seeds) this.#enqueue(seed, 0);
      } while (this.running);
    } finally {
      this.running = false;
      this.stats.finishedAt = new Date().toISOString();
      this.stats.durationMs = Math.round(performance.now() - started);
      if (this.indexManager) {
        await this.indexManager.flush().catch((error) => this.logger.error?.(`falha no flush: ${error.message}`));
      }
      this.#notify();
    }

    return this.getStats();
  }

  async stop() {
    this.running = false;
    this.#notify();
  }

  getStats() {
    return {
      ...this.stats,
      traps: { ...this.stats.traps },
      queueSize: this.queue.size,
      active: this.active,
      scheduler: this.scheduler.getStats()
    };
  }

  close() {
    this.fetcher.close?.();
  }
}
