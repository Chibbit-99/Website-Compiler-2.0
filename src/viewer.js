export const PAGE_POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline' data: blob:",
  "style-src 'unsafe-inline' data: blob:",
  'img-src data: blob:',
  'font-src data: blob:',
  'media-src data: blob:',
  'connect-src data: blob:',
  "frame-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

export function pageNavigation() {
  const send = (action, data = {}) => parent.postMessage({ websiteArchive: action, ...data }, '*');
  addEventListener('message', event => {
    if (event.source !== parent || event.data?.websiteArchive !== 'scroll') return;
    const raw = event.data.anchor;
    if (!raw) {
      scrollTo(0, 0);
      return;
    }
    let name = raw;
    try {
      name = decodeURIComponent(raw);
    } catch {}
    const target = document.getElementById(name) ?? Array.from(document.getElementsByName(name))
      .find(element => element.tagName === 'A');
    if (target) target.scrollIntoView();
    else if (name.toLowerCase() === 'top') scrollTo(0, 0);
  });
  function followLink(event) {
    if (event.defaultPrevented || (event.button !== 0 && event.button !== 1)) return;
    const link = event.composedPath().find(node => ['a', 'area'].includes(node.localName) && node.hasAttribute('href'));
    if (!link) return;
    event.preventDefault();
    if (link.hasAttribute('data-archive-page')) {
      send('navigate', { page: Number(link.getAttribute('data-archive-page')), anchor: link.getAttribute('data-archive-anchor') });
    } else {
      send('outside', { url: link.getAttribute('href') });
    }
  }
  addEventListener('click', followLink);
  addEventListener('auxclick', followLink);
  addEventListener('submit', event => {
    if (event.defaultPrevented) return;
    event.preventDefault();
    send('form');
  });
}

function runViewer() {
  const archive = JSON.parse(document.getElementById('archive-data').textContent);
  const routes = new Map(archive.routes);
  let view = document.getElementById('page');
  const picker = document.getElementById('page-picker');
  const original = document.getElementById('source');
  const notice = document.getElementById('notice');
  const noticeText = document.getElementById('notice-text');
  const outbound = document.getElementById('outbound');
  let current = -1;

  function showNotice(message, url = '') {
    noticeText.textContent = message;
    outbound.hidden = !url;
    if (url) outbound.href = url;
    else outbound.removeAttribute('href');
    notice.hidden = false;
  }

  function scrollToAnchor(anchor) {
    view.contentWindow?.postMessage({ websiteArchive: 'scroll', anchor }, '*');
  }

  function readRoute() {
    const route = new URLSearchParams(location.hash.slice(1));
    const page = Number(route.get('page') ?? 1) - 1;
    const anchor = route.get('anchor') ?? (route.has('page') ? '' : archive.initialAnchor);
    return { page: Number.isInteger(page) && archive.pages[page] ? page : 0, anchor };
  }

  function render() {
    const { page, anchor } = readRoute();
    if (page === current) {
      scrollToAnchor(anchor);
      return;
    }
    current = page;
    notice.hidden = true;
    const entry = archive.pages[page];
    picker.value = String(page);
    original.href = entry.url;
    const frame = document.createElement('iframe');
    frame.id = 'page';
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.title = entry.title;
    frame.srcdoc = entry.html;
    frame.addEventListener('load', () => scrollToAnchor(readRoute().anchor));
    view.replaceWith(frame);
    view = frame;
    document.title = entry.title + ' — Website archive';
  }

  function navigate(page, anchor = '') {
    if (!Number.isInteger(page) || !archive.pages[page] || typeof anchor !== 'string' || anchor.length > 4000) return;
    notice.hidden = true;
    const route = 'page=' + (page + 1) + (anchor ? '&anchor=' + encodeURIComponent(anchor) : '');
    if (location.hash.slice(1) === route) scrollToAnchor(anchor);
    else location.hash = route;
  }

  for (const [index, entry] of archive.pages.entries()) {
    const option = document.createElement('option');
    option.value = String(index);
    option.textContent = entry.title;
    picker.append(option);
  }
  const list = document.getElementById('warning-list');
  for (const warning of archive.warnings) {
    const row = document.createElement('li');
    row.textContent = warning.kind + ' — ' + warning.detail + ' ' + warning.url;
    list.append(row);
  }
  if (archive.summary.warnings > archive.warnings.length) {
    const row = document.createElement('li');
    row.textContent = (archive.summary.warnings - archive.warnings.length) + ' additional warnings';
    list.append(row);
  }

  picker.addEventListener('change', () => navigate(Number(picker.value)));
  document.getElementById('dismiss').addEventListener('click', () => { notice.hidden = true; });
  addEventListener('hashchange', render);
  addEventListener('message', event => {
    if (event.source !== view.contentWindow || event.origin !== 'null') return;
    const data = event.data;
    if (data?.websiteArchive === 'navigate') {
      navigate(data.page, data.anchor);
    } else if (data?.websiteArchive === 'form') {
      showNotice('This form needs the original website.', archive.pages[current]?.url);
    } else if (data?.websiteArchive === 'outside' && typeof data.url === 'string' && data.url.length < 8000) {
      try {
        const url = new URL(data.url, archive.pages[current]?.base);
        if (!['http:', 'https:', 'mailto:', 'tel:'].includes(url.protocol)) return;
        const original = url.href;
        const anchor = url.hash.slice(1);
        url.hash = '';
        const captured = routes.get(url.href);
        if (captured === undefined) showNotice('This link leads outside the archive.', original);
        else navigate(captured, anchor);
      } catch {}
    }
  });
  render();
}

export function createArchive(archive) {
  const data = JSON.stringify(archive).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${PAGE_POLICY}">
<title>Website archive</title>
<style>
:root{font:15px system-ui,sans-serif;color:#22262b;background:#f5f6f7}
body{margin:0;min-height:100vh;height:100dvh;display:flex;flex-direction:column}
header,#notice,details{padding:.6rem .9rem;background:#f5f6f7;border-bottom:1px solid #d8dadd}
header,#notice{display:flex;align-items:center;gap:.75rem;flex-wrap:wrap}
header label{display:flex;align-items:center;gap:.5rem;min-width:0;flex:1}
select{font:inherit;color:inherit;background:#fff;border:1px solid #adb2ba;border-radius:.3rem;padding:.25rem .5rem;min-width:0;max-width:100%}
a{color:#275192}
details{max-height:35vh;overflow:auto}
summary{cursor:pointer}li{margin:.35rem 0;overflow-wrap:anywhere}
iframe{display:block;width:100%;flex:1;min-height:0;border:0;background:white}
[hidden]{display:none!important}
</style>
</head>
<body>
<header>
<label>Archived page <select id="page-picker"></select></label>
<a id="source" target="_blank" rel="noopener noreferrer">Open original</a>
</header>
${archive.summary.warnings ? `<details><summary>${archive.summary.warnings} capture warnings</summary><ul id="warning-list"></ul></details>` : '<ul id="warning-list" hidden></ul>'}
<div id="notice" role="status" hidden><span id="notice-text"></span><a id="outbound" target="_blank" rel="noopener noreferrer">Continue online</a><button id="dismiss" type="button">Dismiss</button></div>
<noscript>Enable JavaScript to open the archived pages.</noscript>
<iframe id="page" title="Archived website" sandbox="allow-scripts"></iframe>
<script type="application/json" id="archive-data">${data}</script>
<script>(${runViewer.toString()})();</script>
</body>
</html>`;
}
