import { InvertedIndex, unpackField } from './inverted-index.js';
import { parseQuery, tokenize, termFrequency, makeSnippet, normalizeText, STOPWORDS, synonymVariants } from './tokenizer.js';
import {
  idf,
  normalizedTermWeight,
  bm25FromWeight,
  freshnessBoost,
  domainAuthority,
  roundScore
} from './ranking.js';

const STATE_VERSION = 3;

function documentKey(doc) {
  return `${doc.url}\u0000${doc.indexedAt || ''}\u0000${doc.contentHash || ''}`;
}

const GENERIC_TITLE_RE = /^(ultimas|ultimas noticias|noticias|home|homepage|pagina inicial|portal|quem e quem|fale conosco|termos de uso|politica de privacidade)(\s|$)/;

function pathSegments(url) {
  try {
    return new URL(url).pathname.split('/').filter(Boolean);
  } catch {
    return [];
  }
}

// Homepages and section hubs compete with articles on body-term density alone.
// Penalize them structurally so specific pages win ties and near-ties.
export function pagePenaltyFactor(doc, ranking = {}) {
  const homepage = ranking.homepagePenalty ?? 0.35;
  const section = ranking.sectionPenalty ?? 0.55;
  const genericTitle = ranking.genericTitlePenalty ?? 0.75;
  const segments = pathSegments(doc.url || '');
  let factor = 1;
  if (segments.length === 0) factor *= homepage;
  else if (segments.length === 1) factor *= section;

  const title = normalizeText(doc.title || '').trim();
  const domain = normalizeText(doc.domain || '');
  const brand = domain.replace(/^www\./, '').split('.')[0] || '';
  if (!title || title === brand || title === domain || GENERIC_TITLE_RE.test(title)) {
    factor *= genericTitle;
  }
  return factor;
}

function termMatchesToken(token, term) {
  // Prefix match doubles as light stemming, capped so 'bolo' does not
  // match 'bolsonaro' (length gap 5) while 'programacao' still matches
  // 'programacoes' (gap 1).
  return token === term
    || (term.length >= 3 && token.length - term.length <= 3 && token.startsWith(term));
}

// Smallest token span covering every term (Infinity when any term absent).
export function minWindowSpan(tokens, terms) {
  if (!tokens?.length || !terms?.length) return Infinity;
  const positions = [];
  for (let ti = 0; ti < terms.length; ti += 1) {
    const term = terms[ti];
    let idx = tokens.indexOf(term);
    if (idx === -1 && term.length >= 3) {
      for (let pos = 0; pos < tokens.length; pos += 1) {
        if (termMatchesToken(tokens[pos], term)) positions.push([pos, ti]);
      }
      continue;
    }
    while (idx !== -1) {
      positions.push([idx, ti]);
      idx = tokens.indexOf(term, idx + 1);
    }
  }
  if (positions.length < terms.length) return Infinity;
  positions.sort((a, b) => a[0] - b[0]);
  const counts = new Array(terms.length).fill(0);
  let distinct = 0;
  let left = 0;
  let best = Infinity;
  for (let right = 0; right < positions.length; right += 1) {
    if (counts[positions[right][1]] === 0) distinct += 1;
    counts[positions[right][1]] += 1;
    while (distinct === terms.length) {
      best = Math.min(best, positions[right][0] - positions[left][0] + 1);
      counts[positions[left][1]] -= 1;
      if (counts[positions[left][1]] === 0) distinct -= 1;
      left += 1;
    }
  }
  return best;
}

// Minimal-window proximity: 1 when all query terms are adjacent, drops as
// the smallest span covering every term grows. Returns 0 if any term absent.
export function proximityFactor(tokens, terms) {
  const span = minWindowSpan(tokens, terms);
  return Number.isFinite(span) ? terms.length / span : 0;
}

function normalizedWordString(text, limit = Infinity) {
  return ` ${tokenize(text || '', { expandTechnicalParts: false, limit }).join(' ')} `;
}

function fieldContainsPhrase(wordString, phraseTokens) {
  return wordString.includes(` ${phraseTokens.join(' ')} `);
}

const NAME_PARTICLES = new Set(['de', 'da', 'do', 'dos', 'das', 'di', 'la', 'le', 'von', 'van', 'der', 'den', 'ten', 'ter', 'e', 'y']);

