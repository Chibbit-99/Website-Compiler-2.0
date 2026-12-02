import postcss from 'postcss';
import valueParser from 'postcss-value-parser';
import { minify as minifyCss, minifyBlock } from 'csso';
import { minify as minifyJs } from 'terser';
import { CaptureError, dataUrl, decode, isHttp, resolveUrl } from './network.js';

const CSS_BUNDLE_LIMIT = 5 * 1024 * 1024;
const MIME = {
  avif: 'image/avif', bmp: 'image/bmp', gif: 'image/gif', ico: 'image/x-icon',
  jpeg: 'image/jpeg', jpg: 'image/jpeg', png: 'image/png', svg: 'image/svg+xml',
  webp: 'image/webp', apng: 'image/apng',
  eot: 'application/vnd.ms-fontobject', otf: 'font/otf', ttf: 'font/ttf',
  woff: 'font/woff', woff2: 'font/woff2',
  aac: 'audio/aac', mp3: 'audio/mpeg', mp4: 'video/mp4', m4a: 'audio/mp4',
  ogg: 'audio/ogg', ogv: 'video/ogg', wav: 'audio/wav', webm: 'video/webm',
  vtt: 'text/vtt', json: 'application/json', wasm: 'application/wasm',
  pdf: 'application/pdf', txt: 'text/plain', xml: 'application/xml',
};

const CSS_ESCAPE = /\\(?:([\da-f]{1,6})(?:\r\n|[\t\n\f\r ])?|(?:\r\n|[\n\r\f])|([^\n\r\f]))/gi;

function unescapeCss(value) {
  return value.replace(CSS_ESCAPE, (_, hex, char) => {
    if (!hex) return char ?? '';
    const code = Number.parseInt(hex, 16);
    return code && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
      ? String.fromCodePoint(code) : '\uFFFD';
  });
}

