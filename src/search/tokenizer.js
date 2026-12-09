const WORD_RE = /[\p{L}\p{N}]+/gu;
const MARK_RE = /\p{M}+/gu;
const MAX_TOKEN_LENGTH = 64;
// Technical tokens stay whole: c++, c#, .net, node.js, 20.11, 100%, 13,75%.
// Alternatives are tried in order, so the plain word pattern comes last.
const TOKEN_RE = /[\p{L}\p{N}]+(?:\+\+\d*|#|%)|\d+(?:[.,]\d+)+(?:%)?|\.[\p{L}][\p{L}\p{N}]*(?:\+\+\d*|#)?|[\p{L}\p{N}]+(?:\.[\p{L}\p{N}]+)+(?:\+\+\d*|#|%)?|[\p{L}\p{N}]+/gu;

export function isTechnicalToken(token) {
  return /[+#%]/.test(token) || token.startsWith('.') || /^\d+[.,]\d+/.test(token)
    || /^[\p{L}\p{N}]+(?:\.[\p{L}\p{N}]+)+$/u.test(token);
}

function splitTechnicalParts(token) {
  // c++, c# and percents match only as a unit; dotted/version tokens also
  // contribute their parts so plain queries ('node', 'net') still find them.
  if (/[+#%]/.test(token)) return token.includes('.') && !/%$/.test(token) ? [...token.matchAll(new RegExp(WORD_RE.source, 'gu'))].map((m) => m[0]) : [];
  const parts = [...token.matchAll(new RegExp(WORD_RE.source, 'gu'))].map((m) => m[0]);
  // 'asp.net' also contributes '.net', so a '.NET' query finds ASP.NET pages.
  const dotSuffix = token.match(/\.([\p{L}][\p{L}\p{N}]*)$/u);
  if (dotSuffix && parts.length > 1) parts.push(`.${dotSuffix[1]}`);
  return parts;
}

export const STOPWORDS = new Set([
  // português
  'a', 'as', 'o', 'os', 'um', 'uma', 'uns', 'umas', 'de', 'da', 'do', 'das', 'dos',
  'e', 'em', 'na', 'no', 'nas', 'nos', 'por', 'para', 'pra', 'com', 'sem', 'que',
  'se', 'ao', 'aos', 'à', 'às', 'como', 'mais', 'mas', 'ou', 'quando', 'onde',
  'sobre', 'entre', 'já', 'foi', 'são', 'ser', 'tem', 'ter', 'seu', 'sua', 'seus',
  'suas', 'este', 'esta', 'esse', 'essa', 'isso', 'aquilo', 'ele', 'ela', 'eles',
  'elas', 'não', 'sim', 'muito', 'pelo', 'pela', 'pelos', 'pelas',
  // inglês
  'the', 'of', 'and', 'in', 'to', 'is', 'for', 'on', 'with', 'as', 'at', 'by',
  'an', 'be', 'are', 'was', 'were', 'it', 'this', 'that', 'these', 'those',
  'from', 'or', 'not', 'but', 'if', 'then', 'than', 'so', 'we', 'you', 'they',
  'he', 'she', 'his', 'her', 'its', 'their', 'our', 'has', 'have', 'had', 'do',
  'does', 'did', 'will', 'would', 'can', 'could', 'should', 'about', 'into'
]);

export function normalizeText(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(MARK_RE, '')
    .toLowerCase();
}

export function tokenize(text, { limit = Infinity, keepStopwords = true, expandTechnicalParts = true } = {}) {
  const normalized = normalizeText(text);
  const tokens = [];
  const re = new RegExp(TOKEN_RE.source, 'gu');
  let match;
  while ((match = re.exec(normalized)) !== null) {
    const token = match[0];
    if (token.length > MAX_TOKEN_LENGTH) continue;
    const candidates = isTechnicalToken(token)
      ? (expandTechnicalParts ? [token, ...splitTechnicalParts(token)] : [token])
      : [token];
    for (const candidate of candidates) {
      if (!keepStopwords && STOPWORDS.has(candidate)) continue;
      tokens.push(candidate);
      if (tokens.length >= limit) return tokens;
    }
  }
  return tokens;
}

export function tokenizeWithOffsets(text) {
  const source = String(text ?? '');
  const matches = [];
  const re = new RegExp(TOKEN_RE.source, 'gu');
  let match;
  while ((match = re.exec(source)) !== null) {
    if (match[0].length > MAX_TOKEN_LENGTH) continue;
    const normalized = normalizeText(match[0]);
    if (isTechnicalToken(normalized)) {
      matches.push({ raw: match[0], start: match.index, normalized });
      for (const part of splitTechnicalParts(normalized)) {
        matches.push({ raw: match[0], start: match.index, normalized: part });
      }
    } else {
      matches.push({ raw: match[0], start: match.index, normalized });
    }
  }
  return matches;
}

export function termFrequency(tokens) {
  const frequencies = new Map();
  for (const token of tokens) {
    frequencies.set(token, (frequencies.get(token) || 0) + 1);
  }
  return frequencies;
}

export function uniqueTerms(text, options) {
  return [...new Set(tokenize(text, options))];
}

// Curated true-synonym groups (normalized PT/EN forms). Used as weighted
// query variants so a synonym match ranks below an exact match and never
// satisfies the exact-match gates. Deliberately excludes near-neighbors
// that are different concepts (gato is not cachorro).
export const SYNONYM_GROUPS = [
  ['gato', 'gatos', 'felino', 'felinos', 'cat', 'cats', 'feline', 'felines'],
  ['cachorro', 'cachorros', 'cao', 'caes', 'dog', 'dogs', 'canino', 'canina'],
  ['carro', 'carros', 'automovel', 'automoveis', 'veiculo', 'veiculos', 'car', 'cars', 'vehicle', 'vehicles'],
  ['crianca', 'criancas', 'kid', 'kids', 'child', 'children'],
  ['medico', 'medica', 'doutor', 'doutora', 'doctor', 'physician'],
  ['praia', 'praias', 'beach', 'beaches'],
  ['floresta', 'florestas', 'forest', 'forests'],
  ['computador', 'computadores', 'computer', 'computers'],
  ['celular', 'smartphone', 'telefone', 'phone', 'smartphones', 'phones'],
  ['aviao', 'avioes', 'airplane', 'plane', 'aircraft'],
  ['navio', 'navios', 'ship', 'boat', 'ships', 'boats'],
  ['arvore', 'arvores', 'tree', 'trees'],
  ['livro', 'livros', 'book', 'books'],
  ['escola', 'escolas', 'school', 'schools'],
  ['universidade', 'universidades', 'university', 'universities'],
  ['governo', 'government'],
  ['saude', 'health'],
  ['doenca', 'doencas', 'disease', 'illness'],
  ['cancer', 'câncer'],
  ['fotografia', 'photo', 'photograph', 'fotografo'],
  ['cidade', 'cidades', 'city', 'cities'],
  ['rio', 'rios', 'river', 'rivers'],
  ['montanha', 'montanhas', 'mountain', 'mountains']
];

const SYNONYM_INDEX = new Map();
for (const group of SYNONYM_GROUPS) {
  for (const word of group) {
    const normalized = normalizeText(word);
    if (!SYNONYM_INDEX.has(normalized)) SYNONYM_INDEX.set(normalized, []);
    SYNONYM_INDEX.get(normalized).push(...group.map((w) => normalizeText(w)));
  }
}

export function synonymVariants(term) {
  const group = SYNONYM_INDEX.get(term);
  if (!group) return [];
  return [...new Set(group)].filter((variant) => variant !== term);
}

export function parseQuery(raw) {
  const input = String(raw ?? '').slice(0, 300);
  const phrases = [];
  const withoutQuotes = input.replace(/["“]([^"”]{1,120})["”]/g, (_, phrase) => {
    const normalized = normalizeText(phrase).replace(/\s+/g, ' ').trim();
    if (normalized) phrases.push(normalized);
    return ' ';
  });

  let tokens = tokenize(withoutQuotes, { expandTechnicalParts: false });
  if (tokens.length === 0 && phrases.length > 0) {
    for (const phrase of phrases) tokens.push(...tokenize(phrase, { expandTechnicalParts: false }));
  }
  if (tokens.length === 0) return { terms: [], phrases, raw: input };

  const meaningful = tokens.filter((token) => !STOPWORDS.has(token));
  if (meaningful.length > 0) tokens = meaningful;

  const terms = [];
  const seen = new Set();
  for (const token of tokens) {
    if (seen.has(token)) continue;
    seen.add(token);
    terms.push(token);
  }

  return { terms, phrases, raw: input.trim() };
}

export function extractKeywords(text, limit = 12) {
  const frequencies = new Map();
  for (const token of tokenize(text, { keepStopwords: false })) {
    if (token.length < 3 || /^\d+(?:[.,]\d+)*$/.test(token)) continue;
    frequencies.set(token, (frequencies.get(token) || 0) + 1);
  }
  return [...frequencies.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([term]) => term);
}

const PT_HINTS = new Set(['de', 'da', 'do', 'que', 'não', 'uma', 'para', 'com', 'dos', 'das', 'por', 'são', 'como']);
const EN_HINTS = new Set(['the', 'and', 'of', 'to', 'in', 'is', 'that', 'for', 'with', 'this', 'are', 'from']);

export function detectLanguage(text, declared = '') {
  const declaredCode = String(declared).trim().toLowerCase().split(/[-_]/)[0];
  if (declaredCode && /^[a-z]{2,3}$/.test(declaredCode)) return declaredCode;

  const tokens = tokenize(text, { limit: 400 });
  if (tokens.length < 12) return null;
  let pt = 0;
  let en = 0;
  for (const token of tokens) {
    if (PT_HINTS.has(token)) pt += 1;
    if (EN_HINTS.has(token)) en += 1;
  }
  if (pt === en) return null;
  if (pt > en && pt >= 3) return 'pt';
  if (en > pt && en >= 3) return 'en';
  return null;
}

export function collapseWhitespace(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

export function makeSnippet(doc, terms, maxLength = 230) {
  const source = collapseWhitespace(doc.content || doc.description || '');
  if (!source) return '';

  const wanted = new Set(terms);
  let anchor = -1;
  let anchorLength = 0;
  for (const item of tokenizeWithOffsets(source)) {
    if (wanted.has(item.normalized) || [...wanted].some((term) => term.length >= 3 && item.normalized.startsWith(term))) {
      anchor = item.start;
      anchorLength = item.raw.length;
      break;
    }
  }

  if (anchor < 0) {
    if (source.length <= maxLength) return source;
    const trimmed = source.slice(0, maxLength);
    const lastSpace = trimmed.lastIndexOf(' ');
    return `${trimmed.slice(0, lastSpace > 80 ? lastSpace : maxLength).trimEnd()}…`;
  }

  let start = Math.max(0, anchor - Math.floor(maxLength * 0.35));
  if (start > 0) {
    const space = source.indexOf(' ', start);
    if (space !== -1 && space < anchor) start = space + 1;
  }
  let end = Math.min(source.length, start + maxLength);
  if (end < source.length) {
    const space = source.lastIndexOf(' ', end);
    if (space > anchor + anchorLength) end = space;
  }
  let snippet = source.slice(start, end).trim();
  if (start > 0) snippet = `…${snippet}`;
  if (end < source.length) snippet = `${snippet}…`;
  return snippet;
}

function truncateAtWord(text, maxLength) {
  if (text.length <= maxLength) return text;
  const trimmed = text.slice(0, maxLength);
  const lastSpace = trimmed.lastIndexOf(' ');
  return `${trimmed.slice(0, lastSpace > 80 ? lastSpace : maxLength).trimEnd()}…`;
}

// Display summary for a search result: the stored description verbatim
// (word-boundary truncated only when very long). Content is never mined
// for a mid-text anchor snippet; it is only a controlled fallback —
// its head, truncated — when description is empty.
export function resultSummary(doc, maxLength = 230) {
  const description = collapseWhitespace(doc?.description || '');
  if (description) return truncateAtWord(description, maxLength);
  const content = collapseWhitespace(doc?.content || '');
  if (!content) return '';
  return truncateAtWord(content, maxLength);
}
