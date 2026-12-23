import type { Request, Response } from '@google-cloud/functions-framework';

const GCS_QA_ORIGIN = 'https://storage.googleapis.com/cluetri-qa';
const ALLOWED_EXT_RE = /\.(html|xml|txt|json)$/i;
const QA_ARTICLE_PATH_RE = /^([a-z]{2})\/(?!index\.html$)([^/]+\.html)$/i;
const SITE_ORIGIN = 'https://cluetri.com';
const DEFAULT_LOGO_URL = `${SITE_ORIGIN}/play-store-icon-512.png`;
const DEFAULT_OG_IMAGE_URL = `${SITE_ORIGIN}/play-store-feature-graphic.png`;
const DEFAULT_DATE_PUBLISHED = '2026-12-01T00:00:00Z';

const QA_LOCALE_LABELS: Record<string, { home: string; qa: string; related: string }> = {
  en: { home: 'Home', qa: 'Dating Q&A', related: 'Related Questions' },
  hi: { home: 'होम', qa: 'डेटिंग Q&A', related: 'संबंधित सवाल' },
  ja: { home: 'ホーム', qa: '恋愛 Q&A', related: '関連する質問' },
  es: { home: 'Inicio', qa: 'Preguntas y Respuestas', related: 'Preguntas Relacionadas' },
  pt: { home: 'Início', qa: 'Perguntas e Respostas', related: 'Perguntas Relacionadas' },
  de: { home: 'Startseite', qa: 'Dating Q&A', related: 'Verwandte Fragen' },
  fr: { home: 'Accueil', qa: 'Questions & Réponses', related: 'Questions Similaires' },
  ar: { home: 'الرئيسية', qa: 'أسئلة وأجوبة المواعدة', related: 'أسئلة ذات صلة' },
};

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/gi, "'")
    .replace(/&#39;/g, "'");
}

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonLd(data: Record<string, unknown>): string {
  // Prevent closing </script> breakout while keeping valid JSON
  return JSON.stringify(data).replace(/</g, '\\u003c');
}

function extractMetaContent(html: string, attrName: string, attrValue: string): string {
  const escapedVal = attrValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(
    `<meta[^>]*\\b${attrName}=["']${escapedVal}["'][^>]*\\bcontent=["']([^"']*)["'][^>]*>`,
    'i'
  );
  const match = html.match(re);
  if (match?.[1]) return decodeHtmlEntities(match[1].trim());
  const reRev = new RegExp(
    `<meta[^>]*\\bcontent=["']([^"']*)["'][^>]*\\b${attrName}=["']${escapedVal}["'][^>]*>`,
    'i'
  );
  const matchRev = html.match(reRev);
  return matchRev?.[1] ? decodeHtmlEntities(matchRev[1].trim()) : '';
}

function extractFirstGroup(html: string, re: RegExp): string {
  const m = html.match(re);
  return m?.[1] ? decodeHtmlEntities(m[1].replace(/<[^>]+>/g, '').trim()) : '';
}

function toIsoDate(headerVal: string | null): string {
  if (headerVal) {
    const parsed = new Date(headerVal);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
  }
  return new Date('2026-12-23T00:00:00Z').toISOString();
}

/**
 * Upgrades pre-built /qa/<lang>/<slug>.html pages at serve time with:
 * 1. Standardized BreadcrumbList JSON-LD (no duplicates) + visible breadcrumb nav
 * 2. Valid Article JSON-LD (headline <= 110 chars, real metadata, JSON-escaped)
 * 3. Clean "Related Questions" heading above the existing related links grid
 */
function getQaLang(objectPath: string): string | null {
  const m = objectPath.match(/^([a-z]{2})(\/|$)/i);
  return m?.[1] ? m[1].toLowerCase() : null;
}

/**
 * Strips `<link rel="alternate" hreflang="..." ...>` tags pointing to non-English
 * `/qa/<lang>/` pages so Google does not flag hreflang conflicts with `noindex` pages.
 */
