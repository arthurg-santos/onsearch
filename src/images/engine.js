import { InvertedIndex, unpackField } from '../search/inverted-index.js';
import { parseQuery, tokenize, termFrequency } from '../search/tokenizer.js';
import { idf, normalizedTermWeight, bm25FromWeight, roundScore } from '../search/ranking.js';

const STATE_VERSION = 3;

function urlTokens(url) {
  try {
    const parsed = new URL(url);
    let pathname = parsed.pathname;
    try {
      pathname = decodeURIComponent(pathname);
    } catch { /* mantém o caminho codificado */ }
    return tokenize(`${pathname} ${parsed.search}`, { limit: 200 });
  } catch {
    return [];
  }
}

function imageKey(image) {
  return `${image.imageUrl}\u0000${image.pageUrl || ''}`;
}

export class ImageEngine {
  constructor(config, images = []) {
    this.config = config;
    this.images = images;
    this.index = new InvertedIndex();
  }

  #analyze(image) {
    const altTokens = tokenize(image.alt || '', { limit: 500 });
    const page = urlTokens(image.pageUrl || '');
    const domain = tokenize(image.domain || '', { limit: 30 });
    const imageUrl = urlTokens(image.imageUrl || '');
    return [
      termFrequency(altTokens),
      termFrequency(page),
      termFrequency(domain),
      termFrequency(imageUrl)
    ];
  }

  buildFromImages() {
    this.index = new InvertedIndex();
    for (let id = 0; id < this.images.length; id += 1) {
      const image = this.images[id];
      if (image) this.index.addDocument(id, this.#analyze(image));
    }
  }

  setDocument(id, image) {
    while (this.images.length < id) this.images.push(null);
    this.images[id] = image;
    this.index.addDocument(id, this.#analyze(image));
  }

  replaceDocument(id, image) {
    this.images[id] = image;
    this.index.addDocument(id, this.#analyze(image));
  }

  removeDocument(id) {
    if (!this.images[id]) return false;
    this.images[id] = null;
    this.index.removeDocument(id);
    return true;
  }

  getStats() {
    const domains = new Set();
    for (const image of this.images) if (image?.domain) domains.add(image.domain);
    return { images: this.index.docCount, domains: domains.size };
  }

  search(rawQuery, options = {}) {
    const started = performance.now();
    const limit = options.limit ?? this.config.defaultLimit;
    const offset = options.offset ?? 0;
    const { terms: queryTerms, raw } = parseQuery(rawQuery);

    if (queryTerms.length === 0) {
      return { query: raw, terms: [], total: 0, results: [], tookMs: performance.now() - started };
    }

    const k1 = 1.2;
    const b = 0.55;
    const boosts = [3.4, 1, 1.4, 0.8];
    const scores = new Map();
    const matched = new Map();
    const termInfo = [];

    for (let termIndex = 0; termIndex < queryTerms.length; termIndex += 1) {
      const term = queryTerms[termIndex];
      const exact = this.index.getPosting(term);
      const variants = [];
      const seenVariants = new Set();
      if (exact) {
        variants.push({ term, weight: 1 });
        seenVariants.add(term);
      }
      const prefixEnabled = this.config.prefix?.enabled !== false
        && term.length >= (this.config.prefix?.minLength ?? 3);
      if (prefixEnabled && (termIndex === queryTerms.length - 1 || !exact)) {
        for (const expansion of this.index.termsWithPrefix(term, this.config.prefix?.maxExpansions ?? 8)) {
          if (seenVariants.has(expansion)) continue;
          if (expansion.length - term.length > 3) continue;
          seenVariants.add(expansion);
          variants.push({ term: expansion, weight: this.config.prefix?.weight ?? 0.55 });
        }
      }

      const matchedDocs = new Set();
      for (const variant of variants) {
        const posting = this.index.getPosting(variant.term);
        if (!posting) continue;
        const idfValue = idf(posting.size, this.index.docCount);
        for (const [imageId, packed] of posting) {
          const image = this.images[imageId];
          if (!image) continue;
          matchedDocs.add(imageId);
          const lengths = this.index.getFieldLengths(imageId);
          let weighted = 0;
          for (let field = 0; field < 4; field += 1) {
            weighted += normalizedTermWeight(
              unpackField(packed, field),
              lengths[field],
              this.index.averageLength(field),
              boosts[field],
              k1,
              b
            );
          }
          scores.set(imageId, (scores.get(imageId) || 0) + idfValue * bm25FromWeight(weighted, k1) * variant.weight);
          let terms = matched.get(imageId);
          if (!terms) {
            terms = new Set();
            matched.set(imageId, terms);
          }
          terms.add(termIndex);
        }
      }
      termInfo.push({ term, docs: matchedDocs.size });
    }

    const ranked = [];
    for (const [imageId, baseScore] of scores) {
      const image = this.images[imageId];
      if (!image) continue;
      const coverage = matched.get(imageId).size / queryTerms.length;
      let score = baseScore + coverage * coverage * 1.6;
      const domain = String(image.domain || '').toLowerCase();
      for (const term of queryTerms) if (domain.includes(term)) score += 0.3;
      ranked.push({ imageId, score });
    }
    ranked.sort((a, b2) => b2.score - a.score);

    const seen = new Set();
    const unique = [];
    for (const entry of ranked) {
      const image = this.images[entry.imageId];
      if (!image || seen.has(image.imageUrl)) continue;
      seen.add(image.imageUrl);
      unique.push({ ...entry, image });
    }
    unique.sort((a, b2) => {
      if (b2.score !== a.score) return b2.score - a.score;
      return String(a.image.imageUrl).localeCompare(String(b2.image.imageUrl));
    });

    const results = unique.slice(offset, offset + limit).map((entry) => ({
      imageUrl: entry.image.imageUrl,
      pageUrl: entry.image.pageUrl,
      alt: entry.image.alt || '',
      domain: entry.image.domain,
      indexedAt: entry.image.indexedAt,
      score: roundScore(entry.score)
    }));

    return {
      query: raw,
      terms: termInfo,
      total: unique.length,
      results,
      tookMs: performance.now() - started
    };
  }

  toState() {
    return {
      version: STATE_VERSION,
      imageKeys: this.images.map((image) => (image ? imageKey(image) : null)),
      index: this.index.serializeState()
    };
  }

  loadState(state) {
    if (!state || state.version !== STATE_VERSION) throw new Error('versão do cache de imagens incompatível');
    if (!Array.isArray(state.imageKeys) || state.imageKeys.length !== this.images.length) {
      throw new Error('cache de imagens não corresponde ao índice canônico');
    }
    for (let i = 0; i < this.images.length; i += 1) {
      const expected = state.imageKeys[i];
      const current = this.images[i] ? imageKey(this.images[i]) : null;
      if (expected !== current) throw new Error('cache de imagens desatualizado');
    }
    this.index.loadState(state.index);
    if (this.index.docCount !== this.images.filter(Boolean).length) {
      throw new Error('contagem de imagens inconsistente no cache');
    }
  }
}
