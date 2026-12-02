import { parse } from 'acorn';
import { simple } from 'acorn-walk';
import { dataUrl, decode, isHttp, resolveUrl } from './network.js';
import { isData } from './assets.js';

const URL_LIKE = /^(?:\.{1,2}\/|\/|[a-z][a-z\d+.-]*:)/i;

function normalizeSpecifier(value, base) {
  return URL_LIKE.test(value) ? resolveUrl(value, base)?.href ?? value : value;
}

function readMappings(object, base, mappings) {
  if (!object || typeof object !== 'object' || Array.isArray(object)) return;
  for (const [key, value] of Object.entries(object)) {
    const name = normalizeSpecifier(key, base);
    const target = typeof value === 'string' && URL_LIKE.test(value) ? resolveUrl(value, base)?.href : null;
    if (!mappings.has(name)) mappings.set(name, name.endsWith('/') && !target?.endsWith('/') ? null : target);
  }
}

function applyMappings(entries, specifier) {
  if (entries.has(specifier)) return entries.get(specifier);
  const prefix = [...entries.keys()].filter(key => key.endsWith('/') && specifier.startsWith(key))
    .sort((left, right) => right.length - left.length)[0];
  if (!prefix) return undefined;
  const base = entries.get(prefix);
  if (!base) return null;
  const target = resolveUrl(specifier.slice(prefix.length), base)?.href;
  return target?.startsWith(base) ? target : null;
}

function textLiteral(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
}

function isMetaUrl(node) {
  return node?.type === 'MemberExpression' && node.object.type === 'MetaProperty'
    && node.object.meta.name === 'import' && node.object.property.name === 'meta'
    && (node.computed ? textLiteral(node.property) : node.property.name) === 'url';
}

function positionEdit(node, replacement) {
  return { start: node.start, end: node.end, replacement };
}

export class ModuleGraph {
  constructor(assets, report, base) {
    this.assets = assets;
    this.report = report;
    this.base = base;
    this.imports = new Map();
    this.scopes = new Map();
    this.records = new Map();
    this.queue = [];
    this.entries = {};
    this.missing = '@website-archive/unavailable';
  }

  readImportMap(source) {
    try {
      const map = JSON.parse(source);
      if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error();
      readMappings(map.imports, this.base, this.imports);
      for (const [scope, entries] of Object.entries(map.scopes ?? {})) {
        const url = resolveUrl(scope, this.base);
        if (!url) continue;
        if (!this.scopes.has(url.href)) this.scopes.set(url.href, new Map());
        readMappings(entries, this.base, this.scopes.get(url.href));
      }
    } catch {
      this.report('Import map', this.base, 'The import map could not be parsed.');
    }
  }

  resolve(raw, from) {
    const specifier = normalizeSpecifier(raw, from);
    const scopes = [...this.scopes.keys()].filter(scope => scope === from || (scope.endsWith('/') && from.startsWith(scope)))
      .sort((left, right) => right.length - left.length);
    for (const scope of scopes) {
      const mapped = applyMappings(this.scopes.get(scope), specifier);
      if (mapped !== undefined) return mapped;
    }
    const mapped = applyMappings(this.imports, specifier);
    if (mapped !== undefined) return mapped;
    return URL_LIKE.test(raw) ? specifier : null;
  }

  unavailable(reference, detail) {
    this.report('JavaScript module', reference, detail);
    this.entries[this.missing] ??= dataUrl('text/javascript;charset=utf-8', 'throw new Error("A required module was unavailable during capture.");');
    return this.missing;
  }

  register(url, kind = 'javascript') {
    if (isData(url)) return url.href;
    if (!isHttp(url)) return this.unavailable(url?.href ?? this.base, 'Unsupported module URL.');
    const key = kind + ':' + url.href;
    if (this.records.has(key)) return this.records.get(key).id;
    if (this.records.size >= 120) return this.unavailable(url.href, 'Reached the module graph limit.');
    const record = { id: `@website-archive/module-${this.records.size + 1}`, url, kind };
    this.records.set(key, record);
    this.queue.push(record);
    return record.id;
  }

