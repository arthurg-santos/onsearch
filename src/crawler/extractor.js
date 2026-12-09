import { decodeEntities } from './entities.js';
import { normalizeUrl, domainOf } from './normalizer.js';
import { collapseWhitespace, detectLanguage, extractKeywords, tokenize } from '../search/tokenizer.js';

const SKIP_RASTER_EXTENSIONS = new Set(['.svg', '.ico', '.pdf', '.css', '.js', '.html', '.htm', '.php', '.xml']);
const UI_IMAGE_PATTERN = /(?:^|[/_.-])(icon|icone|ícone|sprite|spacer|pixel|favicon|emoji|tracking)(?:[/_.-]|$)/i;

function nextTag(html, from = 0) {
  let i = from;
  const length = html.length;
  while (i < length) {
    const open = html.indexOf('<', i);
    if (open === -1) return null;
    if (html.startsWith('<!--', open)) {
      const close = html.indexOf('-->', open + 4);
      if (close === -1) return null;
      i = close + 3;
      continue;
    }
    const nextChar = html[open + 1] || '';
    if (nextChar === '!' || nextChar === '?' || nextChar === '/') {
      const close = html.indexOf('>', open + 1);
      if (close === -1) return null;
      i = close + 1;
      continue;
    }
    if (!/[a-zA-Z]/.test(nextChar)) {
      i = open + 1;
      continue;
    }

    let j = open + 1;
    while (j < length && /[a-zA-Z0-9:-]/.test(html[j])) j += 1;
    const name = html.slice(open + 1, j).toLowerCase();
    const attrs = Object.create(null);
    let selfClosing = false;

    while (j < length) {
      while (j < length && /\s/.test(html[j])) j += 1;
      if (j >= length) break;
      if (html[j] === '>') {
        j += 1;
        break;
      }
      if (html[j] === '/' && html[j + 1] === '>') {
        selfClosing = true;
        j += 2;
        break;
      }
      const nameStart = j;
      while (j < length && !/[\s=/>]/.test(html[j])) j += 1;
      if (j === nameStart) {
        j += 1;
        continue;
      }
      const attrName = html.slice(nameStart, j).toLowerCase();
      while (j < length && /\s/.test(html[j])) j += 1;
      let value = '';
      if (html[j] === '=') {
        j += 1;
        while (j < length && /\s/.test(html[j])) j += 1;
        const quote = html[j];
        if (quote === '"' || quote === "'") {
          j += 1;
          const valueStart = j;
          const close = html.indexOf(quote, j);
          if (close === -1) {
            value = html.slice(valueStart);
            j = length;
          } else {
            value = html.slice(valueStart, close);
            j = close + 1;
          }
        } else {
          const valueStart = j;
          while (j < length && !/[\s>]/.test(html[j])) j += 1;
          value = html.slice(valueStart, j);
        }
      }
      if (attrName && !(attrName in attrs)) attrs[attrName] = decodeEntities(value);
    }

    return { name, attrs, start: open, end: j, selfClosing };
  }
  return null;
}

function matchTitle(html) {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  return match ? collapseWhitespace(decodeEntities(match[1].replace(/<[^>]*>/g, ' '))) : '';
}

function matchFirstH1(html) {
  const match = /<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i.exec(html);
  return match ? collapseWhitespace(decodeEntities(match[1].replace(/<[^>]*>/g, ' '))) : '';
}

function stripNonContent(html) {
  let output = html.replace(/<!--[\s\S]*?-->/g, ' ');
  for (let pass = 0; pass < 2; pass += 1) {
    output = output.replace(/<(script|style|noscript|template|svg|canvas|iframe)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
  }
  output = output.replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, ' ');
  return output;
}

function htmlToText(html, maxChars) {
  let source = stripNonContent(html);
  const main = /<main\b[^>]*>([\s\S]*?)<\/main\s*>/i.exec(source);
  const article = /<article\b[^>]*>([\s\S]*?)<\/article\s*>/i.exec(source);
  if (main && main[1].length > 600) source = main[1];
  else if (article && article[1].length > 600) source = article[1];

  let text = source
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article|\/main)\b[^>]*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ');
  text = decodeEntities(text);
  text = collapseWhitespace(text);
  if (text.length > maxChars) {
    const cut = text.slice(0, maxChars);
    const lastSpace = cut.lastIndexOf(' ');
    text = lastSpace > maxChars * 0.9 ? cut.slice(0, lastSpace) : cut;
  }
  return text;
}

