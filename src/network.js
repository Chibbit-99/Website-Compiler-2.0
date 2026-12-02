import ipaddr from 'ipaddr.js';

const DIRECTIONS = new Set([301, 302, 303, 307, 308]);
const PRIVATE_NAME = /(?:^|\.)(?:localhost|local|localdomain|internal|lan|corp|home|onion|invalid|test|example|arpa)$/i;
const DNS_ENDPOINT = 'https://cloudflare-dns.com/dns-query';
const MAX_BODY = 3 * 1024 * 1024;
const MAX_TOTAL = 10 * 1024 * 1024;

export class CaptureError extends Error {
  constructor(message, status = 422) {
    super(message);
    this.status = status;
  }
}

export function publicUrl(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new CaptureError('Enter a full HTTP or HTTPS URL.', 400);
  }
  const name = url.hostname.replace(/\.$/, '');
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port
      || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(name)
      || PRIVATE_NAME.test(name) || ipaddr.isValid(name)) {
    throw new CaptureError('Use a public website hostname on the standard HTTP or HTTPS port.', 400);
  }
  url.hostname = name;
  url.hash = '';
  return url;
}

export function resolveUrl(value, base) {
  try {
    return new URL(value.trim(), base);
  } catch {
    return null;
  }
}

export function isHttp(url) {
  return url?.protocol === 'http:' || url?.protocol === 'https:';
}

export async function readBounded(body, limit, reserve = () => {}) {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const parts = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      reserve(value.length);
      if (size > limit) throw new CaptureError('Response exceeds the size limit.', 413);
      parts.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (parts.length === 1) return parts[0];
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

export function decode(bytes, contentType = '', encodingHint = '') {
  const sniff = new TextDecoder().decode(bytes.subarray(0, 1024));
  const markupEncoding = /<meta\b[^>]*?charset\s*=\s*["']?([\w-]+)/i.exec(sniff)?.[1];
  const cssEncoding = /^@charset "([^"]+)";/.exec(sniff)?.[1];
  const headerEncoding = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1];
  const bom = bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191 ? 'utf-8'
    : bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le'
      : bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : '';
  try {
    return new TextDecoder(bom || headerEncoding || (contentType.includes('html') ? markupEncoding : cssEncoding) || encodingHint || 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

export function dataUrl(mime, bytes) {
  if (typeof bytes === 'string') bytes = new TextEncoder().encode(bytes);
  if (typeof bytes.toBase64 === 'function') return `data:${mime};base64,${bytes.toBase64()}`;
  let binary = '';
  for (let index = 0; index < bytes.length; index += 8192) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 8192));
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

export class CaptureNetwork {
  constructor(fetcher, { maxFetches, ownHost }) {
    this.fetcher = fetcher;
    this.maxFetches = maxFetches;
    this.ownHost = ownHost;
    this.requests = 0;
    this.bytes = 0;
    this.cache = new Map();
    this.hosts = new Map();
    this.pending = [];
    this.active = 0;
    this.deadline = Date.now() + 40_000;
  }

  async request(url, headers, handle) {
    if (this.active >= 4) await new Promise(resolve => this.pending.push(resolve));
    else this.active += 1;
    try {
      const remaining = this.deadline - Date.now();
      if (remaining <= 0) throw new CaptureError('Capture timed out.', 504);
      if (this.requests >= this.maxFetches) throw new CaptureError('Reached the outbound request limit.');
      this.requests += 1;
      const fetchResource = this.fetcher;
      const response = await fetchResource(url.href, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.min(remaining, 8_000)),
      });
      try {
        return await handle(response);
      } finally {
        if (!response.bodyUsed) await response.body?.cancel().catch(() => {});
      }
    } catch (error) {
      if (error instanceof CaptureError) throw error;
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new CaptureError('The upstream request timed out.', 504);
      }
      throw new CaptureError('The upstream request failed.', 502);
    } finally {
      if (this.pending.length) this.pending.shift()();
      else this.active -= 1;
    }
  }

  async resolveHost(host) {
    const addresses = (await Promise.all([1, 28].map(type => {
      const url = new URL(DNS_ENDPOINT);
      url.searchParams.set('name', host);
      url.searchParams.set('type', String(type));
      return this.request(url, { Accept: 'application/dns-json' }, async response => {
        if (!response.ok) throw new CaptureError('Public DNS lookup failed.', 502);
        const bytes = await readBounded(response.body, 32 * 1024);
        const result = JSON.parse(new TextDecoder().decode(bytes));
        if (result.Status !== 0 || result.TC) throw new CaptureError('The hostname could not be resolved in public DNS.', 502);
        return (result.Answer ?? []).filter(record => record.type === type).map(record => record.data);
      });
    }))).flat();
    if (!addresses.length) throw new CaptureError('The hostname has no public DNS address.', 502);
    if (addresses.some(value => !ipaddr.isValid(value) || ipaddr.process(value).range() !== 'unicast')) {
      throw new CaptureError('The hostname resolves to a non-public address.', 400);
    }
  }

  async follow(initial) {
    let url = initial;
    const visited = new Set();
    for (let redirects = 0; redirects <= 5; redirects += 1) {
      if (visited.has(url.href)) throw new CaptureError('The upstream server returned a redirect loop.', 502);
      visited.add(url.href);
      if (url.hostname === this.ownHost) throw new CaptureError('The compiler cannot capture its own host.', 400);
      if (!this.hosts.has(url.hostname)) this.hosts.set(url.hostname, this.resolveHost(url.hostname));
      await this.hosts.get(url.hostname);
      const result = await this.request(url, { Accept: '*/*' }, async response => {
        if (DIRECTIONS.has(response.status)) {
          const location = response.headers.get('Location');
          if (!location) throw new CaptureError('The upstream redirect has no destination.', 502);
          return { redirect: publicUrl(new URL(location, url).href) };
        }
        if (!response.ok) throw new CaptureError(`The upstream server returned HTTP ${response.status}.`, 502);
        const declared = Number(response.headers.get('Content-Length'));
        if (declared > MAX_BODY) throw new CaptureError('Response exceeds the size limit.', 413);
        const bytes = await readBounded(response.body, MAX_BODY, length => {
          this.bytes += length;
          if (this.bytes > MAX_TOTAL) throw new CaptureError('Reached the total download size limit.', 413);
        });
        const contentType = response.headers.get('Content-Type') ?? '';
        return { url: url.href, bytes, contentType, mime: contentType.split(';')[0].trim().toLowerCase() };
      });
      if (!result.redirect) {
        if (!this.cache.has(result.url)) this.cache.set(result.url, Promise.resolve(result));
        return result;
      }
      url = result.redirect;
    }
    throw new CaptureError('The upstream server returned too many redirects.', 502);
  }

  get(input) {
    const url = publicUrl(input);
    if (!this.cache.has(url.href)) this.cache.set(url.href, this.follow(url));
    return this.cache.get(url.href);
  }
}
