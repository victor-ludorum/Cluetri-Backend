import type { Request, Response } from '@google-cloud/functions-framework';

const GCS_QA_ORIGIN = 'https://storage.googleapis.com/cluetri-qa';
const ALLOWED_EXT_RE = /\.(html|xml|txt|json)$/i;

function resolveObjectPath(rawPath: string): string | null {
  let clean = rawPath.split('?')[0] || '/';
  if (clean.startsWith('/qa/')) {
    clean = clean.slice(4);
  } else if (clean === '/qa' || clean === '/') {
    clean = '';
  } else if (clean.startsWith('/')) {
    clean = clean.slice(1);
  }

  // Prevent path traversal
  if (clean.includes('..') || clean.includes('\\')) {
    return null;
  }

  if (!clean) {
    return 'index.html';
  }
  if (clean.endsWith('/')) {
    return `${clean}index.html`;
  }
  if (!ALLOWED_EXT_RE.test(clean)) {
    // Support clean URLs like /qa/ja or /qa/ja/what-to-reply-after-lol-text
    if (/^[a-z]{2}$/i.test(clean)) {
      return `${clean.toLowerCase()}/index.html`;
    }
    return `${clean}.html`;
  }
  return clean;
}

function getContentType(objectPath: string): string {
  if (objectPath.endsWith('.xml')) return 'application/xml; charset=utf-8';
  if (objectPath.endsWith('.txt')) return 'text/plain; charset=utf-8';
  if (objectPath.endsWith('.json')) return 'application/json; charset=utf-8';
  return 'text/html; charset=utf-8';
}

/**
 * Streams pre-built multilingual SEO/AEO Q&A pages from gs://cluetri-qa
 * behind https://cluetri.com/qa/* with global Firebase CDN caching.
 */
export async function serveQaHandler(req: Request, res: Response): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.status(405).send('Method Not Allowed');
    return;
  }

  const objectPath = resolveObjectPath(req.path || req.url || '/');
  if (!objectPath) {
    res.status(400).send('Invalid Q&A path');
    return;
  }

  const upstreamUrl = `${GCS_QA_ORIGIN}/${objectPath}`;
  try {
    const upstream = await fetch(upstreamUrl, { method: req.method });
    if (!upstream.ok) {
      res.status(upstream.status === 404 ? 404 : 502).send('Q&A page not found');
      return;
    }

    res.setHeader('Content-Type', getContentType(objectPath));
    res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400');
    res.setHeader('X-Robots-Tag', 'index, follow');

    if (req.method === 'HEAD') {
      res.status(200).end();
      return;
    }

    const body = await upstream.text();
    res.status(200).send(body);
  } catch (err) {
    console.error('[serveQaHandler] Upstream fetch error:', err);
    res.status(502).send('Failed to load Q&A page');
  }
}
