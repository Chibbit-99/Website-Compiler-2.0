# Single-File Website Compiler 2.0

A Cloudflare Worker that crawls a public website and returns one downloadable HTML file. Open the file in a current browser to follow captured links, switch pages and run compatible scripts offline.

## Run locally

Install Node.js 22 or later.

```sh
npm ci
npm run dev
```

Open [the local compiler](http://localhost:8787), enter a URL and select **Compile website**. The form controls the page limit, link depth and minification. Set the link depth to zero to capture one page.

## Deploy to Cloudflare

```sh
npx wrangler login
npm run deploy
```

Wrangler prints the URL of the deployed Worker. The project uses outbound fetch only. It requires no database, storage bucket, browser binding or application secret.

## HTTP API

Send an `application/json` POST to `/api/compile`. A successful response is an HTML attachment. The `X-Archive-Pages`, `X-Archive-Resources` and `X-Archive-Warnings` headers describe the capture. Errors return a JSON object containing `error`.

```sh
curl --fail-with-body http://localhost:8787/api/compile \
  -H 'Content-Type: application/json' \
  --data '{"url":"https://example.com","maxPages":5,"depth":2,"minify":false}' \
  --output website-offline.html
```

| Field | Default | Accepted values |
| --- | --- | --- |
| `url` | Required | A public HTTP or HTTPS URL with a hostname and standard port |
| `maxPages` | `5` | `1`–`20` pages, including the starting page |
| `depth` | `2` | `0`–`5` links from the starting page |
| `minify` | `false` | `true` or `false` |

## Capture behavior

- Crawls same-origin HTML links breadth-first. Captured links, redirects to captured pages and section anchors work in the archive. Links outside the capture offer an explicit way to open the original.
- Embeds stylesheets, nested CSS imports, web fonts, images, responsive image candidates and supported media. Resolves relative URLs against the document base or the redirected resource URL.
- Embeds classic scripts and native ES module graphs, including scoped import maps, cycles, re-exports and literal dynamic imports. It also captures literal module assets referenced with `new URL(path, import.meta.url)`.
- The offline viewer runs captured pages inside sandboxed frames and blocks network resource loads. The capture report lists skipped resources and crawl limits encountered during compilation.
- The Worker reads server responses without a browser rendering pass. Login sessions, server APIs, form submission, embedded frames and runtime-generated dependencies can require the online site. Computed dynamic imports are reported when encountered.
- Minification removes ordinary HTML comments and reduces CSS and JavaScript size. HTML whitespace with potential display effects is preserved.

## Limits

The compiler defaults to 45 outbound requests, including DNS checks and redirects. Each response is limited to 3 MiB, total upstream downloads to 10 MiB and the finished archive to 20 MiB. The compiler stops starting new requests after its 40-second capture deadline. A larger site can yield a partial capture with warnings. An archive that exceeds the output limits yields a size error.

Cloudflare Workers Free allows 50 external subrequests and 10 ms CPU time per invocation. Small pages can fit within those limits. Larger captures and minification can exceed the free CPU budget. On a paid plan, set the optional `MAX_FETCHES` Wrangler variable to a value from 3 to 250 to change the compiler’s outbound request budget. [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/)

## Verify

```sh
npm test
npm run build
npm run test:worker
```
