const TRACKING_PARAMS = new Set([
  'gclid', 'dclid', 'fbclid', 'msclkid', 'yclid', 'twclid', 'igshid',
  'mc_cid', 'mc_eid', '_ga', '_gl', 'ref_src', 'ref_url', 'spm', 'scm',
  'trk', 'trkcampaign', 'sc_channel', 'sc_campaign', 'sc_medium', 'sc_content',
  'sc_geo', 'sc_country', 'pk_campaign', 'pk_kwd', 'piwik_campaign', 'piwik_kwd',
  'mtm_campaign', 'mtm_source', 'mtm_medium', 'mtm_content', 'mtm_keyword',
  'hsa_cam', 'hsa_grp', 'hsa_mt', 'hsa_src', 'hsa_ad', 'hsa_acc', 'hsa_net',
  'hsa_kw', 'hsa_tgt', 'hsa_ver', 'vero_id', 'oly_anon_id', 'oly_enc_id',
  '_hsenc', '_hsmi', 'mkt_tok', 'trk_contact', 'trk_module', 'trk_msg'
]);

const SESSION_PARAMS = new Set([
  'phpsessid', 'jsessionid', 'sessionid', 'session_id', 'sid', 'cfid', 'cftoken',
  'aspsessionid', 'zenid', 'oscsid', 'vsid'
]);

const SKIP_EXTENSIONS = new Set([
  '.pdf', '.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz', '.exe', '.msi',
  '.dmg', '.iso', '.apk', '.deb', '.rpm', '.bin', '.torrent',
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.bmp', '.svg', '.ico',
  '.tif', '.tiff', '.mp3', '.wav', '.ogg', '.flac', '.aac', '.m4a', '.mp4',
  '.webm', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.m4v', '.css', '.js',
  '.json', '.xml', '.rss', '.atom', '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp',
  '.csv', '.sql', '.dmg', '.pkg', '.jar', '.war'
]);

const PAGINATION_PARAMS = new Set(['page', 'pagina', 'p', 'pg', 'pag', 'paged']);
const OFFSET_PARAMS = new Set(['offset', 'start', 'from', 'inicio', 'início']);

export function domainOf(urlOrHost) {
  const value = String(urlOrHost || '');
  try {
    return new URL(value.includes('://') ? value : `http://${value}`).hostname.replace(/\.$/, '').toLowerCase();
  } catch {
    return value.toLowerCase();
  }
}

export function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

export function normalizeUrl(input, base, options = {}) {
  let url;
  try {
    url = base ? new URL(input, base) : new URL(input);
  } catch {
    return null;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;

  url.hash = '';
  const hostname = url.hostname.replace(/\.$/, '').toLowerCase();
  if (!hostname) return null;
  url.hostname = hostname;
  url.protocol = url.protocol.toLowerCase();

  if ((url.protocol === 'http:' && url.port === '80') || (url.protocol === 'https:' && url.port === '443')) {
    url.port = '';
  }

  let pathname = url.pathname.replace(/\/{2,}/g, '/');
  const trailingSlash = pathname.length > 1 && pathname.endsWith('/');
  if (trailingSlash) pathname = pathname.slice(0, -1);
  url.pathname = pathname || '/';
  if (options.preserveTrailingSlash && trailingSlash) url.pathname = `${url.pathname}/`;

  const params = [];
  for (const [rawKey, value] of url.searchParams) {
    const key = rawKey.trim();
    if (!key) continue;
    const lower = key.toLowerCase();
    if (TRACKING_PARAMS.has(lower) || lower.startsWith('utm_')) continue;
    if (SESSION_PARAMS.has(lower) || lower.startsWith('aspsessionid')) continue;
    if (value === '' && (lower === 'page' || lower === 'p')) continue;
    params.push([key, value]);
  }
  params.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));

  const search = new URLSearchParams();
  for (const [key, value] of params) search.append(key, value);
  url.search = search.toString();

  return url.toString();
}

