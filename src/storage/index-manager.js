import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import v8 from 'node:v8';
import { JsonStore, writeFileAtomic, readFileBuffer, ensureDir } from './json-store.js';
import { SearchEngine } from '../search/engine.js';
import { ImageEngine } from '../images/engine.js';
import { normalizeUrl, domainOf } from '../crawler/normalizer.js';
import { computeQuality } from '../search/ranking.js';

const AUX_FORMAT = 1;
const MAX_CONTENT_CHARS = 1_000_000;
const MAX_TITLE_CHARS = 500;
const MAX_DESCRIPTION_CHARS = 1000;

function isoOrNow(value) {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : new Date().toISOString();
}

function cleanString(value, max = Infinity) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function imageKey(image) {
  return `${image.imageUrl}\u0000${image.pageUrl}`;
}

function siteKey(doc) {
  return `${doc.url}\u0000${doc.indexedAt || ''}\u0000${doc.contentHash || ''}`;
}

export function sanitizeSiteRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const url = normalizeUrl(String(raw.url || ''));
  if (!url) return null;
  const originalUrl = normalizeUrl(String(raw.originalUrl || url)) || url;
  const title = cleanString(raw.title, MAX_TITLE_CHARS);
  const description = cleanString(raw.description, MAX_DESCRIPTION_CHARS);
  const content = cleanString(raw.content, MAX_CONTENT_CHARS);
  const indexedAt = isoOrNow(raw.indexedAt);
  const httpStatus = Number.isInteger(raw.httpStatus) ? raw.httpStatus : 200;
  const contentHash = String(raw.contentHash || crypto.createHash('sha1').update(`${title}\n${content}`).digest('hex'));
  const keywords = Array.isArray(raw.keywords)
    ? raw.keywords.map((keyword) => cleanString(keyword, 80)).filter(Boolean).slice(0, 30)
    : [];
  const publishedTimestamp = Date.parse(raw.publishedAt);
  return {
    url,
    originalUrl,
    title,
    description,
    content,
    domain: domainOf(url),
    language: raw.language ? cleanString(raw.language, 12).toLowerCase() : null,
    indexedAt,
    httpStatus,
    keywords,
    contentHash,
    quality: Number.isFinite(raw.quality) ? Math.max(0, Math.min(1, raw.quality)) : computeQuality({ httpStatus, title, description, content }),
    depth: Number.isInteger(raw.depth) ? raw.depth : 0,
    publishedAt: Number.isFinite(publishedTimestamp) ? new Date(publishedTimestamp).toISOString() : null,
    contentType: raw.contentType ? cleanString(raw.contentType, 100) : null
  };
}

export function sanitizeImageRecord(raw, fallbackPageUrl = '') {
  if (!raw || typeof raw !== 'object') return null;
  const imageUrl = normalizeUrl(String(raw.imageUrl || ''));
  const pageUrl = normalizeUrl(String(raw.pageUrl || fallbackPageUrl));
  if (!imageUrl || !pageUrl) return null;
  return {
    imageUrl,
    pageUrl,
    alt: cleanString(raw.alt, 1000),
    domain: domainOf(pageUrl),
    indexedAt: isoOrNow(raw.indexedAt)
  };
}

export class IndexManager {
  constructor(config, logger, options = {}) {
    this.config = config;
    this.logger = logger || console;
    this.writer = options.writer !== false;
    this.indexDir = config.paths.indexDir;
    this.dataDir = config.paths.dataDir;
    this.sitesPath = path.join(this.indexDir, 'sites.json');
    this.imagesPath = path.join(this.indexDir, 'images.json');
    this.journalPath = path.join(this.dataDir, 'journal.ndjson');
    this.auxPath = path.join(this.dataDir, 'aux-index.bin');
    this.lockPath = path.join(this.indexDir, '.write.lock');
    this.docs = [];
    this.images = [];
    this.siteByUrl = new Map();
    this.siteByOriginalUrl = new Map();
    this.imageByKey = new Map();
    this.pageImages = new Map();
    this.pageInfoByUrl = new Map();
    this.search = null;
    this.imageSearch = null;
    this.dirty = false;
    this.generation = 0;
    this.flushedGeneration = 0;
    this.maintenanceTimer = null;
    this.flushTimeout = null;
    this.flushInFlight = null;
    this.flushAgain = false;
    this.journalChain = Promise.resolve();
    this.stateLock = Promise.resolve();
    this.lockHandle = null;
    this.closed = false;
    this.lastIndexedAt = null;
    this.stats = { droppedSites: 0, droppedImages: 0, recovered: false, journalEntries: 0 };

    this.sitesStore = new JsonStore(this.sitesPath, {
      defaultValue: [],
      backupDir: path.join(this.dataDir, 'backups'),
      backupIntervalMs: config.crawler?.backupIntervalMs ?? 5 * 60 * 1000,
      backupCount: config.crawler?.backupCount ?? 3,
      validate: (value) => Array.isArray(value),
      logger: this.logger
    });
    this.imagesStore = new JsonStore(this.imagesPath, {
      defaultValue: [],
      backupDir: path.join(this.dataDir, 'backups'),
      backupIntervalMs: config.crawler?.backupIntervalMs ?? 5 * 60 * 1000,
      backupCount: config.crawler?.backupCount ?? 3,
      validate: (value) => Array.isArray(value),
      logger: this.logger
    });
  }

