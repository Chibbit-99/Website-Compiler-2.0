const origin = 'https://fixture.net';
const image = '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="6"><rect width="9" height="6" fill="red"/></svg>';

const routes = {
  '/start': [302, null, '', { Location: '/docs/' }],
  '/docs/': ['text/html', `<!doctype html><html><head>
    <title>Fixture home</title><base href="/docs/">
    <link rel="stylesheet" integrity="original" href="../css/site.css">
    <style>p { background-image: image-set("../media/mark.svg" 1x, url("../media/other.svg") 2x) }</style>
    <script type="importmap">{"imports":{"tool":"./chunks/wrong.js","parts/":"./chunks/"},
      "scopes":{"./chunks/":{"tool":"./chunks/good.js"}}}</script>
    <script src="./classic.js" defer></script>
    <script src="./chunks/main.js" type="module"></script>
    <script type="module">import { label } from './chunks/main.js'; window.sharedModule = label;</script>
    </head><body>
    <h1>Fixture home</h1><!-- remove standalone comment when minified -->
    <a id="next" href="./chapter#details%20section">Read chapter</a>
    <a id="outside" href="https://outside.net/online">Outside</a>
    <picture><source srcset="../media/mark.svg 1x, ../media/other.svg 2x"><img id="mark" src="../media/mark.svg" alt=""></picture>
    <p id="sample"></p><div id="inline" style="background: url('../media/mark.svg')"></div>
    <iframe src="https://outside.net/frame"></iframe>
    </body></html>`],
  '/docs/chapter': [302, null, '', { Location: './chapter.html' }],
  '/docs/chapter.html': ['text/html', `<!doctype html><html><head><title>Fixture chapter</title>
    <link rel="stylesheet" href="../css/site.css"></head><body><a id="home" href="./">Home</a>
    <a href="./second.html">Next level</a>
    <div style="height:1500px"></div><h2 id="details section">Chapter details</h2><div style="height:1100px"></div></body></html>`],
  '/docs/second.html': ['text/html', '<!doctype html><title>Second level</title><a href="./">Home</a>'],
  '/css/site.css': ['text/css', `@import "./nested/colors.css" layer(theme) supports(display: grid) screen;
    @font-face {font-family:Fixture;src:url("../media/font.woff2") format("woff2")}
    .logo {background:url(../media/mark.svg)}
    /* remove CSS comment */`],
  '/css/nested/colors.css': ['text/css', '@import "./depth.css"; body {color: rgb(21, 42, 63)}'],
  '/css/nested/depth.css': ['text/css', '.chapter {background: url("../../media/other.svg#sample")}'],
  '/media/mark.svg': ['image/svg+xml', image],
  '/media/other.svg': ['image/svg+xml', image.replace('red', 'blue')],
  '/media/font.woff2': ['application/octet-stream', 'test font bytes'],
  '/docs/classic.js': ['text/javascript', 'window.classicResult = "classic";'],
  '/docs/chunks/main.js': ['text/javascript', `import { value } from "tool";
    import { cycleB } from "./cycle-b.js";
    import settings from "./settings.json" with {type: "json"};
    const { dynamic } = await import("parts/lazy.js");
    const asset = await fetch(new URL("../../media/mark.svg", import.meta.url)).then(response => response.text());
    export const label = value + cycleB() + dynamic + settings.tail;
    window.mainRuns = (window.mainRuns ?? 0) + 1;
    document.querySelector("#sample").textContent = label + (asset.includes("<svg") ? ":asset" : ":missing");`],
  '/docs/chunks/good.js': ['text/javascript', 'export const value = "scope:";'],
  '/docs/chunks/wrong.js': ['text/javascript', 'export const value = "wrong:";'],
  '/docs/chunks/cycle-b.js': ['text/javascript', 'import { cycleA } from "./cycle-a.js"; export function cycleB() { return cycleA() + "B:"; }'],
  '/docs/chunks/cycle-a.js': ['text/javascript', 'export { cycleB } from "./cycle-b.js"; export function cycleA() { return "A"; }'],
  '/docs/chunks/lazy.js': ['text/javascript', 'export const dynamic = "dynamic:";'],
  '/docs/chunks/settings.json': ['application/json', '{"tail":"json"}'],
};

export function fixtureFetch(calls = []) {
  return async (input, options) => {
    const url = new URL(input);
    calls.push({ url: url.href, options });
    if (url.hostname === 'cloudflare-dns.com') {
      const host = url.searchParams.get('name');
      const type = Number(url.searchParams.get('type'));
      const address = host === 'private.net' ? '192.168.0.1' : '93.184.216.34';
      return Response.json({ Status: 0, Answer: type === 1 ? [{ type, data: address }] : [] });
    }
    if (url.href === origin + '/private') return new Response(null, { status: 302, headers: { Location: 'https://private.net/' } });
    if (url.origin !== origin || !routes[url.pathname]) return new Response('Missing', { status: 404 });
    const [first, second, third, fourth] = routes[url.pathname];
    const [status, type, body, rest] = typeof first === 'number' ? [first, second, third, fourth] : [200, first, second, {}];
    return new Response(body, { status, headers: { ...rest, ...(type && { 'Content-Type': type }) } });
  };
}