export function urlTemplate(urlValue) {
  let url;
  try {
    url = new URL(urlValue);
  } catch {
    return '';
  }
  const segments = url.pathname.split('/').filter(Boolean).map((segment) => {
    const decoded = (() => {
      try { return decodeURIComponent(segment); } catch { return segment; }
    })();
    if (/^\d+$/.test(decoded)) return ':n';
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(decoded)) return ':id';
    if (/^\d{4}-\d{2}(-\d{2})?$/.test(decoded)) return ':date';
    if (/^[0-9a-f]{16,}$/i.test(decoded)) return ':hash';
    if (decoded.length > 48) return ':long';
    return decoded.toLowerCase();
  });
  return `${url.hostname}/${segments.join('/')}`;
}

function isPaginationValueAllowed(name, rawValue, pageParamMax) {
  if (!/^\d+$/.test(rawValue)) return true;
  const value = Number(rawValue);
  if (!Number.isFinite(value)) return true;
  if (PAGINATION_PARAMS.has(name)) return value <= pageParamMax;
  if (OFFSET_PARAMS.has(name)) return value <= pageParamMax * 25;
  return true;
}

export function analyzeUrl(urlValue, options = {}) {
  const maxQueryParams = options.maxQueryParams ?? 6;
  const maxPathDepth = options.maxPathDepth ?? 10;
  const maxUrlLength = options.maxUrlLength ?? 2000;
  const pageParamMax = options.pageParamMax ?? 200;

  let url;
  try {
    url = new URL(urlValue);
  } catch {
    return { allowed: false, reason: 'invalid-url' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { allowed: false, reason: 'unsupported-scheme' };
  if (urlValue.length > maxUrlLength) return { allowed: false, reason: 'url-too-long' };
  if (url.username || url.password) return { allowed: false, reason: 'credentials-in-url' };

  const params = [...url.searchParams];
  if (params.length > maxQueryParams) return { allowed: false, reason: 'too-many-query-params' };

  for (const [name, value] of params) {
    if (value.length > 512) return { allowed: false, reason: 'query-value-too-long' };
    if (!isPaginationValueAllowed(name.toLowerCase(), value, pageParamMax)) {
      return { allowed: false, reason: 'pagination-trap' };
    }
  }

  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length > maxPathDepth) return { allowed: false, reason: 'path-too-deep' };

  let previous = null;
  let repeated = 0;
  const seen = new Map();
  for (const segment of segments) {
    if (segment === previous) repeated += 1;
    else repeated = 0;
    if (repeated >= 2) return { allowed: false, reason: 'repeated-path-segment' };
    previous = segment;
    const count = (seen.get(segment) || 0) + 1;
    seen.set(segment, count);
    if (count > 6) return { allowed: false, reason: 'repeated-path-segment' };
  }

  const lastSegment = segments.at(-1) || '';
  const dot = lastSegment.lastIndexOf('.');
  if (dot > 0) {
    const extension = lastSegment.slice(dot).toLowerCase();
    if (SKIP_EXTENSIONS.has(extension)) return { allowed: false, reason: 'non-html-extension' };
  }

  if (/(^|\/)(calendar|calendario|calendário|archive|arquivo)(\/|$)/i.test(url.pathname)) {
    const dateParts = segments.filter((segment) => /^\d{4}$|^\d{2}$/.test(segment)).length;
    if (dateParts >= 3) return { allowed: false, reason: 'calendar-trap' };
  }

  return { allowed: true, reason: null };
}

export function matchesDomain(hostname, patterns) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  for (const rawPattern of patterns || []) {
    let pattern = String(rawPattern || '').toLowerCase().trim().replace(/\.$/, '');
    if (!pattern) continue;
    if (pattern === '*') return true;
    if (pattern.startsWith('*.')) pattern = pattern.slice(2);
    if (pattern.startsWith('.')) pattern = pattern.slice(1);
    if (host === pattern || host.endsWith(`.${pattern}`)) return true;
  }
  return false;
}

export function domainAllowed(hostname, { allowDomains = [], blockDomains = [] } = {}) {
  if (matchesDomain(hostname, blockDomains)) return false;
  if (allowDomains.length === 0) return true;
  return matchesDomain(hostname, allowDomains);
}
