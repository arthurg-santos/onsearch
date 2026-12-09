import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns/promises';
import net from 'node:net';
import zlib from 'node:zlib';
import { promisify } from 'node:util';

const gunzip = promisify(zlib.gunzip);
const inflate = promisify(zlib.inflate);
const inflateRaw = promisify(zlib.inflateRaw);
const brotliDecompress = promisify(zlib.brotliDecompress);

const MIB = 1024 * 1024;

const V4_BLOCKS = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4]
];

function ipv4ToInt(address) {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function inV4Cidr(address, network, prefix) {
  const ip = ipv4ToInt(address);
  const base = ipv4ToInt(network);
  if (ip === null || base === null) return false;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (ip & mask) === (base & mask);
}

function isBlockedV4(address) {
  return V4_BLOCKS.some(([network, prefix]) => inV4Cidr(address, network, prefix)) || address === '255.255.255.255';
}

function isBlockedV6(address) {
  const value = address.split('%')[0].toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value);
  if (mapped) return isBlockedV4(mapped[1]);
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(value);
  if (hexMapped) {
    const high = Number.parseInt(hexMapped[1], 16);
    const low = Number.parseInt(hexMapped[2], 16);
    const v4 = `${high >>> 8}.${high & 0xff}.${low >>> 8}.${low & 0xff}`;
    return isBlockedV4(v4);
  }
  if (value.startsWith('::') && value.includes('.')) return true;
  if (value === '::' || value === '::1') return true;
  if (/^f[cd]/.test(value)) return true;
  if (/^fe[89ab]/.test(value)) return true;
  if (/^fe[c-f]/.test(value)) return true;
  if (/^ff/.test(value)) return true;
  if (value.startsWith('2001:db8')) return true;
  if (value.startsWith('2001:0')) return true;
  if (value.startsWith('2002:')) return true;
  if (value.startsWith('100:')) return true;
  if (value.startsWith('64:ff9b:')) return true;
  return false;
}

export function isBlockedAddress(address) {
  const family = net.isIP(String(address).replace(/^\[|\]$/g, '').split('%')[0]);
  if (family === 4) return isBlockedV4(address);
  if (family === 6) return isBlockedV6(address);
  return true;
}

export class FetchError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'FetchError';
    this.code = options.code || 'FETCH_ERROR';
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
    this.url = options.url;
  }
}

function parseRetryAfter(value) {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}

function headerValue(headers, name) {
  const value = headers?.[name];
  if (Array.isArray(value)) return value.join(', ');
  return value;
}

function decompressBuffer(buffer, encoding, maxBytes) {
  const encodings = String(encoding || '')
    .toLowerCase()
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .reverse();

  return (async () => {
    let output = buffer;
    for (const item of encodings) {
      if (output.length > maxBytes) throw new FetchError('resposta maior que o limite', { code: 'BODY_TOO_LARGE' });
      try {
        if (item === 'gzip' || item === 'x-gzip') {
          output = await gunzip(output, { maxOutputLength: maxBytes });
        } else if (item === 'deflate') {
          try {
            output = await inflate(output, { maxOutputLength: maxBytes });
          } catch {
            output = await inflateRaw(output, { maxOutputLength: maxBytes });
          }
        } else if (item === 'br') {
          output = await brotliDecompress(output, { maxOutputLength: maxBytes });
        }
      } catch (error) {
        if (error instanceof FetchError) throw error;
        if (error?.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength|Cannot create a Buffer larger/i.test(error?.message || '')) {
          throw new FetchError('resposta descomprimida maior que o limite', { code: 'BODY_TOO_LARGE' });
        }
        throw new FetchError(`falha ao descomprimir resposta: ${error.message}`, { code: 'DECOMPRESSION_ERROR' });
      }
    }
    if (output.length > maxBytes) throw new FetchError('resposta maior que o limite', { code: 'BODY_TOO_LARGE' });
    return output;
  })();
}