function cssString(value) {
  return { type: 'string', quote: '"', value: value.replace(/["\\]/g, '\\$&') };
}

function urlToken(node) {
  return node.nodes.find(token => token.type !== 'space' && token.type !== 'comment');
}

export function isData(url) {
  return url?.protocol === 'data:';
}

export function isHtml(resource) {
  if (['text/html', 'application/xhtml+xml'].includes(resource.mime)) return true;
  const sample = new TextDecoder().decode(resource.bytes.subarray(0, 600)).trimStart();
  return /^(?:<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>])/i.test(sample)
    && (!resource.mime || resource.mime === 'application/octet-stream' || resource.mime === 'text/plain');
}

export class Assets {
  constructor(network, options, report) {
    this.network = network;
    this.options = options;
    this.report = report;
    this.embedded = new Map();
    this.used = new Set();
    this.stylesheets = new Map();
  }

  async fetch(url, kind) {
    try {
      const resource = await this.network.get(url.href ?? url);
      if (isHtml(resource)) throw new Error('The server returned HTML.');
      this.used.add(resource.url);
      return resource;
    } catch (error) {
      this.report(kind, url.href ?? url, error.message);
      return null;
    }
  }

  async binary(reference, base) {
    if (reference.trim().startsWith('#')) return reference.trim();
    const url = resolveUrl(reference, base);
    if (isData(url)) return url.href;
    if (!isHttp(url)) {
      this.report('Asset', reference, 'The resource does not have an embeddable URL.');
      return null;
    }
    const fragment = url.hash;
    url.hash = '';
    if (!this.embedded.has(url.href)) this.embedded.set(url.href, this.embedBinary(url));
    const embedded = await this.embedded.get(url.href);
    return embedded ? embedded + fragment : null;
  }

  async embedBinary(url) {
    const resource = await this.fetch(url, 'Asset');
    if (!resource) return null;
    const ext = /\.([a-z\d]+)$/i.exec(new URL(resource.url).pathname)?.[1].toLowerCase();
    const type = resource.mime && resource.mime !== 'application/octet-stream'
      ? resource.mime : MIME[ext] ?? 'application/octet-stream';
    return dataUrl(type, resource.bytes);
  }

  async cssValue(value, base) {
    const parsed = valueParser(value);
    const edits = [];
    parsed.walk(node => {
      if (node.type === 'function' && node.value.toLowerCase() === 'url') {
        const token = urlToken(node);
        if (token?.value && ['word', 'string'].includes(token.type)) {
          edits.push((async () => {
            const target = await this.binary(unescapeCss(token.value), base);
            node.nodes = [cssString(target ?? 'data:,')];
          })());
        }
        return false;
      }
      if (node.type === 'function' && /^(?:-webkit-)?image-set$/i.test(node.value)) {
        for (const token of node.nodes.filter(child => child.type === 'string')) {
          edits.push((async () => {
            const target = await this.binary(unescapeCss(token.value), base);
            Object.assign(token, cssString(target ?? 'data:,'));
          })());
        }
      }
    });
    await Promise.all(edits);
    return parsed.toString();
  }

  async cssImport(rule, base, chain) {
    const parsed = valueParser(rule.params);
    const first = parsed.nodes.find(token => token.type !== 'space' && token.type !== 'comment');
    const token = first?.type === 'function' && first.value.toLowerCase() === 'url'
      ? urlToken(first) : first;
    const reference = token?.type === 'string' || token?.type === 'word' ? unescapeCss(token.value) : '';
    const url = reference && resolveUrl(reference, base);
    if (isData(url)) return;
    const css = isHttp(url) ? await this.stylesheet(url, chain) : null;
    if (css === null) {
      rule.remove();
      if (!isHttp(url)) this.report('CSS import', reference, 'Unsupported stylesheet URL.');
      return;
    }
    const replacement = cssString(dataUrl('text/css;charset=utf-8', css));
    Object.assign(first, { type: 'function', value: 'url', before: '', after: '', nodes: [replacement] });
    rule.params = parsed.toString();
  }

  async stylesheet(url, chain = new Set()) {
    const key = new URL(url);
    key.hash = '';
    if (chain.has(key.href) || chain.size >= 12) {
      this.report('CSS import', key.href, 'A circular import or stylesheet depth limit was reached.');
      return null;
    }
    const resource = await this.fetch(key, 'Stylesheet');
    if (!resource) return null;
    if (chain.has(resource.url)) {
      this.report('CSS import', resource.url, 'A circular import was skipped.');
      return null;
    }
    const transform = () => this.css(decode(resource.bytes, resource.contentType), resource.url, {
      chain: new Set([...chain, resource.url]),
    });
    if (chain.size) return transform();
    if (!this.stylesheets.has(resource.url)) this.stylesheets.set(resource.url, transform());
    return this.stylesheets.get(resource.url);
  }

  async css(source, base, { chain = new Set(), inline = false } = {}) {
    let root;
    try {
      root = postcss.parse(source);
    } catch {
      this.report('CSS', base, 'The stylesheet could not be parsed.');
      return null;
    }
    let size = source.length;
    const resize = (previous, next) => {
      size += next.length - previous.length;
      if (size > CSS_BUNDLE_LIMIT) throw new CaptureError('An embedded stylesheet exceeds the output size limit.', 413);
    };
    const imports = [];
    const declarations = [];
    root.walkAtRules(rule => {
      const name = rule.name.toLowerCase();
      if (name === 'charset') rule.remove();
      if (name === 'import') imports.push(rule);
    });
    root.walkDecls(decl => {
      if (/url\(|image-set\(/i.test(decl.value)) declarations.push(decl);
    });
    root.walkComments(comment => {
      if (/^#\s*sourceMappingURL=/.test(comment.text)) comment.remove();
    });
    for (const rule of imports) {
      const previous = rule.params;
      await this.cssImport(rule, base, chain);
      if (rule.parent) resize(previous, rule.params);
    }
    for (const decl of declarations) {
      const value = await this.cssValue(decl.value, base);
      resize(decl.value, value);
      decl.value = value;
    }
    const result = root.toString();
    if (!this.options.minify) return result;
    try {
      return (inline ? minifyBlock : minifyCss)(result, { restructure: false, comments: 'exclamation' }).css;
    } catch {
      this.report('CSS', base, 'Minification failed. The embedded stylesheet was kept.');
      return result;
    }
  }

  async javascript(source, url, module = false) {
    if (!this.options.minify) return source;
    try {
      const result = await minifyJs(source, {
        module, compress: false, mangle: false, format: { comments: /^!|@license|@preserve/i, inline_script: true },
      });
      return result.code;
    } catch {
      this.report('JavaScript', url, 'Minification failed. The original script was kept.');
      return source;
    }
  }
}
