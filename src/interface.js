function runCompilerForm() {
  const form = document.querySelector('form');
  const button = form.querySelector('button');
  const status = document.getElementById('status');
  const download = document.getElementById('download');
  let previousFile;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (previousFile) URL.revokeObjectURL(previousFile);
    download.hidden = true;
    button.disabled = true;
    form.setAttribute('aria-busy', 'true');
    status.textContent = 'Capturing pages and bundling resources…';
    const fields = new FormData(form);
    try {
      const response = await fetch('/api/compile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: String(fields.get('url')).trim(),
          maxPages: Number(fields.get('maxPages')),
          depth: Number(fields.get('depth')),
          minify: fields.has('minify'),
        }),
      });
      if (!response.ok) {
        const problem = await response.json().catch(() => null);
        throw new Error(problem?.error ?? 'The compiler returned HTTP ' + response.status + '.');
      }
      const blob = await response.blob();
      const file = /filename="([^"]+)"/.exec(response.headers.get('Content-Disposition') ?? '')?.[1] ?? 'website.html';
      previousFile = URL.createObjectURL(blob);
      download.href = previousFile;
      download.download = file;
      download.hidden = false;
      download.click();
      const pages = Number(response.headers.get('X-Archive-Pages'));
      const warnings = Number(response.headers.get('X-Archive-Warnings'));
      status.textContent = 'Saved ' + pages + (pages === 1 ? ' page' : ' pages') + '.'
        + (warnings ? ' See the download for ' + warnings + (warnings === 1 ? ' capture warning.' : ' capture warnings.') : '');
    } catch (error) {
      status.textContent = error.message;
    } finally {
      button.disabled = false;
      form.removeAttribute('aria-busy');
    }
  });
}

export const INTERFACE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Single-File Website Compiler</title>
<style>
:root{font-family:system-ui,sans-serif;background:#f8f7f2;color:#192b24;font-size:16px}
*{box-sizing:border-box}
body{margin:0;padding:clamp(1.25rem,5vw,4rem);border-top:.4rem solid #30684f}
main{max-width:46rem;margin:5vh auto}
h1{font-family:Georgia,serif;font-size:clamp(2.4rem,6vw,4.35rem);font-weight:500;letter-spacing:-.06em;line-height:.98;margin:0 0 1.25rem;max-width:13ch}
p{line-height:1.5}
.intro{color:#4c5c54;max-width:36rem;margin:0 0 2rem}
form{padding:clamp(1rem,4vw,2rem);border:1px solid #cdd5cb;border-radius:1rem;background:#fff}
label{display:grid;gap:.4rem;font-weight:600}
input,button{font:inherit}input:not([type=checkbox]){min-width:0;width:100%;border:1px solid #a8b4ab;border-radius:.4rem;padding:.6rem .75rem;color:inherit;background:#fff}
.options{display:grid;grid-template-columns:1fr 1fr;gap:1rem;margin:1.1rem 0}
.check{display:flex;align-items:center;gap:.55rem;font-weight:500}
.check input{accent-color:#30684f}
button{margin-top:1.2rem;color:white;background:#255740;border:0;border-radius:.45rem;padding:.7rem 1rem;font-weight:650;cursor:pointer}
button:disabled{opacity:.65;cursor:progress}
:focus-visible{outline:2px solid #30684f;outline-offset:3px}
#status{margin:.85rem 0 0}#status:empty{display:none}
#download{display:inline-block;margin-top:.5rem;color:#255740}#download[hidden]{display:none}
</style>
</head>
<body>
<main>
<h1>Single-File Website Compiler</h1>
<p class="intro">Enter a public URL to download its pages, styles, scripts, images and fonts as one offline HTML file.</p>
<form>
<label for="url">Website URL</label>
<input id="url" name="url" type="url" placeholder="https://example.com" required maxlength="4000" autocomplete="url">
<div class="options">
<label>Page limit <input name="maxPages" type="number" min="1" max="20" value="5" required></label>
<label>Link depth <input name="depth" type="number" min="0" max="5" value="2" required></label>
</div>
<label class="check"><input name="minify" type="checkbox"> Minify output</label>
<button type="submit">Compile website</button>
<p id="status" role="status"></p>
<a id="download" hidden>Download again</a>
</form>
</main>
<script>(${runCompilerForm.toString()})();</script>
</body>
</html>`;
