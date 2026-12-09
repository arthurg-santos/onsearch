import { InvertedIndex, unpackField } from '../search/inverted-index.js';
import { parseQuery, tokenize, termFrequency, synonymVariants } from '../search/tokenizer.js';
import { idf, normalizedTermWeight, bm25FromWeight, roundScore } from '../search/ranking.js';
import { detectProperNameTerms, minWindowSpan, proximityFactor } from '../search/engine.js';

const STATE_VERSION = 4;

const GENERIC_TOKENS = new Set([
  'logo', 'logotipo', 'icon', 'icone', 'avatar', 'placeholder', 'spinner',
  'loading', 'pixel', 'blank', 'spacer', 'decorative', 'decorativo', 'decoracao'
]);

function urlTokens(url, { expandTechnicalParts = true, limit = 200 } = {}) {
  try {
    const parsed = new URL(url);
    let pathname = parsed.pathname;
    try {
      pathname = decodeURIComponent(pathname);
    } catch { /* mantém o caminho codificado */ }
    return tokenize(`${pathname} ${parsed.search}`, { limit, expandTechnicalParts });
  } catch {
    return [];
  }
}

function imageKey(image) {
  return `${image.imageUrl}\u0000${image.pageUrl || ''}`;
}

// Dedup identity ignoring rendition size: same photo at different
// resolutions/widths collapses to one result (best scored wins).
export function imageDedupKey(imageUrl) {
  try {
    const parsed = new URL(imageUrl);
    for (const param of ['w', 'h', 'width', 'height', 'size', 'resize']) parsed.searchParams.delete(param);
    parsed.pathname = parsed.pathname
      .replace(/[-_]\d{2,4}x\d{2,4}(?=\.[a-z0-9]+$)/i, '')
      .replace(/[-_](small|medium|large|thumb|thumbnail|mini)(?=\.[a-z0-9]+$)/i, '')
      .replace(/@\d+x\d+(?=\.[a-z0-9]+$)/i, '');
    return `${parsed.origin}${parsed.pathname.toLowerCase()}?${parsed.searchParams.toString()}`;
  } catch {
    return String(imageUrl || '');
  }
}

function hasTinyRendition(imageUrl) {
  const url = String(imageUrl || '');
  const param = url.match(/[?&](?:w|h)=(\d{1,3})(?:&|$)/);
  if (param && Number(param[1]) <= 80) return true;
  const sized = url.match(/[-_](\d{2,3})x(\d{2,3})(?:\.|@|[-_?])/i);
  if (sized && Number(sized[1]) <= 80 && Number(sized[2]) <= 80) return true;
  return false;
}

// Ordered span: terms must appear in query order; greedy earliest fit.
function orderedSpan(tokens, terms) {
  if (!tokens?.length || !terms?.length) return Infinity;
  let pos = -1;
  let first = -1;
  for (let ti = 0; ti < terms.length; ti += 1) {
    let found = -1;
    for (let i = pos + 1; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token === terms[ti] || (terms[ti].length >= 3 && token.startsWith(terms[ti]) && token.length - terms[ti].length <= 3)) {
        found = i;
        break;
      }
    }
    if (found === -1) return Infinity;
    if (first === -1) first = found;
    pos = found;
  }
  return pos - first + 1;
}

export class ImageEngine {
  constructor(config, images = [], options = {}) {
    this.config = config;
    this.images = images;
    this.index = new InvertedIndex();
    // Optional in-memory page info (title/description/content) keyed by
    // page URL, supplied by IndexManager from sites.json. Never persisted
    // into image records or images.json.
    this.pageInfoByUrl = options.pageInfoByUrl || new Map();
  }

  setPageInfo(pageUrls, info) {
    for (const url of pageUrls || []) {
      if (!url) continue;
      if (info) this.pageInfoByUrl.set(url, info);
      else this.pageInfoByUrl.delete(url);
    }
  }

