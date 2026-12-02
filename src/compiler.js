import { parse, serialize, defaultTreeAdapter as tree } from 'parse5';
import parseSrcset from 'parse-srcset';
import { Assets, isData, isHtml } from './assets.js';
import { ModuleGraph } from './modules.js';
import { CaptureError, CaptureNetwork, dataUrl, decode, isHttp, publicUrl, resolveUrl } from './network.js';
import { createArchive, PAGE_POLICY, pageNavigation } from './viewer.js';

const NS = 'http://www.w3.org/1999/xhtml';
const HTML_LIMIT = 1_500_000;
const PAGE_BUNDLE_LIMIT = 8 * 1024 * 1024;
const ARCHIVE_LIMIT = 20 * 1024 * 1024;
const NON_PAGE = /\.(?:avif|bmp|gif|ico|jpe?g|png|svg|webp|mp[34]|ogg|wav|webm|woff2?|ttf|otf|eot|pdf|epub|j[st]s|m?js|css|json|xml|zip|gz|rar|7z|exe|dmg|deb)$/i;
const SCRIPT_MIME = /^(?:application|text)\/(?:x-)?(?:javascript|ecmascript|jscript|livescript)(?:1\.\d)?$/i;
const EMBED = {
  img: ['src'], image: ['href'], use: ['href'], feimage: ['href'],
  audio: ['src'], video: ['src', 'poster'], source: ['src'], track: ['src'],
  input: ['src'], body: ['background'], table: ['background'], tr: ['background'], td: ['background'],
};
const ACTIVE_FRAMES = new Set(['iframe', 'frame', 'object', 'embed', 'portal', 'fencedframe']);
const LINK_SKIP = /(?:^|\s)(?:preload|modulepreload|prefetch|preconnect|dns-prefetch|prerender|manifest|expect)(?:\s|$)/;

function* nodes(parent, depth = 0) {
  if (depth > 250) throw new CaptureError('The HTML has too many levels of nested markup.');
  for (const child of parent.childNodes ?? []) {
    yield child;
    yield* nodes(child, depth + 1);
    if (child.content) yield* nodes(child.content, depth + 1);
  }
}

const attribute = (node, name) => node.attrs?.find(attr => attr.name === name)?.value;

function set(node, name, value) {
  const index = node.attrs.findIndex(attr => attr.name === name);
  if (value === null) {
    if (index >= 0) node.attrs.splice(index, 1);
  } else if (index >= 0) {
    node.attrs[index].value = value;
  } else {
    node.attrs.push({ name, value });
  }
}

function element(tag, attrs, contents = '') {
  const result = tree.createElement(tag, NS, Object.entries(attrs).map(([name, value]) => ({ name, value })));
  if (contents) tree.insertText(result, contents);
  return result;
}

function textContent(node) {
  return (node.childNodes ?? []).filter(child => child.nodeName === '#text').map(child => child.value).join('');
}

function replaceText(node, text) {
  node.childNodes = [];
  if (text) tree.insertText(node, text);
}

function pageKey(url) {
  const absolute = new URL(url);
  absolute.hash = '';
  if (isHttp(absolute)) absolute.hostname = absolute.hostname.replace(/\.$/, '');
  return absolute.href;
}

function pageDocument(resource) {
  if (!isHtml(resource)) throw new CaptureError('The URL does not return an HTML page.', 415);
  if (resource.bytes.length > HTML_LIMIT) throw new CaptureError('The HTML page exceeds the page size limit.', 413);
  const document = parse(decode(resource.bytes, resource.contentType));
  const html = document.childNodes.find(node => node.tagName === 'html');
  const head = html.childNodes.find(node => node.tagName === 'head');
  const all = [...nodes(document)];
  const reference = all.find(node => node.tagName === 'base' && attribute(node, 'href') !== undefined);
  const base = reference && resolveUrl(attribute(reference, 'href'), resource.url);
  return {
    document, head, nodes: all, url: resource.url, base: isHttp(base) ? base.href : resource.url,
    title: textContent(all.find(node => node.tagName === 'title') ?? {}).trim()
      || new URL(resource.url).pathname,
  };
}

async function discover(start, network, options, report) {
  const entry = pageDocument(await network.get(start));
  const pages = [{ ...entry, depth: 0 }];
  const aliases = new Map([[start, 0], [entry.url, 0]]);
  const seen = new Set(aliases.keys());
  const origin = new URL(entry.url).origin;
  let capped = false;
  for (let index = 0; index < pages.length; index += 1) {
    const page = pages[index];
    if (page.depth >= options.depth) continue;
    for (const node of page.nodes) {
      if (node.tagName !== 'a' && node.tagName !== 'area') continue;
      if (attribute(node, 'download') !== undefined) continue;
      const url = resolveUrl(attribute(node, 'href') ?? '', page.base);
      if (!isHttp(url) || url.origin !== origin || NON_PAGE.test(url.pathname)) continue;
      const key = pageKey(url);
      if (seen.has(key)) continue;
      if (pages.length >= options.maxPages) {
        capped = true;
        break;
      }
      seen.add(key);
      try {
        const resource = await network.get(key);
        if (new URL(resource.url).origin !== origin) {
          report('Page', key, 'The page redirected outside the captured origin.');
          continue;
        }
        if (aliases.has(resource.url)) {
          aliases.set(key, aliases.get(resource.url));
          continue;
        }
        const candidate = pageDocument(resource);
        aliases.set(key, pages.length);
        aliases.set(resource.url, pages.length);
        seen.add(resource.url);
        pages.push({ ...candidate, depth: page.depth + 1 });
      } catch (error) {
        report('Page', key, error.message);
        if (network.requests >= network.maxFetches) break;
      }
    }
    if (capped || network.requests >= network.maxFetches) break;
  }
  if (capped && options.maxPages > 1) report('Crawl', entry.url, `Stopped at the ${options.maxPages}-page limit.`);
  return { pages, aliases };
}