function parseDimension(value) {
  if (!value) return null;
  const match = /^\s*(\d+)/.exec(value);
  if (!match) return null;
  return Number(match[1]);
}

function firstSrcsetUrl(value) {
  if (!value) return '';
  const first = value.split(',')[0]?.trim() || '';
  return first.split(/\s+/)[0] || '';
}

function looksLikePlaceholder(source) {
  if (!source) return true;
  if (/^(data|blob|about):/i.test(source)) return true;
  return /(?:^|[/_.-])(spacer|pixel|blank|transparent|placeholder|lazy|1x1)(?:[/_.-]|$)/i.test(source);
}

function isSkippableImage(url, attrs) {
  if (!url) return true;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return true;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;

  const width = parseDimension(attrs.width);
  const height = parseDimension(attrs.height);
  if (width !== null && width > 0 && width <= 40) return true;
  if (height !== null && height > 0 && height <= 40) return true;
  if (String(attrs.role || '').toLowerCase() === 'presentation') return true;
  if (String(attrs['aria-hidden'] || '').toLowerCase() === 'true') return true;

  const pathname = parsed.pathname.toLowerCase();
  const dot = pathname.lastIndexOf('.');
  if (dot > 0) {
    const extension = pathname.slice(dot);
    if (SKIP_RASTER_EXTENSIONS.has(extension)) return true;
  }
  if (UI_IMAGE_PATTERN.test(pathname)) return true;
  return false;
}