// Longest run of capitalized words in the raw query (allowing lowercase
// particles between them), restricted to actual query terms. General
// proper-name detection — no name-specific logic.
export function detectProperNameTerms(raw, queryTerms) {
  const withoutQuotes = String(raw ?? '').replace(/["“][^"”]*["”]/g, ' ');
  const wanted = new Set(queryTerms || []);
  const words = withoutQuotes.match(/[\p{L}][\p{L}\p{N}'’-]*/gu) || [];
  let best = [];
  let current = [];
  for (const word of words) {
    const normalized = normalizeText(word);
    const capitalized = /^\p{Lu}/u.test(word);
    if (capitalized) {
      if (wanted.has(normalized) && !current.includes(normalized)) current.push(normalized);
    } else if (!(STOPWORDS.has(normalized) || NAME_PARTICLES.has(normalized))) {
      if (current.length > best.length) best = current;
      current = [];
    }
  }
  if (current.length > best.length) best = current;
  return best;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Smallest char span covering every term in normalized body text, using
// boundary-aware regex occurrences (native scan, no full tokenization).
// Stem allowance matches termMatchesToken (prefix diff <= 3).
export function bodyMinCharSpan(content, terms) {
  let text = normalizeText(content || '');
  if (text.length > 60_000) text = text.slice(0, 60_000);
  if (!text || !terms?.length) return Infinity;
  const positions = [];
  for (let ti = 0; ti < terms.length; ti += 1) {
    const term = terms[ti];
    const boundary = /^[\p{L}\p{N}]/u.test(term) ? '(?<![\\p{L}\\p{N}])' : '';
    const re = new RegExp(`${boundary}${escapeRegExp(term)}[\\p{L}\\p{N}]*`, 'gu');
    let match;
    let found = 0;
    while ((match = re.exec(text)) !== null) {
      if (match[0].length - term.length <= 3) {
        positions.push([match.index, ti]);
        found += 1;
      }
      if (match[0].length === 0) re.lastIndex += 1;
    }
    if (found === 0) return Infinity;
  }
  positions.sort((a, b) => a[0] - b[0]);
  const counts = new Array(terms.length).fill(0);
  let distinct = 0;
  let left = 0;
  let best = Infinity;
  for (let right = 0; right < positions.length; right += 1) {
    if (counts[positions[right][1]] === 0) distinct += 1;
    counts[positions[right][1]] += 1;
    while (distinct === terms.length) {
      best = Math.min(best, positions[right][0] - positions[left][0]);
      counts[positions[left][1]] -= 1;
      if (counts[positions[left][1]] === 0) distinct -= 1;
      left += 1;
    }
  }
  return best;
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
    const matchedExact = new Map();
    const evidence = new Map();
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

      // True synonyms expand as lower-weight variants (query-time only).
      const synonymWeight = this.config.ranking?.synonymWeight ?? 0.55;
      for (const synonym of synonymVariants(term)) {
        if (seenVariants.has(synonym)) continue;
        if (!this.index.getPosting(synonym)) continue;
        seenVariants.add(synonym);
        variants.push({ term: synonym, weight: synonymWeight });
      }

      const prefixEnabled = this.config.prefix?.enabled !== false
        && term.length >= (this.config.prefix?.minLength ?? 3);
      const prefixApplies = prefixEnabled && (termIndex === queryTerms.length - 1 || !exact);
      if (prefixApplies) {
        const expansions = this.index.termsWithPrefix(term, this.config.prefix?.maxExpansions ?? 8);
        const weight = this.config.prefix?.weight ?? 0.55;
        for (const expansion of expansions) {
          if (seenVariants.has(expansion)) continue;
          // Stem guard: reject long expansions such as bolo -> bolsonaro.
          if (expansion.length - term.length > 3) continue;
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

          let docEvidence = evidence.get(docId);
          if (!docEvidence) {
            docEvidence = { title: 0, description: 0, body: 0, keywords: 0 };
            evidence.set(docId, docEvidence);
          }
          docEvidence.title += titleTf;
          docEvidence.description += descriptionTf;
          docEvidence.body += bodyTf;
          docEvidence.keywords += keywordTf;

          let docTerms = matched.get(docId);
          if (!docTerms) {
            docTerms = new Set();
            matched.set(docId, docTerms);
          }
          docTerms.add(termIndex);
          if (variant.term === term) {
            let exactTerms = matchedExact.get(docId);
            if (!exactTerms) {
              exactTerms = new Set();
              matchedExact.set(docId, exactTerms);
            }
            exactTerms.add(termIndex);
          }
        }
      }

      termInfo.push({ term, docs: matchedDocs.size });
    }

    const ranking = this.config.ranking || {};
    const now = Date.now();
    let ranked = [];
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

      ranked.push({ docId, score, coverage, matchedCount: matchedTerms.size, exactCount: matchedExact.get(docId)?.size || 0 });
    }

    // Multi-term precision gate: a 2-term query needs both terms somewhere;
    // longer queries need at least half. Exact matches gate first (prefix
    // stems such as bolo/bolsonaro must not satisfy the gate); if no exact
    // survivor exists, stem matches gate instead. No ungated fallback:
    // documents matching only one term of a multi-term query are excluded,
    // even when that empties the result set.
    if (queryTerms.length > 1 && ranked.length > 0) {
      const required = queryTerms.length === 2 ? 2 : Math.ceil(queryTerms.length / 2);
      const exactGated = ranked.filter((entry) => entry.exactCount >= required);
      ranked = exactGated.length > 0
        ? exactGated
        : ranked.filter((entry) => entry.matchedCount >= required);
    }

    // Proximity gate: terms must co-occur within a small window in some
    // field. Strict (zero results when nothing passes) for proper-name
    // queries and queries of up to 3 terms; longer queries fall back to
    // the coverage-gated set to protect recall on descriptive queries.
    if (queryTerms.length > 1 && ranked.length > 0) {
      const nameTerms = detectProperNameTerms(raw, queryTerms);
      const isNameQuery = nameTerms.length >= 2;
      const gateTerms = isNameQuery ? nameTerms : queryTerms;
      const thresholdTokens = isNameQuery
        ? (ranking.nameProximityWindow ?? 10)
        : Math.max(ranking.proximityGateBase ?? 12, gateTerms.length * (ranking.proximityGatePerTerm ?? 4));
      const thresholdChars = thresholdTokens * 9;
      const survivors = [];
      for (const entry of ranked) {
        const doc = this.docs[entry.docId];
        if (!doc) continue;
        const titleSpan = minWindowSpan(tokenize(doc.title || '', { limit: 400 }), gateTerms);
        const descriptionSpan = titleSpan <= thresholdTokens
          ? titleSpan
          : minWindowSpan(tokenize(doc.description || '', { limit: 400 }), gateTerms);
        if (titleSpan <= thresholdTokens || descriptionSpan <= thresholdTokens
          || bodyMinCharSpan(doc.content || '', gateTerms) <= thresholdChars) {
          survivors.push(entry);
        }
      }
      if (survivors.length > 0) {
        ranked = survivors;
      } else if (isNameQuery || queryTerms.length <= 3) {
        ranked = [];
      }
    }

    if (ranked.length === 0) {
      return { query: raw, terms: termInfo, total: 0, results: [], tookMs: performance.now() - started };
    }

    ranked.sort((a, b2) => b2.score - a.score || b2.coverage - a.coverage);

    if (phrases.length > 0 || queryTerms.length > 1) {
      const phraseBoosts = ranking.phraseBoosts || {};
      const proximityBoosts = ranking.proximityBoosts || {};
      const titleCoverageBoost = ranking.titleCoverageBoost ?? 2.2;
      const descriptionCoverageBoost = ranking.descriptionCoverageBoost ?? 0.9;
      const phraseTokenLists = phrases
        .map((phrase) => tokenize(phrase, { expandTechnicalParts: false }))
        .filter((tokens) => tokens.length > 0);
      const hasPhrases = phraseTokenLists.length > 0;
      // Phrase checks scan further (exact match can sit below the top 120);
      // title/description coverage and proximity stay on the top 120, with
      // body proximity limited to the top 10 for cost (body tokenization dominates).
      const inspectCount = Math.min(ranked.length, hasPhrases ? 500 : 120);
      const phraseSurvivors = hasPhrases ? new Set() : null;
      for (let i = 0; i < inspectCount; i += 1) {
        const entry = ranked[i];
        const doc = this.docs[entry.docId];
        let titleWords = null;
        let descriptionWords = null;
        let contentWords = null;
        if (hasPhrases) {
          titleWords = normalizedWordString(doc.title || '');
          descriptionWords = normalizedWordString(doc.description || '');
          contentWords = normalizedWordString(doc.content || '', 20_000);
          const matchesAll = phraseTokenLists.every((tokens) =>
            fieldContainsPhrase(titleWords, tokens)
            || fieldContainsPhrase(descriptionWords, tokens)
            || fieldContainsPhrase(contentWords, tokens));
          if (!matchesAll) continue;
          phraseSurvivors.add(entry.docId);
          for (const tokens of phraseTokenLists) {
            if (fieldContainsPhrase(titleWords, tokens)) entry.score += phraseBoosts.title ?? 4;
            else if (fieldContainsPhrase(descriptionWords, tokens)) entry.score += phraseBoosts.description ?? 2;
            else entry.score += phraseBoosts.body ?? 0.5;
          }
        }
        if (queryTerms.length > 1 && i < 120) {
          const titleTokens = tokenize(doc.title || '', { expandTechnicalParts: false });
          const descriptionTokens = tokenize(doc.description || '', { expandTechnicalParts: false });
          let titleMatches = 0;
          let descriptionMatches = 0;
          for (const term of queryTerms) {
            if (titleTokens.some((token) => termMatchesToken(token, term))) titleMatches += 1;
            else if (descriptionTokens.some((token) => termMatchesToken(token, term))) descriptionMatches += 1;
          }
          entry.score += Math.min(1, titleMatches / queryTerms.length) * titleCoverageBoost;
          entry.score += Math.min(1, descriptionMatches / queryTerms.length) * descriptionCoverageBoost;

          entry.score += proximityFactor(titleTokens, queryTerms) * (proximityBoosts.title ?? 2);
          entry.score += proximityFactor(descriptionTokens, queryTerms) * (proximityBoosts.description ?? 1);
          if (i < 10) {
            const bodyTokens = tokenize(doc.content || '', { expandTechnicalParts: false, limit: 3_000 });
            entry.score += proximityFactor(bodyTokens, queryTerms) * (proximityBoosts.body ?? 0.6);
          }
        }
      }
      ranked.sort((a, b2) => b2.score - a.score || b2.coverage - a.coverage);
      // Quoted phrases are exact: only documents containing every phrase as a
      // contiguous token sequence survive. No fallback when nothing matches.
      if (hasPhrases) ranked = ranked.filter((entry) => phraseSurvivors.has(entry.docId));
    }

    // Specificity penalty: demote homepages, section hubs and generic titles
    // relative to specific articles. Applied to every candidate, so ordering
    // among same-type pages is unchanged. Also demote very short body pages
    // whose title and description contain no query term: their BM25 length
    // normalization inflates scattered body mentions (hub headline lists).
    if (ranked.length > 0) {
      const avgBodyLength = this.index.averageLength(2);
      const shortBodyPenalty = ranking.shortBodyPenalty ?? 0.45;
      for (const entry of ranked) {
        const doc = this.docs[entry.docId];
        if (!doc) continue;
        entry.score *= pagePenaltyFactor(doc, ranking);
        const bodyLength = this.index.getFieldLengths(entry.docId)[2] || 0;
        if (avgBodyLength > 0 && bodyLength > 0 && bodyLength < avgBodyLength * 0.5) {
          const metaTokens = tokenize(`${doc.title || ''} ${doc.description || ''}`, { expandTechnicalParts: false });
          const inMeta = queryTerms.some((term) => metaTokens.some((token) => termMatchesToken(token, term)));
          if (!inMeta) entry.score *= shortBodyPenalty;
        }
      }
      ranked.sort((a, b2) => b2.score - a.score || b2.coverage - a.coverage);
    }

    // Relevance floor: presence of a term only as an incidental body
    // mention (no title/description/keyword match) is penalized; for
    // single-term queries a lone body mention is dropped entirely.
    // Preferring zero results over clearly incidental pages.
    if (ranked.length > 0) {
      const bodyOnlyPenalty = ranking.bodyOnlyPenalty ?? 0.6;
      const kept = [];
      for (const entry of ranked) {
        const ev = evidence.get(entry.docId);
        const hasMeta = ev && (ev.title > 0 || ev.description > 0 || ev.keywords > 0);
        if (!hasMeta) {
          // Lone mention in a long body is incidental; a lone mention in a
          // short topical body (high density) is kept, penalized.
          const bodyLength = this.index.getFieldLengths(entry.docId)[2] || 0;
          if (queryTerms.length === 1 && ev && ev.body <= 1 && bodyLength >= 100) continue;
          entry.score *= bodyOnlyPenalty;
        }
        kept.push(entry);
      }
      ranked = kept;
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
