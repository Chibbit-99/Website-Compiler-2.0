import { compileWebsite } from './compiler.js';
import { CaptureError, readBounded } from './network.js';
import { INTERFACE } from './interface.js';

const BASE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

function problem(message, status, headers = {}) {
  return Response.json({ error: message }, { status, headers: { ...BASE_HEADERS, ...headers } });
}

function intOption(value, fallback, min, max, name) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new CaptureError(`${name} must be an integer from ${min} to ${max}.`, 400);
  }
  return value;
}

export default {
  async fetch(request, env = {}) {
    const url = new URL(request.url);
    if (url.pathname === '/') {
      if (request.method !== 'GET') return problem('Use GET to open the compiler.', 405, { Allow: 'GET' });
      return new Response(INTERFACE, { headers: {
        ...BASE_HEADERS,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
      } });
    }
    if (url.pathname !== '/api/compile') return problem('Page not found.', 404);
    if (request.method !== 'POST') return problem('Use POST to compile a website.', 405, { Allow: 'POST' });
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return problem('Submit capture requests from the compiler’s own origin.', 403);
    if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return problem('Send an application/json request body.', 415);
    }

    try {
      const bytes = await readBounded(request.body, 8192);
      let input;
      try {
        input = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        throw new CaptureError('The request body must contain valid JSON.', 400);
      }
      if (!input || typeof input.url !== 'string' || input.url.length > 4000) {
        throw new CaptureError('Supply a website URL of up to 4,000 characters.', 400);
      }
      if (input.minify !== undefined && typeof input.minify !== 'boolean') {
        throw new CaptureError('minify must be a boolean.', 400);
      }
      const options = {
        ownHost: url.hostname,
        maxPages: intOption(input.maxPages, 5, 1, 20, 'maxPages'),
        depth: intOption(input.depth, 2, 0, 5, 'depth'),
        minify: input.minify ?? false,
        maxFetches: intOption(env.MAX_FETCHES === undefined ? undefined : Number(env.MAX_FETCHES), 45, 3, 250, 'MAX_FETCHES'),
      };
      const { html, summary, url: captured } = await compileWebsite(input.url.trim(), options);
      const host = new URL(captured).hostname.replace(/[^a-z0-9.-]/gi, '-');
      return new Response(html, { headers: {
        ...BASE_HEADERS,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Disposition': `attachment; filename="${host}-offline.html"`,
        'Content-Security-Policy': "sandbox; default-src 'none'",
        'X-Archive-Pages': String(summary.pages),
        'X-Archive-Resources': String(summary.resources),
        'X-Archive-Warnings': String(summary.warnings),
      } });
    } catch (error) {
      if (error instanceof CaptureError) return problem(error.message, error.status);
      console.error(error);
      return problem('The compiler failed while assembling the archive.', 500);
    }
  },
};