  async init() {
    await ensureDir(this.indexDir);
    await ensureDir(this.dataDir);
    if (this.writer) await this.#acquireLock();

    const [siteResult, imageResult] = await Promise.all([
      this.sitesStore.load(),
      this.imagesStore.load()
    ]);
    this.stats.recovered = siteResult.recovered || imageResult.recovered;

    this.#loadSites(siteResult.value);
    this.#loadImages(imageResult.value);
    const replayed = await this.#replayJournal();
    this.#buildPageInfoMap();

    const auxLoaded = await this.#loadAuxiliaryIndex();
    if (!auxLoaded) {
      this.search = new SearchEngine(this.config.search, this.docs);
      this.search.buildFromDocs();
      this.imageSearch = this.#newImageEngine(this.images);
      this.imageSearch.buildFromImages();
    }

    if (this.docs.length > 0) {
      this.lastIndexedAt = this.docs
        .filter(Boolean)
        .map((doc) => doc.indexedAt)
        .sort()
        .at(-1) || null;
    }

    if (this.writer && (replayed || this.stats.recovered || this.stats.droppedSites > 0 || this.stats.droppedImages > 0)) {
      this.dirty = true;
      await this.flush();
    }
    if (this.writer && !auxLoaded) {
      await this.#saveAuxiliaryIndex();
    }

    if (this.writer) {
      this.maintenanceTimer = setInterval(() => {
        if (this.dirty) void this.flush();
      }, this.config.crawler?.flushIntervalMs ?? 20_000);
      this.maintenanceTimer.unref?.();
    }
    return this;
  }