function rewriteLink(node, page, aliases) {
  const reference = attribute(node, 'href');
  if (reference === undefined) return;
  const target = resolveUrl(reference, page.base);
  set(node, 'target', null);
  set(node, 'ping', null);
  set(node, 'download', null);
  if (!isHttp(target)) {
    if (!['mailto:', 'tel:'].includes(target?.protocol)) set(node, 'href', null);
    return;
  }
  const id = aliases.get(pageKey(target));
  if (id === undefined) {
    set(node, 'href', target.href);
    return;
  }
  set(node, 'data-archive-page', String(id));
  set(node, 'data-archive-anchor', target.hash.slice(1));
  set(node, 'href', target.hash || '#');
}

async function rewriteScript(node, graph, assets, page, deferred) {
  const type = (attribute(node, 'type') ?? '').trim().toLowerCase();
  if (type === 'importmap' || type === 'speculationrules') {
    tree.detachNode(node);
    return;
  }
  if (type && type !== 'module' && !SCRIPT_MIME.test(type.split(';')[0])) return;
  const src = attribute(node, 'src');
  if (src === undefined) {
    const original = textContent(node);
    const script = type === 'module'
      ? await graph.transform(original, page.base)
      : await assets.javascript(original, page.url);
    if (script !== original) replaceText(node, script.replace(/<\/script/gi, '<\\/script'));
    return;
  }
  const url = resolveUrl(src, page.base);
  const classic = type !== 'module';
  if (!isData(url) && !isHttp(url)) {
    assets.report('Script', src, 'Unsupported script URL.');
    tree.detachNode(node);
    return;
  }
  for (const attr of ['integrity', 'crossorigin', 'nonce', 'referrerpolicy', 'attributionsrc']) set(node, attr, null);
  if (classic && !isData(url)) {
    const resource = await assets.fetch(url, 'Script');
    if (!resource) {
      tree.detachNode(node);
      return;
    }
    const hint = attribute(node, 'charset');
    const source = decode(resource.bytes, resource.contentType, hint);
    const script = await assets.javascript(source.replace(/^[\t ]*\/\/[#@]\s*sourceMappingURL=[^\r\n]*$/gm, ''), resource.url);
    set(node, 'charset', null);
    set(node, 'src', dataUrl('text/javascript;charset=utf-8', script));
  } else if (!classic) {
    deferred.push([node, graph.register(url)]);
  }
}

async function rewriteNode(node, assets, graph, page, aliases, deferred) {
  if (node.nodeName === '#comment' && assets.options.minify && !/^\s*(?:\[if\b|\[endif\b|!)/i.test(node.data)) {
    tree.detachNode(node);
  }
  if (!node.tagName) return;
  const tag = node.tagName.toLowerCase();
  if (ACTIVE_FRAMES.has(tag)) {
    assets.report('Embedded document', attribute(node, 'src') ?? attribute(node, 'data') ?? page.url, 'Embedded frames are omitted from the offline file.');
    tree.detachNode(node);
    return;
  }
  if (tag === 'base' || (tag === 'meta' && (
    attribute(node, 'charset') !== undefined || /^(?:refresh|content-security-policy|content-type)$/i.test(attribute(node, 'http-equiv') ?? '')
  ))) {
    tree.detachNode(node);
    return;
  }
  set(node, 'attributionsrc', null);
  if (tag === 'script') {
    await rewriteScript(node, graph, assets, page, deferred);
    return;
  }
  if (tag === 'link') {
    const rel = (attribute(node, 'rel') ?? '').toLowerCase();
    const href = attribute(node, 'href') ?? '';
    const url = resolveUrl(href, page.base);
    if (LINK_SKIP.test(rel)) {
      tree.detachNode(node);
    } else if (/\bstylesheet\b/.test(rel)) {
      if (isData(url)) return;
      const css = isHttp(url) ? await assets.stylesheet(url) : null;
      if (css === null) {
        if (!isHttp(url)) assets.report('Stylesheet', href, 'Unsupported stylesheet URL.');
        tree.detachNode(node);
        return;
      }
      set(node, 'href', dataUrl('text/css;charset=utf-8', css));
      for (const name of ['integrity', 'crossorigin', 'nonce']) set(node, name, null);
    } else if (/\b(?:apple-touch-icon|mask-icon|icon)\b/.test(rel)) {
      set(node, 'href', href ? await assets.binary(href, page.base) : null);
    } else if (isHttp(url)) {
      set(node, 'href', url.href);
    }
  }
  if (tag === 'a' || tag === 'area') rewriteLink(node, page, aliases);
  if (tag === 'form' || tag === 'input' || tag === 'button') {
    for (const name of ['action', 'formaction']) {
      const value = attribute(node, name);
      if (value !== undefined) {
        const url = resolveUrl(value, page.base);
        set(node, name, isHttp(url) ? url.href : null);
      }
    }
  }
  if (tag === 'style') replaceText(node, (await assets.css(textContent(node), page.base) ?? '').replace(/<\/style/gi, '<\\/style'));
  const style = attribute(node, 'style');
  if (style !== undefined) set(node, 'style', await assets.css(style, page.base, { inline: true }));
  for (const name of EMBED[tag] ?? []) {
    const value = attribute(node, name);
    if (value) {
      set(node, name, await assets.binary(value, page.base));
      set(node, 'crossorigin', null);
    }
  }
  if (tag === 'img' || tag === 'source') {
    const listed = attribute(node, 'srcset');
    if (listed) {
      const entries = parseSrcset(listed);
      const candidates = await Promise.all(entries.map(async choice => {
        const target = await assets.binary(choice.url, page.base);
        if (!target) return null;
        const descriptors = `${choice.w ? ` ${choice.w}w` : ''}${choice.h ? ` ${choice.h}h` : ''}${choice.d ? ` ${choice.d}x` : ''}`;
        return target + descriptors;
      }));
      set(node, 'srcset', candidates.filter(Boolean).join(', ') || null);
    }
  }
}

async function renderPage(page, assets, report, aliases) {
  const graph = new ModuleGraph(assets, report, page.base);
  for (const node of page.nodes) {
    if (node.tagName === 'script' && attribute(node, 'type')?.trim().toLowerCase() === 'importmap') {
      graph.readImportMap(textContent(node));
    }
  }

  const deferred = [];
  let size = 0;
  const reserve = length => {
    size += length;
    if (size > PAGE_BUNDLE_LIMIT) throw new CaptureError('An embedded page exceeds the output size limit.', 413);
  };
  for (const node of page.nodes) {
    await rewriteNode(node, assets, graph, page, aliases, deferred);
    if (!node.parentNode) continue;
    for (const attr of node.attrs ?? []) reserve(attr.name.length + attr.value.length);
    if (node.nodeName === '#text') reserve(node.value.length);
    if (node.tagName === 'script' || node.tagName === 'style') reserve(textContent(node).length);
  }
  const imports = await graph.bundle(reserve);
  for (const [node, id] of deferred) {
    const source = imports[id] ?? id;
    reserve(source.length);
    set(node, 'src', source);
  }
  const first = page.head.childNodes[0];
  const insert = node => first ? tree.insertBefore(page.head, node, first) : tree.appendChild(page.head, node);
  insert(element('meta', { charset: 'utf-8' }));
  insert(element('meta', { 'http-equiv': 'Content-Security-Policy', content: PAGE_POLICY }));
  insert(element('script', {}, `(${pageNavigation.toString()})();`));
  if (Object.keys(imports).length) {
    insert(element('script', { type: 'importmap' }, JSON.stringify({ imports })));
  }
  return serialize(page.document);
}

export async function compileWebsite(input, options, fetcher = fetch) {
  const entry = publicUrl(input);
  const network = new CaptureNetwork(fetcher, options);
  const warnings = [];
  const reported = new Set();
  function report(kind, url, detail) {
    const warning = { kind, url: String(url).slice(0, 600), detail };
    const key = JSON.stringify(warning);
    if (!reported.has(key)) {
      reported.add(key);
      if (warnings.length < 100) warnings.push(warning);
    }
  }

  const { pages, aliases } = await discover(entry.href, network, options, report);
  const assets = new Assets(network, options, report);
  const archivePages = [];
  let total = 0;
  const encoder = new TextEncoder();
  for (const page of pages) {
    const html = await renderPage(page, assets, report, aliases);
    total += encoder.encode(html).length;
    if (total > ARCHIVE_LIMIT) throw new CaptureError('The archive is too large. Try a smaller page limit or enable minification.', 413);
    archivePages.push({ title: page.title.slice(0, 200), url: page.url, base: page.base, html });
  }
  const summary = { pages: pages.length, resources: assets.used.size, requests: network.requests, warnings: reported.size };
  const html = createArchive({ pages: archivePages, routes: [...aliases], summary, warnings, initialAnchor: resolveUrl(input)?.hash.slice(1) ?? '' });
  if (encoder.encode(html).length > ARCHIVE_LIMIT) throw new CaptureError('The final HTML exceeds the archive size limit.', 413);
  return { html, summary, url: pages[0].url };
}
