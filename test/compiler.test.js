import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileWebsite } from '../src/compiler.js';
import { publicUrl } from '../src/network.js';
import worker from '../src/index.js';
import { fixtureFetch } from './fixture.js';

const options = { maxPages: 3, depth: 2, minify: false, maxFetches: 45, ownHost: 'compiler.net' };
function readArchive(html) {
  return JSON.parse(/<script type="application\/json" id="archive-data">([^]*?)<\/script>/.exec(html)[1]);
}
function decodeData(uri) {
  return Buffer.from(uri.split(',')[1].split('#')[0], 'base64').toString();
}

test('archives linked pages, recursive CSS and a scoped, cyclic JavaScript module graph', async () => {
  const calls = [];
  const result = await compileWebsite('https://fixture.net/start#sample', options, fixtureFetch(calls));
  const { pages, initialAnchor, warnings } = readArchive(result.html);
  assert.deepEqual(pages.map(page => page.title), ['Fixture home', 'Fixture chapter', 'Second level']);
  assert.equal(initialAnchor, 'sample');
  assert.match(pages[0].html, /data-archive-page="1" data-archive-anchor="details%20section"/);
  assert.match(pages[0].html, /data:image\/svg\+xml;base64,[^"]+ 1x, data:image\/svg\+xml;base64,[^"]+ 2x/);
  assert.doesNotMatch(pages[0].html, /<iframe|integrity="original"|<base /);
  assert.equal(warnings[0].kind, 'Embedded document');
  const css = decodeData(/rel="stylesheet"[^>]+href="([^"]+)"/.exec(pages[0].html)[1]);
  assert.match(css, /font\/woff2;base64,/);
  assert.match(css, /layer\(theme\) supports\(display: grid\) screen/);
  const nested = decodeData(/@import url\("([^"]+)"/.exec(css)[1]);
  const deepest = decodeData(/@import url\("([^"]+)"/.exec(nested)[1]);
  assert.match(deepest, /data:image\/svg\+xml;base64,[^"]+#sample/);
  assert.equal(calls.filter(call => call.url.endsWith('/css/site.css')).length, 1);
  assert.ok(calls.every(call => call.options.redirect === 'manual' && call.options.method === 'GET'));
  assert.ok(calls.some(call => call.url.endsWith('/chunks/good.js')));
  assert.ok(calls.some(call => call.url.endsWith('/chunks/lazy.js')));
  assert.ok(!calls.some(call => /wrong\.js|outside\.net/.test(call.url)));
  assert.equal(result.summary.requests, calls.length);
});

test('supports a single page and minification', async () => {
  const result = await compileWebsite('https://fixture.net/start', { ...options, depth: 0, minify: true }, fixtureFetch());
  const { pages } = readArchive(result.html);
  assert.equal(pages.length, 1);
  assert.doesNotMatch(pages[0].html, /remove standalone comment/);
  assert.match(pages[0].html, /href="https:\/\/fixture\.net\/docs\/chapter#details%20section"/);
  const css = decodeData(/rel="stylesheet"[^>]+href="([^"]+)"/.exec(pages[0].html)[1]);
  assert.doesNotMatch(css, /remove CSS comment/);
});

test('blocks local targets and private DNS results through redirects', async () => {
  for (const url of ['file:///etc/passwd', 'http://[::1]', 'http://0x7f000001', 'http://foo.local', 'https://name:pass@fixture.net', 'https://fixture.net:8080']) {
    assert.throws(() => publicUrl(url), /public website hostname/);
  }
  const calls = [];
  await assert.rejects(compileWebsite('https://fixture.net/private', options, fixtureFetch(calls)), /non-public address/);
  assert.ok(!calls.some(call => call.url === 'https://private.net/'));
});

test('returns a partial archive when the outbound request budget is exhausted', async () => {
  const result = await compileWebsite('https://fixture.net/start', { ...options, maxFetches: 5 }, fixtureFetch());
  assert.equal(result.summary.pages, 1);
  assert.equal(result.summary.requests, 5);
  assert.ok(result.summary.warnings > 0);
});

test('isolates the form and validates the HTTP API contract', async () => {
  const endpoint = 'https://compiler.net/api/compile';
  const home = await worker.fetch(new Request('https://compiler.net/'));
  assert.equal(home.status, 200);
  assert.match(await home.text(), /name="maxPages"/);
  assert.equal((await worker.fetch(new Request(endpoint))).status, 405);
  assert.equal((await worker.fetch(new Request(endpoint, { method: 'POST', headers: { Origin: 'https://elsewhere.net' } }))).status, 403);
  const invalid = await worker.fetch(new Request(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://fixture.net', maxPages: 0 }),
  }));
  assert.equal(invalid.status, 400);
  assert.match((await invalid.json()).error, /maxPages/);
});
