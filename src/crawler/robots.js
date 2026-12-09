function compilePattern(pattern) {
  if (!pattern) return null;
  let source = '';
  let anchored = false;
  let value = pattern;
  if (value.endsWith('$')) {
    anchored = true;
    value = value.slice(0, -1);
  }
  for (const char of value) {
    if (char === '*') source += '.*';
    else source += char.replace(/[\\^$+?.()|[\]{}]/g, '\\$&');
  }
  try {
    return new RegExp(`^${source}${anchored ? '$' : '.*'}`, 'i');
  } catch {
    return null;
  }
}

export function productToken(userAgent) {
  return String(userAgent || '').split(/[\s/]/)[0].toLowerCase();
}

export function parseRobots(text, userAgent = 'OnSearchBot') {
  const groups = [];
  let current = null;
  const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (field === 'user-agent') {
      if (!current || current.hasRules) {
        current = { agents: [], rules: [], crawlDelay: null };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
    } else if (field === 'allow' || field === 'disallow') {
      if (!current) {
        current = { agents: ['*'], rules: [], crawlDelay: null };
        groups.push(current);
      }
      if (!value) continue;
      current.hasRules = true;
      current.rules.push({
        type: field,
        pattern: value,
        regex: compilePattern(value),
        length: value.length
      });
    } else if (field === 'crawl-delay') {
      if (!current) continue;
      const seconds = Number.parseFloat(value);
      if (Number.isFinite(seconds) && seconds >= 0) {
        current.hasRules = true;
        current.crawlDelay = Math.max(current.crawlDelay || 0, seconds);
      }
    }
  }

  const token = productToken(userAgent);
  let bestLength = -1;
  let selected = [];
  for (const group of groups) {
    for (const agent of group.agents) {
      const agentToken = agent.split('/')[0];
      let matchLength = -1;
      if (agent === '*') matchLength = 0;
      else if (agentToken === token) matchLength = agent.length;
      if (matchLength > bestLength) {
        bestLength = matchLength;
        selected = [group];
      } else if (matchLength === bestLength && matchLength >= 0 && !selected.includes(group)) {
        selected.push(group);
      }
    }
  }

  if (selected.length === 0) return { rules: [], crawlDelay: 0, matched: false, agents: [] };

  const rules = selected.flatMap((group) => group.rules).filter((rule) => rule.regex);
  const crawlDelay = Math.max(0, ...selected.map((group) => group.crawlDelay || 0));
  return {
    rules,
    crawlDelay,
    matched: true,
    agents: selected.flatMap((group) => group.agents)
  };
}

export function robotsPath(urlValue) {
  try {
    const url = new URL(urlValue);
    return `${url.pathname}${url.search}` || '/';
  } catch {
    return '/';
  }
}

export function isPathAllowed(rules, path) {
  if (!rules || rules.length === 0) return true;
  let bestLength = -1;
  let bestType = null;
  for (const rule of rules) {
    if (!rule.regex.test(path)) continue;
    if (rule.length > bestLength || (rule.length === bestLength && rule.type === 'allow')) {
      bestLength = rule.length;
      bestType = rule.type;
    }
  }
  return bestType !== 'disallow';
}

export class RobotsManager {
  constructor(options = {}) {
    this.fetcher = options.fetcher;
    this.userAgent = options.userAgent || 'OnSearchBot';
    this.ttlMs = options.ttlMs ?? 24 * 60 * 60 * 1000;
    this.staleGraceMs = options.staleGraceMs ?? 7 * 24 * 60 * 60 * 1000;
    this.maxBytes = options.maxBytes ?? 512 * 1024;
    this.maxCacheEntries = options.maxCacheEntries ?? 5000;
    this.logger = options.logger ?? console;
    this.cache = new Map();
  }

  async #fetchRules(origin) {
    if (!this.fetcher) throw new Error('fetcher ausente');
    const result = await this.fetcher.fetch(`${origin}/robots.txt`, {
      maxBytes: this.maxBytes,
      accept: 'text/plain,*/*;q=0.1',
      purpose: 'robots'
    });
    return result;
  }

  async #load(origin) {
    const now = Date.now();
    const cached = this.cache.get(origin);
    if (cached && now < cached.expiresAt) return cached.value;

    try {
      const result = await this.#fetchRules(origin);
      if (result.status >= 200 && result.status < 300) {
        const text = result.body.toString('utf8');
        const parsed = parseRobots(text, this.userAgent);
        const value = { ...parsed, source: 'robots.txt', status: result.status, disallowAll: false };
        this.#setCache(origin, value, this.ttlMs);
        return value;
      }

      if (result.status === 429) {
        const value = { rules: [], crawlDelay: 0, matched: false, source: 'rate-limited', status: 429, disallowAll: true };
        this.#setCache(origin, value, 5 * 60 * 1000);
        return value;
      }

      if (result.status >= 500) {
        if (cached && now - cached.fetchedAt < this.staleGraceMs) {
          this.logger.warn?.(`robots.txt ${origin}: erro ${result.status}; usando cache anterior`);
          this.#extendCache(origin, cached);
          return cached.value;
        }
        const value = { rules: [], crawlDelay: 0, matched: false, source: 'server-error', status: result.status, disallowAll: true };
        this.#setCache(origin, value, 60 * 60 * 1000);
        return value;
      }

      // 4xx (incluindo 404): ausência de regras, acesso permitido.
      const value = { rules: [], crawlDelay: 0, matched: false, source: 'unavailable', status: result.status, disallowAll: false };
      this.#setCache(origin, value, this.ttlMs);
      return value;
    } catch (error) {
      if (cached && now - cached.fetchedAt < this.staleGraceMs) {
        this.logger.warn?.(`robots.txt ${origin}: ${error.message}; usando cache anterior`);
        this.#extendCache(origin, cached);
        return cached.value;
      }
      const value = {
        rules: [],
        crawlDelay: 0,
        matched: false,
        source: 'unreachable',
        status: 0,
        disallowAll: true,
        error: error.message
      };
      this.#setCache(origin, value, 60 * 60 * 1000);
      return value;
    }
  }

  #setCache(origin, value, ttlMs) {
    if (this.cache.size >= this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest) this.cache.delete(oldest);
    }
    this.cache.set(origin, { value, fetchedAt: Date.now(), expiresAt: Date.now() + ttlMs });
  }

  #extendCache(origin, cached) {
    const extension = Math.min(Math.max(this.ttlMs, 60_000), this.staleGraceMs, 10 * 60 * 1000);
    this.cache.set(origin, { ...cached, expiresAt: Date.now() + extension });
  }

  async getForUrl(urlValue) {
    let url;
    try {
      url = new URL(urlValue);
    } catch {
      return { allowed: false, crawlDelay: 0, reason: 'invalid-url' };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { allowed: false, crawlDelay: 0, reason: 'unsupported-scheme' };
    }
    const robots = await this.#load(url.origin);
    if (robots.disallowAll) {
      return { allowed: false, crawlDelay: robots.crawlDelay || 0, reason: 'robots-unavailable', robots };
    }
    const allowed = isPathAllowed(robots.rules, robotsPath(urlValue));
    return {
      allowed,
      crawlDelay: robots.crawlDelay || 0,
      reason: allowed ? null : 'disallowed-by-robots',
      robots
    };
  }

  async isAllowed(urlValue) {
    return (await this.getForUrl(urlValue)).allowed;
  }
}
