import { InvertedIndex, unpackField } from './inverted-index.js';
import { parseQuery, tokenize, termFrequency, makeSnippet, normalizeText } from './tokenizer.js';
import {
  idf,
  normalizedTermWeight,
  bm25FromWeight,
  freshnessBoost,
  domainAuthority,
  roundScore
} from './ranking.js';

const STATE_VERSION = 1;

function documentKey(doc) {
  return `${doc.url}\u0000${doc.indexedAt || ''}\u0000${doc.contentHash || ''}`;
}

export class SearchEngine {
  constructor(config, docs = []) {
    this.config = config;
    this.docs = docs;
    this.index = new InvertedIndex();
    this.domainStats = new Map();
    this.stateLoaded = false;
  }

  buildFromDocs() {
    this.index = new InvertedIndex();
    for (let id = 0; id < this.docs.length; id += 1) {
      const doc = this.docs[id];
      if (doc) this.#indexDocument(id, doc);
    }
    this.#rebuildDomainStats();
  }

  #rebuildDomainStats() {
    this.domainStats = new Map();
    for (const doc of this.docs) {
      if (!doc) continue;
      const domain = doc.domain || '';
      let stats = this.domainStats.get(domain);
      if (!stats) {
        stats = { count: 0, qualitySum: 0 };
        this.domainStats.set(domain, stats);
      }
      stats.count += 1;
      stats.qualitySum += Number(doc.quality) || 0;
    }
    for (const stats of this.domainStats.values()) {
      stats.averageQuality = stats.count > 0 ? stats.qualitySum / stats.count : 0;
    }
  }

  #indexDocument(id, doc) {
    this.index.addDocument(id, this.#analyze(doc));
  }

  setDocument(id, doc) {
    while (this.docs.length < id) this.docs.push(null);
    const previous = this.docs[id];
    if (previous) this.#adjustDomain(previous, -1);
    this.docs[id] = doc;
    this.index.addDocument(id, this.#analyze(doc));
    this.#adjustDomain(doc, 1);
    this.stateLoaded = false;
  }

  replaceDocument(id, doc) {
    const previous = this.docs[id];
    if (previous) this.#adjustDomain(previous, -1);
    this.docs[id] = doc;
    this.index.addDocument(id, this.#analyze(doc));
    this.#adjustDomain(doc, 1);
    this.stateLoaded = false;
  }

  removeDocument(id) {
    const doc = this.docs[id];
    if (!doc) return false;
    this.#adjustDomain(doc, -1);
    this.docs[id] = null;
    this.index.removeDocument(id);
    this.stateLoaded = false;
    return true;
  }

  #adjustDomain(doc, delta) {
    const domain = doc.domain || '';
    let stats = this.domainStats.get(domain);
    if (!stats) {
      stats = { count: 0, qualitySum: 0, averageQuality: 0 };
      this.domainStats.set(domain, stats);
    }
    stats.count = Math.max(0, stats.count + delta);
    stats.qualitySum = Math.max(0, stats.qualitySum + delta * (Number(doc.quality) || 0));
    stats.averageQuality = stats.count > 0 ? stats.qualitySum / stats.count : 0;
    if (stats.count === 0) this.domainStats.delete(domain);
  }

  #analyze(doc) {
    return [
      termFrequency(tokenize(doc.title || '', { limit: 4000 })),
      termFrequency(tokenize(doc.description || '', { limit: 4000 })),
      termFrequency(tokenize(doc.content || '', { limit: 60_000 })),
      termFrequency(
        (doc.keywords || []).flatMap((keyword) => tokenize(keyword, { limit: 8 }))
      )
    ];
  }

  getStats() {
    let domains = 0;
    for (const stats of this.domainStats.values()) if (stats.count > 0) domains += 1;
    return {
      documents: this.index.docCount,
      terms: this.index.postings.size,
      domains
    };
  }

  search(rawQuery, options = {}) {
    const started = performance.now();
    const limit = options.limit ?? this.config.defaultLimit;
    const offset = options.offset ?? 0;
    const { terms: queryTerms, phrases, raw } = parseQuery(rawQuery);

    if (queryTerms.length === 0) {
      return { query: raw, terms: [], total: 0, results: [], tookMs: performance.now() - started };
    }

    const k1 = this.config.k1;
    const b = this.config.b;
    const boosts = this.config.fieldBoosts;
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
      const prefixApplies = prefixEnabled && (termIndex === queryTerms.length - 1 || !exact);
      if (prefixApplies) {
        const expansions = this.index.termsWithPrefix(term, this.config.prefix?.maxExpansions ?? 8);
        const weight = this.config.prefix?.weight ?? 0.55;
        for (const expansion of expansions) {
          if (seenVariants.has(expansion)) continue;
          seenVariants.add(expansion);
          variants.push({ term: expansion, weight });
        }
      }

      const matchedDocs = new Set();
      for (const variant of variants) {
        const posting = this.index.getPosting(variant.term);
        if (!posting) continue;
        const idfValue = idf(posting.size, this.index.docCount);
        for (const [docId, packed] of posting) {
          const doc = this.docs[docId];
          if (!doc) continue;
          matchedDocs.add(docId);
          const lengths = this.index.getFieldLengths(docId);
          const titleTf = unpackField(packed, 0);
          const descriptionTf = unpackField(packed, 1);
          const bodyTf = unpackField(packed, 2);
          const keywordTf = unpackField(packed, 3);

          const weighted =
            normalizedTermWeight(titleTf, lengths[0], this.index.averageLength(0), boosts.title, k1, b) +
            normalizedTermWeight(descriptionTf, lengths[1], this.index.averageLength(1), boosts.description, k1, b) +
            normalizedTermWeight(bodyTf, lengths[2], this.index.averageLength(2), boosts.body, k1, b) +
            normalizedTermWeight(keywordTf, lengths[3], this.index.averageLength(3), boosts.keywords, k1, b);

          const contribution = idfValue * bm25FromWeight(weighted, k1) * variant.weight;
          scores.set(docId, (scores.get(docId) || 0) + contribution);

          let docTerms = matched.get(docId);
          if (!docTerms) {
            docTerms = new Set();
            matched.set(docId, docTerms);
          }
          docTerms.add(termIndex);
        }
      }

      termInfo.push({ term, docs: matchedDocs.size });
    }

    const now = Date.now();
    const ranked = [];
    for (const [docId, baseScore] of scores) {
      const doc = this.docs[docId];
      if (!doc) continue;
      let score = baseScore;

      const matchedTerms = matched.get(docId);
      const coverage = matchedTerms.size / queryTerms.length;
      score += coverage * coverage * 2.5;

      const domainStats = this.domainStats.get(doc.domain || '');
      if (domainStats) score += domainAuthority(domainStats.count, domainStats.averageQuality);

      const normalizedDomain = normalizeText(doc.domain || '');
      for (const term of queryTerms) {
        if (normalizedDomain.includes(term)) score += 0.35;
      }
      score += freshnessBoost(doc.publishedAt, now);

      ranked.push({ docId, score, coverage });
    }

    if (ranked.length === 0) {
      return { query: raw, terms: termInfo, total: 0, results: [], tookMs: performance.now() - started };
    }

    ranked.sort((a, b2) => b2.score - a.score || b2.coverage - a.coverage);

    if (phrases.length > 0 || queryTerms.length > 1) {
      const inspectCount = Math.min(ranked.length, phrases.length > 0 ? 40 : 120);
      for (let i = 0; i < inspectCount; i += 1) {
        const entry = ranked[i];
        const doc = this.docs[entry.docId];
        const title = normalizeText(doc.title || '');
        const description = normalizeText(doc.description || '');
        for (const phrase of phrases) {
          if (title.includes(phrase)) entry.score += 4;
          else if (description.includes(phrase)) entry.score += 2;
          else if (normalizeText(doc.content || '').includes(phrase)) entry.score += 0.5;
        }
        if (queryTerms.length > 1) {
          const titleTokens = new Set(tokenize(doc.title || ''));
          const descriptionTokens = new Set(tokenize(doc.description || ''));
          let titleMatches = 0;
          let descriptionMatches = 0;
          for (const term of queryTerms) {
            if ([...titleTokens].some((token) => token === term || (term.length >= 3 && token.startsWith(term)))) titleMatches += 1;
            else if ([...descriptionTokens].some((token) => token === term || (term.length >= 3 && token.startsWith(term)))) descriptionMatches += 1;
          }
          entry.score += Math.min(1, titleMatches / queryTerms.length) * 0.9;
          entry.score += Math.min(1, descriptionMatches / queryTerms.length) * 0.3;
        }
      }
      ranked.sort((a, b2) => b2.score - a.score || b2.coverage - a.coverage);
    }

    const seenContent = new Set();
    const seenCanonical = new Set();
    const unique = [];
    for (const entry of ranked) {
      const doc = this.docs[entry.docId];
      if (!doc) continue;
      if (doc.contentHash && seenContent.has(doc.contentHash)) continue;
      const canonical = doc.canonicalUrl || doc.url;
      if (seenCanonical.has(canonical)) continue;
      if (doc.contentHash) seenContent.add(doc.contentHash);
      seenCanonical.add(canonical);
      unique.push({ ...entry, doc });
    }

    unique.sort((a, b2) => {
      if (b2.score !== a.score) return b2.score - a.score;
      const qa = Number(a.doc.quality) || 0;
      const qb = Number(b2.doc.quality) || 0;
      if (qb !== qa) return qb - qa;
      return String(a.doc.url).localeCompare(String(b2.doc.url));
    });

    const results = unique.slice(offset, offset + limit).map((entry) => {
      const doc = entry.doc;
      return {
        title: doc.title || doc.url,
        description: doc.description || '',
        snippet: makeSnippet(doc, queryTerms),
        url: doc.url,
        domain: doc.domain,
        language: doc.language || null,
        indexedAt: doc.indexedAt,
        publishedAt: doc.publishedAt || null,
        httpStatus: doc.httpStatus,
        score: roundScore(entry.score)
      };
    });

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
      docKeys: this.docs.map((doc) => (doc ? documentKey(doc) : null)),
      index: this.index.serializeState()
    };
  }

  loadState(state) {
    if (!state || state.version !== STATE_VERSION) throw new Error('versão do cache de busca incompatível');
    if (!Array.isArray(state.docKeys) || state.docKeys.length !== this.docs.length) {
      throw new Error('cache de busca não corresponde ao índice canônico');
    }
    for (let i = 0; i < this.docs.length; i += 1) {
      const expected = state.docKeys[i];
      const current = this.docs[i] ? documentKey(this.docs[i]) : null;
      if (expected !== current) throw new Error('cache de busca desatualizado');
    }
    this.index.loadState(state.index);
    if (this.index.docCount !== this.docs.filter(Boolean).length) {
      throw new Error('contagem de documentos inconsistente no cache');
    }
    this.#rebuildDomainStats();
    this.stateLoaded = true;
  }
}