  dependency(node, from, kind) {
    const raw = textLiteral(node);
    const destination = raw === null ? null : this.resolve(raw, from);
    if (!destination) {
      return this.unavailable(raw ?? from, raw === null
        ? 'A computed dynamic import cannot be resolved at capture time.' : 'The module specifier could not be resolved.');
    }
    return this.register(resolveUrl(destination, from), kind);
  }

  async transform(source, from, metaUrl = from) {
    const edits = [];
    const scheduled = [];
    let ast;
    try {
      ast = parse(source, {
        ecmaVersion: 'latest', sourceType: 'module',
        onComment: (_, value, start, end) => {
          if (/^[#@]\s*sourceMappingURL=/.test(value.trim())) edits.push({ start, end, replacement: '' });
        },
      });
    } catch {
      this.report('JavaScript module', from, 'The module could not be parsed for offline use.');
      return 'throw new Error("The compiler could not parse this module.");';
    }
    const staticImport = node => {
      if (!node.source) return;
      const kind = node.attributes?.find(attribute => (textLiteral(attribute.key) ?? attribute.key.name) === 'type')?.value.value;
      edits.push(positionEdit(node.source, JSON.stringify(this.dependency(node.source, from, kind))));
    };
    simple(ast, {
      ImportDeclaration: staticImport,
      ExportNamedDeclaration: staticImport,
      ExportAllDeclaration: staticImport,
      ImportExpression: node => {
        const attributes = node.options?.properties?.find(property => (textLiteral(property.key) ?? property.key?.name) === 'with');
        const type = attributes?.value?.properties?.find(property => (textLiteral(property.key) ?? property.key?.name) === 'type');
        edits.push(positionEdit(node.source, JSON.stringify(this.dependency(node.source, from, textLiteral(type?.value) ?? undefined))));
      },
      MemberExpression: node => {
        if (isMetaUrl(node)) edits.push(positionEdit(node, JSON.stringify(metaUrl)));
      },
      NewExpression: node => {
        if (node.callee.type !== 'Identifier' || node.callee.name !== 'URL' || !isMetaUrl(node.arguments[1])) return;
        const reference = textLiteral(node.arguments[0]);
        if (reference === null) return;
        scheduled.push(this.assets.binary(reference, metaUrl).then(embedded => {
          edits.push(positionEdit(node.arguments[0], JSON.stringify(embedded ?? 'data:,')));
        }));
      },
    });
    await Promise.all(scheduled);
    edits.sort((left, right) => left.start - right.start || right.end - left.end);
    const pieces = [];
    let cursor = 0;
    for (const { start, end, replacement } of edits) {
      if (start < cursor) continue;
      pieces.push(source.slice(cursor, start), replacement);
      cursor = end;
    }
    pieces.push(source.slice(cursor));
    return this.assets.javascript(pieces.join(''), from, true);
  }

  async bundle(reserve) {
    const compiled = new Map();
    const failure = dataUrl('text/javascript;charset=utf-8', 'throw new Error("A required module was unavailable during capture.");');
    for (const { id, url, kind } of this.queue) {
      const resource = await this.assets.fetch(url, 'JavaScript module');
      let output = failure;
      if (resource) {
        const address = resource.url + url.hash;
        const key = kind + ':' + address;
        if (compiled.has(key)) {
          output = compiled.get(key);
        } else {
          const source = decode(resource.bytes, resource.contentType);
          if (kind === 'json' || resource.mime === 'application/json') {
            output = dataUrl('application/json;charset=utf-8', source);
          } else if (kind === 'css') {
            const css = await this.assets.css(source, resource.url);
            output = dataUrl('text/css;charset=utf-8', css ?? '');
          } else {
            output = dataUrl('text/javascript;charset=utf-8', await this.transform(source, address));
          }
          // Browser module identity is the URL, even when two files contain identical source.
          output += '#' + id.split('/').at(-1);
          compiled.set(key, output);
        }
      }
      reserve(output.length);
      this.entries[id] = output;
    }
    return this.entries;
  }
}
