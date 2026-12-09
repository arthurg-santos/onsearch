const FIELD_BASE = 1024;
const FIELD_MAX = 1023;

function clampCount(value) {
  return value > FIELD_MAX ? FIELD_MAX : value;
}

export function packFields(counts) {
  let packed = 0;
  let multiplier = 1;
  for (let i = 0; i < 4; i += 1) {
    packed += clampCount(counts[i] || 0) * multiplier;
    multiplier *= FIELD_BASE;
  }
  return packed;
}

export function unpackField(packed, index) {
  let value = packed;
  for (let i = 0; i < index; i += 1) value = Math.floor(value / FIELD_BASE);
  return value % FIELD_BASE;
}

export class InvertedIndex {
  constructor() {
    this.postings = new Map();
    this.docTerms = new Map();
    this.fieldLengths = new Map();
    this.fieldTotals = [0, 0, 0, 0];
    this.docCount = 0;
    this.vocabularyCache = null;
  }

  addDocument(docId, fieldMaps) {
    this.removeDocument(docId);
    const lengths = [0, 0, 0, 0];
    const perTerm = new Map();

    for (let field = 0; field < 4; field += 1) {
      const map = fieldMaps[field];
      if (!map) continue;
      for (const [term, count] of map) {
        lengths[field] += count;
        let counts = perTerm.get(term);
        if (!counts) {
          counts = [0, 0, 0, 0];
          perTerm.set(term, counts);
        }
        counts[field] = count;
      }
    }

    for (const [term, counts] of perTerm) {
      let posting = this.postings.get(term);
      if (!posting) {
        posting = new Map();
        this.postings.set(term, posting);
        this.vocabularyCache = null;
      }
      posting.set(docId, packFields(counts));
    }

    this.docTerms.set(docId, new Set(perTerm.keys()));
    this.fieldLengths.set(docId, lengths);
    for (let field = 0; field < 4; field += 1) this.fieldTotals[field] += lengths[field];
    this.docCount += 1;
  }

  removeDocument(docId) {
    const terms = this.docTerms.get(docId);
    if (!terms) return false;
    for (const term of terms) {
      const posting = this.postings.get(term);
      if (!posting) continue;
      posting.delete(docId);
      if (posting.size === 0) {
        this.postings.delete(term);
        this.vocabularyCache = null;
      }
    }
    const lengths = this.fieldLengths.get(docId);
    if (lengths) {
      for (let field = 0; field < 4; field += 1) this.fieldTotals[field] -= lengths[field];
    }
    this.docTerms.delete(docId);
    this.fieldLengths.delete(docId);
    this.docCount = Math.max(0, this.docCount - 1);
    return true;
  }

  getPosting(term) {
    return this.postings.get(term);
  }

  getDocumentFrequency(term) {
    return this.postings.get(term)?.size ?? 0;
  }

  getFieldLengths(docId) {
    return this.fieldLengths.get(docId) || [0, 0, 0, 0];
  }

  averageLength(field) {
    return this.docCount > 0 ? this.fieldTotals[field] / this.docCount : 1;
  }

  termsWithPrefix(prefix, limit = 8) {
    if (prefix.length < 2) return [];
    if (!this.vocabularyCache) {
      this.vocabularyCache = [...this.postings.keys()].sort();
    }
    const vocabulary = this.vocabularyCache;
    let low = 0;
    let high = vocabulary.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (vocabulary[mid] < prefix) low = mid + 1;
      else high = mid;
    }
    const matches = [];
    for (let i = low; i < vocabulary.length && matches.length < limit; i += 1) {
      if (!vocabulary[i].startsWith(prefix)) break;
      if (vocabulary[i] === prefix) continue;
      matches.push(vocabulary[i]);
    }
    return matches;
  }

  serializeState() {
    return {
      postings: this.postings,
      docTerms: this.docTerms,
      fieldLengths: this.fieldLengths,
      fieldTotals: this.fieldTotals,
      docCount: this.docCount
    };
  }

  loadState(state) {
    if (!state || typeof state !== 'object') throw new Error('estado do índice inválido');
    if (!(state.postings instanceof Map)) throw new Error('postings inválido');
    if (!(state.docTerms instanceof Map)) throw new Error('docTerms inválido');
    if (!(state.fieldLengths instanceof Map)) throw new Error('fieldLengths inválido');
    if (!Array.isArray(state.fieldTotals) || state.fieldTotals.length !== 4) throw new Error('fieldTotals inválido');
    this.postings = state.postings;
    this.docTerms = state.docTerms;
    this.fieldLengths = state.fieldLengths;
    this.fieldTotals = state.fieldTotals;
    this.docCount = Number(state.docCount) || this.fieldLengths.size;
    this.vocabularyCache = null;
  }
}