function hostWithoutBrackets(hostname) {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

export class Fetcher {
  constructor(config, logger) {
    this.config = config;
    this.security = config.security || {};
    this.crawler = config.crawler || {};
    this.logger = logger || console;
    this.userAgent = this.crawler.userAgent || 'OnSearchBot/1.0';
    this.maxRedirects = this.crawler.maxRedirects ?? 5;
    this.timeoutMs = this.crawler.timeoutMs ?? 15_000;
    this.maxBytes = this.crawler.maxResponseBytes ?? 5 * MIB;
    this.httpAgent = new http.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 8, keepAliveMsecs: 1000 });
    this.httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 8, keepAliveMsecs: 1000 });
  }

  close() {
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }

  async #resolve(hostname) {
    const host = hostWithoutBrackets(hostname);
    if (!host) throw new FetchError('host ausente', { code: 'INVALID_URL' });

    const blockedHostnames = this.security.blockHostnames || [];
    const lowerHost = host.toLowerCase();
    if (blockedHostnames.some((blocked) => lowerHost === blocked || lowerHost.endsWith(`.${blocked}`))) {
      throw new FetchError('host bloqueado', { code: 'SSRF_BLOCKED' });
    }

    const literalFamily = net.isIP(lowerHost);
    if (literalFamily) {
      if (!this.security.allowPrivateHosts && isBlockedAddress(lowerHost)) {
        throw new FetchError('endereço IP privado ou reservado', { code: 'SSRF_BLOCKED' });
      }
      return [{ address: lowerHost, family: literalFamily }];
    }

    let addresses;
    try {
      addresses = await Promise.race([
        dns.lookup(lowerHost, { all: true, verbatim: true }),
        new Promise((_, reject) => setTimeout(() => reject(new FetchError('timeout na resolução DNS', { code: 'DNS_TIMEOUT' })), Math.min(this.timeoutMs, 8000)))
      ]);
    } catch (error) {
      if (error instanceof FetchError) throw error;
      throw new FetchError(`falha de DNS: ${error.message}`, { code: 'DNS_ERROR' });
    }
    if (!Array.isArray(addresses) || addresses.length === 0) {
      throw new FetchError('DNS sem endereços', { code: 'DNS_ERROR' });
    }
    if (!this.security.allowPrivateHosts) {
      for (const entry of addresses) {
        if (isBlockedAddress(entry.address)) {
          throw new FetchError('DNS resolveu para endereço privado ou reservado', { code: 'SSRF_BLOCKED' });
        }
      }
    }
    const ipv4 = addresses.find((entry) => entry.family === 4);
    const chosen = ipv4 || addresses[0];
    return { addresses, chosen };
  }

  async #readBody(res, maxBytes) {
    const chunks = [];
    let total = 0;
    for await (const chunk of res) {
      total += chunk.length;
      if (total > maxBytes) {
        res.destroy();
        throw new FetchError('resposta excede o limite de bytes', { code: 'BODY_TOO_LARGE' });
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, total);
  }

  #requestOnce(url, options, pinned) {
    return new Promise((resolve, reject) => {
      const isHttps = url.protocol === 'https:';
      const transport = isHttps ? https : http;
      const host = hostWithoutBrackets(url.hostname);
      const timeoutMs = options.timeoutMs ?? this.timeoutMs;
      const maxBytes = options.maxBytes ?? this.maxBytes;

      const hostHeader = `${host.includes(':') ? `[${host}]` : host}${url.port ? `:${url.port}` : ''}`;
      const headers = {
        Host: hostHeader,
        'User-Agent': this.userAgent,
        Accept: options.accept || 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
        'Accept-Encoding': 'gzip, deflate, br',
        'Accept-Language': this.crawler.requestAcceptLanguage || 'pt-BR,pt;q=0.9,en;q=0.7'
      };

      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(overallTimer);
        fn(value);
      };

      const requestOptions = {
        protocol: url.protocol,
        hostname: host,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname || '/'}${url.search}`,
        method: 'GET',
        headers,
        agent: options.agent === false ? false : (isHttps ? this.httpsAgent : this.httpAgent),
        maxHeaderSize: this.security.maxHeaderBytes ?? 32 * 1024,
        lookup: (hostname, lookupOptions, callback) => {
          if (lookupOptions?.all) callback(null, [pinned]);
          else callback(null, pinned.address, pinned.family);
        }
      };
      if (isHttps && !net.isIP(host)) requestOptions.servername = host;

      let request;
      try {
        request = transport.request(requestOptions);
      } catch (error) {
        reject(new FetchError(`falha ao criar requisição: ${error.message}`, { code: 'HTTP_ERROR', url: url.toString() }));
        return;
      }

      const overallTimer = setTimeout(() => {
        request.destroy();
        finish(reject, new FetchError('tempo limite esgotado', { code: 'TIMEOUT', url: url.toString() }));
      }, timeoutMs);
      overallTimer.unref?.();

      request.on('error', (error) => {
        if (error instanceof FetchError) finish(reject, error);
        else finish(reject, new FetchError(`falha de rede: ${error.message}`, { code: error.code || 'NETWORK_ERROR', url: url.toString() }));
      });

      request.setTimeout(timeoutMs, () => {
        request.destroy();
        finish(reject, new FetchError('tempo limite esgotado', { code: 'TIMEOUT', url: url.toString() }));
      });

      request.on('response', async (res) => {
        try {
          const status = res.statusCode || 0;

          if (status >= 300 && status < 400 && res.headers.location) {
            res.resume();
            const next = new URL(res.headers.location, url).toString();
            finish(resolve, { redirect: next, status, headers: res.headers, url: url.toString() });
            return;
          }

          if (status >= 300 && status < 400) {
            res.resume();
            finish(resolve, {
              status,
              headers: res.headers,
              body: Buffer.alloc(0),
              finalUrl: url.toString(),
              redirects: options.redirectsUsed || 0,
              elapsedMs: 0
            });
            return;
          }

          const declaredLength = Number(headerValue(res.headers, 'content-length'));
          if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
            res.destroy();
            finish(reject, new FetchError('content-length excede o limite', { code: 'BODY_TOO_LARGE', status, url: url.toString() }));
            return;
          }

          const compressed = await this.#readBody(res, maxBytes);
          const body = await decompressBuffer(compressed, headerValue(res.headers, 'content-encoding'), maxBytes);
          finish(resolve, {
            status,
            headers: res.headers,
            body,
            finalUrl: url.toString(),
            redirects: options.redirectsUsed || 0,
            elapsedMs: 0,
            retryAfterMs: parseRetryAfter(headerValue(res.headers, 'retry-after'))
          });
        } catch (error) {
          finish(reject, error instanceof FetchError ? error : new FetchError(error.message, { code: 'RESPONSE_ERROR', url: url.toString() }));
        }
      });

      request.end();
    });
  }

  async #run(initialUrl, options, state) {
    let current = initialUrl;
    const seen = state.seen;
    let redirects = state.redirects;

    for (;;) {
      let url;
      try {
        url = new URL(current);
      } catch {
        throw new FetchError('URL inválida', { code: 'INVALID_URL', url: current });
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new FetchError('protocolo não suportado', { code: 'UNSUPPORTED_SCHEME', url: current });
      }
      if (url.username || url.password) throw new FetchError('credenciais na URL', { code: 'INVALID_URL', url: current });

      const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
      const allowedPorts = this.security.allowedPorts || [80, 443];
      if (!this.security.allowPrivateHosts && !allowedPorts.includes(port)) {
        throw new FetchError(`porta não permitida: ${port}`, { code: 'BAD_PORT', url: current });
      }
      if (seen.has(url.toString())) throw new FetchError('loop de redirecionamento', { code: 'REDIRECT_LOOP', url: current });
      seen.add(url.toString());

      const resolution = await this.#resolve(url.hostname);
      const pinned = Array.isArray(resolution) ? resolution[0] : resolution.chosen;
      if (!pinned) throw new FetchError('endereço não resolvido', { code: 'DNS_ERROR', url: current });

      const started = performance.now();
      const response = await this.#requestOnce(url, { ...options, redirectsLeft: this.maxRedirects - redirects, redirectsUsed: redirects }, pinned);
      response.elapsedMs = performance.now() - started;

      if (!response.redirect) {
        return { ...response, finalUrl: url.toString(), redirects };
      }

      if (redirects >= this.maxRedirects) {
        throw new FetchError('redirecionamentos demais', { code: 'TOO_MANY_REDIRECTS', url: current });
      }
      if (options.validateRedirect) {
        const allowed = await options.validateRedirect(response.redirect);
        if (!allowed) throw new FetchError('redirecionamento bloqueado', { code: 'REDIRECT_BLOCKED', url: response.redirect });
      }
      current = response.redirect;
      redirects += 1;
    }
  }

  async fetch(urlValue, options = {}) {
    const state = { seen: new Set(), redirects: 0 };
    return this.#run(urlValue, options, state);
  }
}