function stripNonEnglishHreflangs(html: string): string {
  return html.replace(
    /^[ \t]*<link[^>]*rel=["']alternate["'][^>]*hreflang=["'](?!en["']|x-default["'])[^"']+["'][^>]*>\r?\n?/gim,
    ''
  );
}

/**
 * Ensures non-English /qa/<lang>/* HTML pages carry `<meta name="robots" content="noindex, follow" />`
 * and strips hreflang alternates pointing to non-English URLs.
 */
function applyQaRobotsMeta(html: string, objectPath: string): string {
  let out = stripNonEnglishHreflangs(html);
  const lang = getQaLang(objectPath);
  if (lang && lang !== 'en') {
    const noIndexMeta = '<meta name="robots" content="noindex, follow">';
    if (/<meta[^>]*name=["']robots["'][^>]*>/i.test(out)) {
      out = out.replace(/<meta[^>]*name=["']robots["'][^>]*>/i, noIndexMeta);
    } else if (out.includes('</head>')) {
      out = out.replace('</head>', `  ${noIndexMeta}\n</head>`);
    }
  }
  return out;
}

/**
 * Filters XML sitemaps under /qa/ to keep only English (/qa/en/) URLs.
 */
function filterQaSitemapToEnglish(xml: string): string {
  // Filter <sitemap> entries inside a sitemap index
  let out = xml.replace(/<sitemap>\s*<loc>([^<]+)<\/loc>[\s\S]*?<\/sitemap>\s*/gi, (block, loc: string) =>
    /\/qa\/en(\/|$)/i.test(loc) ? block : ''
  );
  // Filter <url> entries inside a urlset
  out = out.replace(/<url>\s*<loc>([^<]+)<\/loc>[\s\S]*?<\/url>\s*/gi, (block, loc: string) =>
    /\/qa\/en(\/|$)/i.test(loc) ? block : ''
  );
  return out;
}

export function enhanceQaPageHtml(
  html: string,
  objectPath: string,
  lastModifiedHeader: string | null = null
): string {
  const robotsUpdated = applyQaRobotsMeta(html, objectPath);
  const match = objectPath.match(QA_ARTICLE_PATH_RE);
  if (!match) return robotsUpdated;

  const lang = match[1].toLowerCase();
  const labels = QA_LOCALE_LABELS[lang] || QA_LOCALE_LABELS.en;
  const fallbackCanonical = `${SITE_ORIGIN}/qa/${objectPath}`;
  const indexUrl = `${SITE_ORIGIN}/qa/${lang}/index.html`;

  const canonicalUrl =
    extractFirstGroup(html, /<link[^>]*rel=["']canonical["'][^>]*href=["']([^"']+)["'][^>]*>/i) ||
    fallbackCanonical;
  const rawTitle =
    extractFirstGroup(html, /<h1[^>]*>([\s\S]*?)<\/h1>/i) ||
    extractFirstGroup(html, /<title[^>]*>([\s\S]*?)<\/title>/i).replace(/\s*\|\s*Cluetri\s*$/i, '') ||
    labels.qa;
  const headline = rawTitle.length > 110 ? `${rawTitle.slice(0, 107).trimEnd()}...` : rawTitle;
  const description =
    extractMetaContent(html, 'name', 'description') ||
    extractMetaContent(html, 'property', 'og:description') ||
    rawTitle;
  const ogImage = extractMetaContent(html, 'property', 'og:image') || DEFAULT_OG_IMAGE_URL;
  const dateModified = toIsoDate(lastModifiedHeader);

  const breadcrumbSchema: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: labels.home, item: `${SITE_ORIGIN}/` },
      { '@type': 'ListItem', position: 2, name: labels.qa, item: indexUrl },
      { '@type': 'ListItem', position: 3, name: rawTitle, item: canonicalUrl },
    ],
  };

  const articleSchema: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline,
    description,
    mainEntityOfPage: { '@type': 'WebPage', '@id': canonicalUrl },
    author: { '@type': 'Organization', name: 'Cluetri', url: SITE_ORIGIN },
    publisher: {
      '@type': 'Organization',
      name: 'Cluetri',
      logo: { '@type': 'ImageObject', url: DEFAULT_LOGO_URL },
    },
    datePublished: DEFAULT_DATE_PUBLISHED,
    dateModified,
    image: ogImage,
  };

  let out = robotsUpdated;

  // 1. Replace only any existing BreadcrumbList JSON-LD block (preserving FAQPage and others)
  let hasArticleSchema = false;
  out = out.replace(
    /<script\s+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>\s*/gi,
    (fullMatch, innerJson: string) => {
      try {
        const parsed = JSON.parse(innerJson) as { '@type'?: string };
        if (parsed?.['@type'] === 'BreadcrumbList') {
          return '';
        }
        if (parsed?.['@type'] === 'Article') {
          hasArticleSchema = true;
        }
      } catch {
        // Keep unparseable blocks untouched
      }
      return fullMatch;
    }
  );

  const jsonLdBlocks = [
    `  <script type="application/ld+json">${safeJsonLd(breadcrumbSchema)}</script>`,
    !hasArticleSchema
      ? `  <script type="application/ld+json">${safeJsonLd(articleSchema)}</script>`
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  if (out.includes('</head>')) {
    out = out.replace('</head>', `${jsonLdBlocks}\n</head>`);
  }

  // 2. Inject visible breadcrumb nav matching the JSON-LD hierarchy (if not already present)
  if (!/aria-label=["']Breadcrumb["']/i.test(out)) {
    const breadcrumbNav =
      `<nav aria-label="Breadcrumb" style="font-size:13px;color:var(--muted);margin:-8px 0 16px;display:flex;flex-wrap:wrap;align-items:center;gap:6px">` +
      `<a href="${SITE_ORIGIN}/" style="color:var(--muted)">${escapeHtml(labels.home)}</a>` +
      `<span aria-hidden="true">&rsaquo;</span>` +
      `<a href="${indexUrl}" style="color:var(--muted)">${escapeHtml(labels.qa)}</a>` +
      `<span aria-hidden="true">&rsaquo;</span>` +
      `<span style="color:var(--text)" aria-current="page">${escapeHtml(rawTitle)}</span>` +
      `</nav>\n    `;
    out = out.replace('<div class="card">', `${breadcrumbNav}<div class="card">`);
  }

  // 3. Add a clear "Related Questions" heading above the existing related links grid
  if (
    out.includes('<div class="grid">') &&
    !out.includes(labels.related) &&
    !/Related Questions/i.test(out)
  ) {
    out = out.replace(
      '<div class="grid">',
      `<h2 style="font-size:18px;margin:0 0 12px;color:var(--text);text-transform:none;letter-spacing:0">${escapeHtml(labels.related)}</h2>\n      <div class="grid">`
    );
  }

  return out;
}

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

    const qaLang = getQaLang(objectPath);
    const isNonEnglishQa = Boolean(qaLang && qaLang !== 'en');

    res.setHeader('Content-Type', getContentType(objectPath));
    res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400');
    res.setHeader('X-Robots-Tag', isNonEnglishQa ? 'noindex, follow' : 'index, follow');

    if (req.method === 'HEAD') {
      res.status(200).end();
      return;
    }

    const rawBody = await upstream.text();
    let body = rawBody;
    if (objectPath.endsWith('.html')) {
      body = enhanceQaPageHtml(rawBody, objectPath, upstream.headers.get('last-modified'));
    } else if (objectPath.endsWith('.xml')) {
      body = filterQaSitemapToEnglish(rawBody);
    }
    res.status(200).send(body);
  } catch (err) {
    console.error('[serveQaHandler] Upstream fetch error:', err);
    res.status(502).send('Failed to load Q&A page');
  }
}
