import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { Miniflare, Response } from 'miniflare';
import { fixtureFetch } from './fixture.js';

const archiveData = /<script type="application\/json" id="archive-data">([^]*?)<\/script>/;
const script = /<script>([^]*?)<\/script>/;

function browserStub() {
  return {
    addEventListener() {},
    setAttribute() {},
    removeAttribute() {},
    replaceWith() {},
    append() {},
  };
}

test('the Wrangler bundle serves the form and produces a standalone viewer and page scripts', async () => {
  const bundle = await readFile(new URL('../dist/index.js', import.meta.url), 'utf8');
  const fake = fixtureFetch();
  const workerd = new Miniflare({
    workers: [{
      config: {
        name: 'compiler',
        compatibilityDate: '2026-11-29',
        compatibilityFlags: ['global_fetch_strictly_public', 'nodejs_compat'],
        manifest: {
          mainModule: 'index.js',
          modules: { 'index.js': { type: 'esm', contents: bundle } },
        },
      },
      dev: {
        outboundService: {
          type: 'fetcher',
          handler: async request => {
            const response = await fake(request.url);
            return new Response(response.body, { status: response.status, headers: Object.fromEntries(response.headers) });
          },
        },
      },
    }],
  });
  try {
    const home = await workerd.dispatchFetch('http://compiler.net/');
    assert.equal(home.status, 200);
    assert.match(await home.text(), /Compile website/);

    for (const minify of [false, true]) {
      const response = await workerd.dispatchFetch('http://compiler.net/api/compile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'http://compiler.net' },
        body: JSON.stringify({ url: 'https://fixture.net/start', maxPages: 3, depth: 2, minify }),
      });
      const html = await response.text();
      assert.equal(response.status, 200, html.slice(0, 500));
      assert.equal(response.headers.get('X-Archive-Pages'), '3');
      assert.match(response.headers.get('Content-Disposition'), /fixture\.net-offline\.html/);
      const payload = archiveData.exec(html)[1];
      const archive = JSON.parse(payload);
      const document = {
        getElementById: id => id === 'archive-data' ? { textContent: payload } : browserStub(),
        createElement: browserStub,
      };
      const globals = { document, addEventListener() {}, location: { hash: '' }, URL, URLSearchParams };
      runInNewContext(script.exec(html)[1], globals);
      assert.equal(document.title, 'Fixture home — Website archive');
      for (const page of archive.pages) runInNewContext(script.exec(page.html)[1], globals);
    }
  } finally {
    await workerd.dispose();
  }
});