  #pageInfoFor(image) {
    if (image.pageTitle || image.pageDescription || image.pageContext || image.pageContent) {
      return {
        title: image.pageTitle || '',
        description: image.pageDescription || '',
        context: image.pageContext || '',
        content: image.pageContent || ''
      };
    }
    return this.pageInfoByUrl.get(image.pageUrl || '') || null;
  }

  #contextExcerpt(image, info) {
    if (!info) return '';
    if (info.context) return info.context;
    const content = info.content || '';
    const alt = String(image.alt || '').trim();
    if (!alt || !content) return '';
    const idx = content.toLowerCase().indexOf(alt.toLowerCase());
    if (idx < 0) return '';
    const start = Math.max(0, idx - 240);
    const end = Math.min(content.length, idx + alt.length + 240);
    return content.slice(start, end);
  }

  #analyze(image) {
    const altTokens = tokenize(image.alt || '', { limit: 500 });
    const info = this.#pageInfoFor(image);
    const pageContextTokens = [
      ...urlTokens(image.pageUrl || ''),
      ...(info ? tokenize(info.title || '', { limit: 200 }) : []),
      ...(info ? tokenize(info.description || '', { limit: 400 }) : []),
      ...(info ? tokenize(this.#contextExcerpt(image, info), { limit: 300 }) : [])
    ];
    const domain = tokenize(image.domain || '', { limit: 30 });
    const imageUrl = urlTokens(image.imageUrl || '');
    return [
      termFrequency(altTokens),
      termFrequency(pageContextTokens),
      termFrequency(domain),
      termFrequency(imageUrl)
    ];
  }

  #fieldSequences(image) {
    const info = this.#pageInfoFor(image);
    return {
      alt: tokenize(image.alt || '', { limit: 200, expandTechnicalParts: false }),
      title: tokenize(info?.title || '', { limit: 200, expandTechnicalParts: false }),
      description: tokenize(info?.description || '', { limit: 400, expandTechnicalParts: false }),
      context: tokenize(info ? this.#contextExcerpt(image, info) : '', { limit: 300, expandTechnicalParts: false }),
      page: urlTokens(image.pageUrl || '', { limit: 200, expandTechnicalParts: false }),
      image: urlTokens(image.imageUrl || '', { limit: 200, expandTechnicalParts: false })
    };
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

    const ranking = this.config.ranking?.images || {};
    const k1 = 1.2;
    const b = 0.55;
    const boosts = [3.4, 1.6, 1.4, 0.8];
    const scores = new Map();
    const matched = new Map();
    const matchedExact = new Map();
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
      const synonymWeight = this.config.ranking?.images?.synonymWeight ?? this.config.ranking?.synonymWeight ?? 0.55;
      for (const synonym of synonymVariants(term)) {
        if (seenVariants.has(synonym)) continue;
        if (!this.index.getPosting(synonym)) continue;
        seenVariants.add(synonym);
        variants.push({ term: synonym, weight: synonymWeight });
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
          if (variant.term === term) {
            let exactTerms = matchedExact.get(imageId);
            if (!exactTerms) {
              exactTerms = new Set();
              matchedExact.set(imageId, exactTerms);
            }
            exactTerms.add(termIndex);
          }
        }
      }
      termInfo.push({ term, docs: matchedDocs.size });
    }

    const multi = queryTerms.length > 1;
    const nameTerms = multi ? detectProperNameTerms(raw, queryTerms) : [];
    const isNameQuery = nameTerms.length >= 2;

    let ranked = [];
    for (const [imageId, baseScore] of scores) {
      const image = this.images[imageId];
      if (!image) continue;
      const matchedCount = matched.get(imageId)?.size || 0;
      const exactCount = matchedExact.get(imageId)?.size || 0;
      const coverage = matchedCount / queryTerms.length;
      let score = baseScore + coverage * coverage * 1.6;
      if (multi && coverage === 1) score += ranking.fullCoverageBonus ?? 1.5;
      const domain = String(image.domain || '').toLowerCase();
      for (const term of queryTerms) if (domain.includes(term)) score += 0.3;
      ranked.push({ imageId, score, matchedCount, exactCount, coverage });
    }

    // Coverage gate: multi-term queries need real co-occurrence. Proper
    // names need every name term; other queries need both terms (2-term)
    // or at least half, minimum 2 — single-term-only matches are excluded.
    if (multi && ranked.length > 0) {
      const required = isNameQuery
        ? nameTerms.length
        : queryTerms.length === 2 ? 2 : Math.max(2, Math.ceil(queryTerms.length / 2));
      const countKey = isNameQuery ? 'exactCount' : null;
      let gated = countKey
        ? ranked.filter((entry) => entry[countKey] >= required && entry.matchedCount >= 2)
        : [];
      if (!countKey) {
        const exactGated = ranked.filter((entry) => entry.exactCount >= required);
        gated = exactGated.length > 0
          ? exactGated
          : ranked.filter((entry) => entry.matchedCount >= required);
      } else if (gated.length === 0) {
        // Name terms present only as capped stems: fall back to matched set
        // restricted to images matching at least the required name terms.
        gated = ranked.filter((entry) => entry.matchedCount >= required);
      }
      ranked = gated;
    }

    // Proximity/order gate over alt, page title, description, context,
    // page path and image URL sequences. Strict for proper names and
    // queries up to 3 terms; longer queries fall back to coverage set.
    const sequenceCache = new Map();
    const sequencesFor = (imageId) => {
      let seqs = sequenceCache.get(imageId);
      if (!seqs) {
        seqs = this.#fieldSequences(this.images[imageId]);
        sequenceCache.set(imageId, seqs);
      }
      return seqs;
    };
    if (multi && ranked.length > 0) {
      const gateTerms = isNameQuery ? nameTerms : queryTerms;
      const threshold = isNameQuery
        ? (ranking.nameProximityWindow ?? 10)
        : Math.max(ranking.proximityGateBase ?? 12, gateTerms.length * (ranking.proximityGatePerTerm ?? 4));
      const survivors = [];
      for (const entry of ranked) {
        const seqs = sequencesFor(entry.imageId);
        const pass = [seqs.alt, seqs.title, seqs.description, seqs.context, seqs.page, seqs.image]
          .some((tokens) => minWindowSpan(tokens, gateTerms) <= threshold);
        if (pass) survivors.push(entry);
      }
      if (survivors.length > 0) {
        ranked = survivors;
      } else if (isNameQuery || queryTerms.length <= 3) {
        ranked = [];
      }
    }

    // Relevance boosts and quality penalties.
    const queryTermSet = new Set(queryTerms);
    for (const entry of ranked) {
      const image = this.images[entry.imageId];
      if (!image) continue;
      if (multi) {
        const seqs = sequencesFor(entry.imageId);
        const prox = ranking.proximityBoosts || {};
        entry.score += proximityFactor(seqs.alt, queryTerms) * (prox.alt ?? 2.2);
        entry.score += proximityFactor(seqs.title, queryTerms) * (prox.title ?? 1.8);
        entry.score += proximityFactor(seqs.description, queryTerms) * (prox.description ?? 1);
        entry.score += proximityFactor(seqs.context, queryTerms) * (prox.context ?? 0.8);
        entry.score += proximityFactor(seqs.page, queryTerms) * (prox.page ?? 0.7);
        entry.score += proximityFactor(seqs.image, queryTerms) * (prox.image ?? 0.6);
        const orderThreshold = Math.max(12, queryTerms.length * 4);
        if (orderedSpan(seqs.alt, queryTerms) <= orderThreshold) entry.score += ranking.orderedBonus ?? 0.8;
        if (orderedSpan(seqs.title, queryTerms) <= orderThreshold) entry.score += (ranking.orderedBonus ?? 0.8) * 0.6;
      }

      const alt = String(image.alt || '').trim();
      if (!alt) {
        entry.score *= ranking.noAltPenalty ?? 0.55;
      } else if (multi) {
        const altTokenCount = tokenize(alt, { limit: 50, expandTechnicalParts: false }).length;
        if (altTokenCount < 3) entry.score *= ranking.shortAltPenalty ?? 0.75;
      }

      const seqs = sequencesFor(entry.imageId);
      const genericHit = [...seqs.alt, ...seqs.image, ...seqs.page]
        .some((token) => GENERIC_TOKENS.has(token) && !queryTermSet.has(token));
      if (genericHit) entry.score *= ranking.genericPenalty ?? 0.45;
      if (hasTinyRendition(image.imageUrl)) entry.score *= ranking.tinyPenalty ?? 0.7;
    }

    // Evidence tiers and minimum relevance: an image is directly evidenced
    // by its own alt text or file name, weakly by nearby context, and only
    // globally by page title/description/path. Page-global-only images are
    // heavily penalized and dropped whenever any directly/nearly evidenced
    // candidate exists — a dog photo on a cat page must not rank for "gato".
    {
      const termMatches = (tokens, term) => {
        const synonyms = synonymVariants(term);
        return tokens.some((token) => token === term
          || synonyms.includes(token)
          || (term.length >= 3 && token.startsWith(term) && token.length - term.length <= 3));
      };
      const tiers = new Map();
      let anySupported = false;
      for (const entry of ranked) {
        const seqs = sequencesFor(entry.imageId);
        const direct = queryTerms.filter((term) => termMatches(seqs.alt, term) || termMatches(seqs.image, term));
        const near = direct.length === queryTerms.length
          ? []
          : queryTerms.filter((term) => !direct.includes(term) && termMatches(seqs.context, term));
        const supported = direct.length > 0 || near.length > 0;
        if (supported) anySupported = true;
        tiers.set(entry.imageId, { direct, near, supported });
      }
      const kept = [];
      for (const entry of ranked) {
        const tier = tiers.get(entry.imageId);
        if (!tier) continue;
        if (!tier.supported) {
          if (anySupported) continue;
          entry.score *= ranking.pageOnlyPenalty ?? 0.25;
        } else if (tier.direct.length === 0) {
          entry.score *= ranking.nearOnlyPenalty ?? 0.6;
        }
        kept.push(entry);
      }
      ranked = kept;
    }
    ranked.sort((a, b2) => b2.score - a.score);

    const seen = new Set();
    const unique = [];
    for (const entry of ranked) {
      const image = this.images[entry.imageId];
      if (!image) continue;
      const key = imageDedupKey(image.imageUrl);
      if (seen.has(key)) continue;
      seen.add(key);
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