  #loadSites(records) {
    const map = new Map();
    for (const raw of records) {
      const record = sanitizeSiteRecord(raw);
      if (!record) {
        this.stats.droppedSites += 1;
        continue;
      }
      map.set(record.url, record);
    }
    this.docs = [...map.values()];
    this.siteByUrl = new Map();
    this.siteByOriginalUrl = new Map();
    for (let id = 0; id < this.docs.length; id += 1) {
      const doc = this.docs[id];
      this.siteByUrl.set(doc.url, id);
      this.siteByOriginalUrl.set(doc.originalUrl, id);
    }
  }

  #loadImages(records) {
    const map = new Map();
    for (const raw of records) {
      const record = sanitizeImageRecord(raw);
      if (!record) {
        this.stats.droppedImages += 1;
        continue;
      }
      map.set(imageKey(record), record);
    }
    this.images = [...map.values()];
    this.imageByKey = new Map();
    this.pageImages = new Map();
    for (let id = 0; id < this.images.length; id += 1) {
      const image = this.images[id];
      this.imageByKey.set(imageKey(image), id);
      let ids = this.pageImages.get(image.pageUrl);
      if (!ids) {
        ids = new Set();
        this.pageImages.set(image.pageUrl, ids);
      }
      ids.add(id);
    }
  }

  async #replayJournal() {
    let text;
    try {
      text = await fs.readFile(this.journalPath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
    if (!text.trim()) return false;
    let applied = 0;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        this.logger.warn?.('journal: entrada inválida ignorada');
        continue;
      }
      if (entry.t === 'page') {
        const site = sanitizeSiteRecord(entry.site);
        if (site) {
          const images = this.#sanitizePageImages(entry.images, site);
          this.#applySiteAndImages(site, images);
          applied += 1;
        }
      } else if (entry.t === 'remove' && entry.url) {
        this.#removeSiteInternal(String(entry.url), true);
        applied += 1;
      }
    }
    if (applied > 0) {
      this.stats.journalEntries = applied;
      this.dirty = true;
      this.logger.info?.(`journal: ${applied} operações recuperadas`);
    }
    return applied > 0;
  }

  #sanitizePageImages(rawImages, site) {
    if (!Array.isArray(rawImages)) return [];
    const pageUrl = site.originalUrl || site.url;
    return rawImages
      .map((image) => sanitizeImageRecord({ ...image, pageUrl }, pageUrl))
      .filter(Boolean);
  }

  // In-memory page title/description/content per page URL, derived from
  // sites.json at load time to enrich image relevance. Never persisted
  // into image records or images.json.
  #buildPageInfoMap() {
    this.pageInfoByUrl = new Map();
    for (const doc of this.docs) {
      if (!doc) continue;
      const info = { title: doc.title || '', description: doc.description || '', content: doc.content || '' };
      if (doc.url) this.pageInfoByUrl.set(doc.url, info);
      if (doc.originalUrl && doc.originalUrl !== doc.url) this.pageInfoByUrl.set(doc.originalUrl, info);
    }
  }

  #newImageEngine(images) {
    return new ImageEngine(this.config.search, images, { pageInfoByUrl: this.pageInfoByUrl });
  }

  #applySite(record) {
    const byUrl = this.siteByUrl.get(record.url);
    const byOriginal = this.siteByOriginalUrl.get(record.originalUrl);
    let previous = null;
    let id;

    if (byUrl !== undefined && this.docs[byUrl]) {
      id = byUrl;
      if (byOriginal !== undefined && byOriginal !== id && this.docs[byOriginal]) {
        this.#removeDocById(byOriginal);
      }
    } else if (byOriginal !== undefined && this.docs[byOriginal]) {
      id = byOriginal;
    } else {
      id = this.docs.length;
      this.docs.push(null);
    }

    previous = this.docs[id];
    if (previous) {
      if (this.siteByUrl.get(previous.url) === id) this.siteByUrl.delete(previous.url);
      if (previous.originalUrl !== record.originalUrl && this.siteByOriginalUrl.get(previous.originalUrl) === id) {
        this.siteByOriginalUrl.delete(previous.originalUrl);
      }
    }
    this.docs[id] = record;
    this.siteByUrl.set(record.url, id);
    this.siteByOriginalUrl.set(record.originalUrl, id);
    if (previous) this.search?.replaceDocument(id, record);
    else this.search?.setDocument(id, record);
    if (!this.lastIndexedAt || record.indexedAt > this.lastIndexedAt) this.lastIndexedAt = record.indexedAt;
    this.generation += 1;
    this.dirty = true;
    return previous;
  }

  #applySiteAndImages(site, images) {
    this.imageSearch?.setPageInfo([site.url, site.originalUrl], {
      title: site.title || '',
      description: site.description || '',
      content: site.content || ''
    });
    const previous = this.#applySite(site);
    if (previous && previous.originalUrl !== site.originalUrl) {
      this.#replacePageImages(previous.originalUrl, []);
    }
    this.#replacePageImages(site.originalUrl, images);
    return previous;
  }

  #replacePageImages(pageUrl, incoming) {
    const existingIds = this.pageImages.get(pageUrl) || new Set();
    const incomingKeys = new Set(incoming.map((image) => imageKey(image)));
    for (const id of existingIds) {
      const image = this.images[id];
      if (!image) continue;
      if (!incomingKeys.has(imageKey(image))) {
        this.images[id] = null;
        this.imageByKey.delete(imageKey(image));
        this.imageSearch?.removeDocument(id);
      }
    }
    const nextIds = new Set();
    for (const image of incoming) {
      const key = imageKey(image);
      const existingId = this.imageByKey.get(key);
      if (existingId !== undefined && this.images[existingId]) {
        this.images[existingId] = image;
        this.imageSearch?.replaceDocument(existingId, image);
        nextIds.add(existingId);
      } else {
        const id = this.images.length;
        this.images.push(image);
        this.imageByKey.set(key, id);
        this.imageSearch?.setDocument(id, image);
        nextIds.add(id);
      }
    }
    if (nextIds.size > 0) this.pageImages.set(pageUrl, nextIds);
    else this.pageImages.delete(pageUrl);
    this.generation += 1;
    this.dirty = true;
  }

  #removeDocById(id, removeImages = true) {
    const doc = this.docs[id];
    if (!doc) return false;
    this.docs[id] = null;
    if (this.siteByUrl.get(doc.url) === id) this.siteByUrl.delete(doc.url);
    if (this.siteByOriginalUrl.get(doc.originalUrl) === id) this.siteByOriginalUrl.delete(doc.originalUrl);
    this.imageSearch?.setPageInfo([doc.url, doc.originalUrl], null);
    this.search?.removeDocument(id);
    if (removeImages) this.#replacePageImages(doc.originalUrl, []);
    this.generation += 1;
    this.dirty = true;
    return true;
  }

  #removeSiteInternal(urlValue, removeImages = true) {
    const normalized = normalizeUrl(urlValue) || urlValue;
    let id = this.siteByUrl.get(normalized);
    if (id === undefined) id = this.siteByOriginalUrl.get(normalized);
    if (id === undefined) {
      id = this.docs.findIndex((doc) => doc && (doc.url === normalized || doc.originalUrl === normalized));
      if (id === -1) return false;
    }
    return this.#removeDocById(id, removeImages);
  }

  async #loadAuxiliaryIndex() {
    if (this.config.crawler?.auxCache === false) return false;
    const buffer = await readFileBuffer(this.auxPath);
    if (!buffer) return false;
    try {
      const payload = v8.deserialize(buffer);
      if (payload?.format !== AUX_FORMAT) return false;
      if (payload.fingerprint !== this.#fingerprint()) return false;
      const search = new SearchEngine(this.config.search, this.docs);
      search.loadState(payload.search);
      const imageSearch = this.#newImageEngine(this.images);
      imageSearch.loadState(payload.images);
      this.search = search;
      this.imageSearch = imageSearch;
      this.logger.info?.(`índice auxiliar carregado (${this.docs.filter(Boolean).length} documentos)`);
      return true;
    } catch (error) {
      this.logger.warn?.(`índice auxiliar inválido, reconstruindo: ${error.message}`);
      return false;
    }
  }

  #fingerprint() {
    const hash = crypto.createHash('sha256');
    for (const doc of this.docs) {
      if (doc) hash.update(`s:${siteKey(doc)}\n`);
    }
    for (const image of this.images) {
      if (image) hash.update(`i:${imageKey(image)}\n`);
    }
    return hash.digest('hex');
  }

  async #saveAuxiliaryIndex() {
    if (this.config.crawler?.auxCache === false) return;
    try {
      const docs = this.docs.filter(Boolean);
      const images = this.images.filter(Boolean);
      const search = new SearchEngine(this.config.search, docs);
      search.buildFromDocs();
      const imageSearch = this.#newImageEngine(images);
      imageSearch.buildFromImages();
      const payload = {
        format: AUX_FORMAT,
        fingerprint: this.#fingerprint(),
        search: search.toState(),
        images: imageSearch.toState()
      };
      const buffer = v8.serialize(payload);
      await ensureDir(this.dataDir);
      await writeFileAtomic(this.auxPath, buffer);
    } catch (error) {
      this.logger.warn?.(`falha ao salvar índice auxiliar: ${error.message}`);
    }
  }

  async #appendJournal(entry) {
    if (!this.writer || this.config.crawler?.journal === false) return;
    const line = `${JSON.stringify(entry)}\n`;
    const task = this.journalChain.then(async () => {
      await ensureDir(this.dataDir);
      await fs.appendFile(this.journalPath, line, 'utf8');
    });
    this.journalChain = task.catch((error) => {
      this.logger.error?.(`falha ao gravar journal: ${error.message}`);
    });
    await task;
  }

  async #withStateLock(fn) {
    const previous = this.stateLock;
    let release;
    this.stateLock = new Promise((resolve) => {
      release = resolve;
    });
    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async applyPage(rawSite, rawImages = []) {
    const site = sanitizeSiteRecord(rawSite);
    if (!site) return false;
    const images = this.#sanitizePageImages(rawImages, site);
    return this.#withStateLock(async () => {
      await this.#appendJournal({ t: 'page', site, images });
      this.#applySiteAndImages(site, images);
      this.scheduleFlush();
      return true;
    });
  }

  async removeSite(url) {
    return this.#withStateLock(async () => {
      await this.#appendJournal({ t: 'remove', url });
      const removed = this.#removeSiteInternal(url);
      this.scheduleFlush();
      return removed;
    });
  }

  scheduleFlush() {
    if (!this.writer) return;
    const threshold = this.config.crawler?.flushEveryChanges ?? 60;
    if (this.generation - this.flushedGeneration >= threshold) {
      void this.flush();
      return;
    }
    if (this.flushTimeout) return;
    this.flushTimeout = setTimeout(() => {
      this.flushTimeout = null;
      void this.flush();
    }, this.config.crawler?.flushIntervalMs ?? 20_000);
    this.flushTimeout.unref?.();
  }

  async flush() {
    if (!this.writer) return;
    if (this.flushInFlight) {
      this.flushAgain = true;
      return this.flushInFlight;
    }

    this.flushInFlight = this.#withStateLock(async () => {
      if (!this.dirty && this.generation === this.flushedGeneration) return;
      do {
        this.flushAgain = false;
        const generation = this.generation;
        const sitesSnapshot = this.docs.filter(Boolean);
        const imagesSnapshot = this.images.filter(Boolean);
        await this.sitesStore.write(sitesSnapshot);
        await this.imagesStore.write(imagesSnapshot);
        await this.journalChain;
        if (this.generation !== generation) {
          this.flushAgain = true;
          continue;
        }
        await this.#truncateJournal();
        this.flushedGeneration = generation;
        this.dirty = false;
      } while (this.flushAgain);
    });

    try {
      await this.flushInFlight;
    } finally {
      this.flushInFlight = null;
    }
  }

  async #truncateJournal() {
    const task = this.journalChain.then(async () => {
      await fs.truncate(this.journalPath, 0).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
    });
    this.journalChain = task.catch((error) => {
      this.logger.error?.(`falha ao truncar journal: ${error.message}`);
    });
    await task;
  }

  getStats() {
    const activeDocs = this.docs.filter(Boolean);
    const activeImages = this.images.filter(Boolean);
    const domains = new Set(activeDocs.map((doc) => doc.domain));
    const languages = {};
    let totalContent = 0;
    for (const doc of activeDocs) {
      totalContent += doc.content?.length || 0;
      if (doc.language) languages[doc.language] = (languages[doc.language] || 0) + 1;
    }
    let lastIndexedAt = null;
    for (const doc of activeDocs) {
      if (!lastIndexedAt || doc.indexedAt > lastIndexedAt) lastIndexedAt = doc.indexedAt;
    }
    return {
      documents: activeDocs.length,
      images: activeImages.length,
      domains: domains.size,
      terms: this.search?.index.postings.size || 0,
      lastIndexedAt,
      averageContentLength: activeDocs.length ? Math.round(totalContent / activeDocs.length) : 0,
      languages
    };
  }

  async rebuildAuxiliaryIndex() {
    this.search = new SearchEngine(this.config.search, this.docs);
    this.search.buildFromDocs();
    this.imageSearch = this.#newImageEngine(this.images);
    this.imageSearch.buildFromImages();
    await this.#saveAuxiliaryIndex();
    return this.getStats();
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = null;
    }
    if (this.flushTimeout) {
      clearTimeout(this.flushTimeout);
      this.flushTimeout = null;
    }
    if (this.writer) {
      await this.flush().catch((error) => this.logger.error?.(`falha no flush final: ${error.message}`));
      await this.sitesStore.drain();
      await this.imagesStore.drain();
      await this.#saveAuxiliaryIndex();
      await this.#releaseLock();
    }
  }

  async #acquireLock() {
    const payload = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const handle = await fs.open(this.lockPath, 'wx');
        await handle.writeFile(payload);
        await handle.close();
        this.lockHandle = true;
        return;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        let stale = false;
        try {
          const existing = JSON.parse(await fs.readFile(this.lockPath, 'utf8'));
          const pid = Number(existing.pid);
          if (!Number.isInteger(pid) || pid <= 0) stale = true;
          else {
            try {
              process.kill(pid, 0);
            } catch (killError) {
              if (killError.code === 'ESRCH') stale = true;
            }
          }
        } catch {
          stale = true;
        }
        if (stale) {
          await fs.rm(this.lockPath, { force: true });
          continue;
        }
        throw new Error(`outro escritor está ativo (${this.lockPath})`);
      }
    }
    throw new Error('não foi possível adquirir o lock de escrita');
  }

  async #releaseLock() {
    if (!this.lockHandle) return;
    this.lockHandle = null;
    await fs.rm(this.lockPath, { force: true }).catch(() => {});
  }
}