export function extractPage(html, pageUrl, options = {}) {
  const maxContentChars = options.maxContentChars ?? 200_000;
  const maxUrlsPerPage = options.maxUrlsPerPage ?? 150;
  const maxImagesPerPage = options.maxImagesPerPage ?? 200;

  const baseTag = (() => {
    let tag = nextTag(html);
    let count = 0;
    while (tag && count < 4000) {
      if (tag.name === 'base' && tag.attrs.href) return tag.attrs.href;
      tag = nextTag(html, tag.end);
      count += 1;
    }
    return null;
  })();

  let baseUrl = pageUrl;
  if (baseTag) {
    const resolved = normalizeUrl(baseTag, pageUrl, { preserveTrailingSlash: true });
    if (resolved) baseUrl = resolved;
  }

  let declaredLanguage = '';
  let titleAttr = '';
  let description = '';
  let metaDescription = '';
  let ogDescription = '';
  let canonicalUrl = null;
  let publishedAt = null;
  let keywordsMeta = [];
  let robotsDirectives = '';
  const rawLinks = [];
  const rawImages = [];

  let tag = nextTag(html);
  let count = 0;
  while (tag && count < 20_000) {
    const { name, attrs } = tag;
    if (name === 'html' && attrs.lang) declaredLanguage = attrs.lang;
    if (name === 'meta') {
      const key = String(attrs.name || attrs.property || attrs['http-equiv'] || '').toLowerCase();
      const content = collapseWhitespace(attrs.content || '');
      if (key === 'description' && content) metaDescription = content;
      else if ((key === 'og:description' || key === 'twitter:description') && content) ogDescription = content;
      else if ((key === 'og:title' || key === 'twitter:title') && content) titleAttr = content;
      else if (key === 'keywords' && content) keywordsMeta = content.split(',').map((item) => item.trim()).filter(Boolean);
      else if (key === 'robots' && content) robotsDirectives += ` ${content}`;
      else if (key === 'content-language' && content && !declaredLanguage) declaredLanguage = content;
      else if ((key === 'og:locale') && content && !declaredLanguage) declaredLanguage = content;
      if (['article:published_time', 'datepublished', 'publish-date', 'pubdate', 'date'].includes(key) && content) {
        const timestamp = Date.parse(content);
        if (Number.isFinite(timestamp)) publishedAt = new Date(timestamp).toISOString();
      }
    } else if (name === 'link') {
      const rel = String(attrs.rel || '').toLowerCase();
      if (rel.split(/\s+/).includes('canonical') && attrs.href) {
        const resolved = normalizeUrl(attrs.href, baseUrl);
        if (resolved) canonicalUrl = resolved;
      }
    } else if (name === 'a' && attrs.href) {
      if (rawLinks.length < maxUrlsPerPage * 3) {
        const rel = String(attrs.rel || '').toLowerCase();
        rawLinks.push({ href: attrs.href, nofollow: rel.split(/\s+/).includes('nofollow') });
      }
    } else if (name === 'img') {
      if (rawImages.length < maxImagesPerPage * 3) rawImages.push({ attrs });
    }
    tag = nextTag(html, tag.end);
    count += 1;
  }

  const htmlTitle = matchTitle(html);
  const title = collapseWhitespace(htmlTitle || titleAttr || matchFirstH1(html));
  const content = htmlToText(html, maxContentChars);

  if (!description) {
    if (metaDescription) description = metaDescription;
    else if (ogDescription) description = ogDescription;
    else if (content) {
      const excerpt = content.slice(0, 240);
      const lastSpace = excerpt.lastIndexOf(' ');
      description = `${excerpt.slice(0, lastSpace > 160 ? lastSpace : excerpt.length).trimEnd()}${content.length > excerpt.length ? '…' : ''}`;
    }
  }
  description = collapseWhitespace(description).slice(0, 500);

  const links = [];
  const seenLinks = new Set();
  for (const link of rawLinks) {
    const resolved = normalizeUrl(link.href, baseUrl);
    if (!resolved || seenLinks.has(resolved)) continue;
    seenLinks.add(resolved);
    links.push({ url: resolved, nofollow: link.nofollow });
    if (links.length >= maxUrlsPerPage) break;
  }

  const domain = domainOf(pageUrl);
  const images = [];
  const seenImages = new Set();
  for (const raw of rawImages) {
    const attrs = raw.attrs;
    const candidates = [
      attrs.src,
      attrs['data-src'],
      attrs['data-lazy-src'],
      attrs['data-original'],
      firstSrcsetUrl(attrs['data-srcset']),
      firstSrcsetUrl(attrs.srcset)
    ];
    let source = candidates.find((candidate) => candidate && !looksLikePlaceholder(candidate)) || '';
    if (!source) source = candidates.find((candidate) => candidate && !/^(data|blob):/i.test(candidate)) || '';
    const resolved = normalizeUrl(source, baseUrl);
    if (!resolved || seenImages.has(resolved)) continue;
    if (isSkippableImage(resolved, attrs)) continue;
    seenImages.add(resolved);
    images.push({ imageUrl: resolved, alt: collapseWhitespace(attrs.alt || '').slice(0, 1000), domain });
    if (images.length >= maxImagesPerPage) break;
  }

  const directives = robotsDirectives.toLowerCase();
  const language = detectLanguage(`${title} ${description} ${content.slice(0, 5000)}`, declaredLanguage);
  const keywords = [];
  const seenKeywords = new Set();
  for (const keyword of [...keywordsMeta.flatMap((item) => tokenize(item, { keepStopwords: false })), ...extractKeywords(`${title} ${description} ${content.slice(0, 20_000)}`)]) {
    if (keyword.length < 2 || seenKeywords.has(keyword)) continue;
    seenKeywords.add(keyword);
    keywords.push(keyword);
    if (keywords.length >= 20) break;
  }

  return {
    baseUrl,
    title,
    description,
    content,
    links,
    images,
    canonicalUrl,
    language,
    keywords,
    publishedAt,
    robots: {
      noindex: /\bnoindex\b/.test(directives) || /\bnone\b/.test(directives),
      nofollow: /\bnofollow\b/.test(directives) || /\bnone\b/.test(directives)
    }
  };
}

export function decodeHtml(buffer, contentType = '') {
  const headerCharset = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1];
  let charset = headerCharset;
  if (!charset) {
    const head = buffer.subarray(0, 4096).toString('latin1');
    charset = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head)?.[1]
      || /<meta[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([\w-]+)/i.exec(head)?.[1];
  }

  const labels = [charset, 'utf-8', 'windows-1252'].filter(Boolean);
  for (const label of labels) {
    try {
      const decoder = new TextDecoder(label, { fatal: false });
      return decoder.decode(buffer);
    } catch { /* tenta o próximo */ }
  }
  return buffer.toString('utf8');
}

export { nextTag };
