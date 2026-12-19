import { XMLParser } from 'fast-xml-parser';

const OPML_URL = 'https://save.vs.totalpartykill.ca/grab-bag/blogroll.opml';
const POSTS_KEY = 'blogroll:posts';
const LAST_RUN_KEY = 'blogroll:last_run';
const FETCH_TIMEOUT_MS = 5000;
const EXCERPT_LENGTH = 280;
const MAX_FEED_BYTES = 1_000_000; // 1 MB
const MAX_TITLE_LENGTH = 300;
const MAX_URL_LENGTH = 2048;

// ── helpers ───────────────────────────────────────────────────────────────────

function fromCodePoint(n) {
  return n > 0 && n <= 0x10FFFF ? String.fromCodePoint(n) : '';
}

// Single pass, so "&amp;lt;" decodes to "&lt;" rather than "<".
function decodeEntities(text) {
  const named = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return text.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|(nbsp|amp|lt|gt|quot|apos));/g, (_, dec, hex, name) => {
    if (dec) return fromCodePoint(parseInt(dec, 10));
    if (hex) return fromCodePoint(parseInt(hex, 16));
    return named[name];
  });
}

function stripHtml(html) {
  return decodeEntities((html || '').replace(/<[^>]*>/g, ''));
}

function excerpt(text, maxLen) {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= maxLen) return t;
  const cut = t.lastIndexOf(' ', maxLen);
  return t.slice(0, cut > 0 ? cut : maxLen) + '…';
}

function truncate(str, maxLen) {
  return str.length <= maxLen ? str : str.slice(0, maxLen) + '…';
}

// Returns a normalised absolute http(s) URL, or '' for anything else
// (javascript:, data:, garbage, over-long values).
function safeUrl(url, base) {
  if (!url) return '';
  try {
    const u = new URL(String(url).trim(), base || undefined);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.href.length <= MAX_URL_LENGTH ? u.href : '';
  } catch {
    return '';
  }
}

// Fetches a URL and reads at most maxBytes of the body, aborting the request
// as soon as the limit is exceeded rather than buffering the whole response.
async function fetchText(url, maxBytes) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const declared = Number(res.headers.get('Content-Length'));
    if (declared > maxBytes) throw new Error(`Response too large (${declared} bytes)`);
    if (!res.body) return '';

    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        controller.abort();
        throw new Error(`Response too large (>${maxBytes} bytes)`);
      }
      chunks.push(value);
    }

    const buf = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      buf.set(c, offset);
      offset += c.byteLength;
    }
    return new TextDecoder().decode(buf);
  } finally {
    clearTimeout(timer);
  }
}

// Returns the text content of a fast-xml-parser node, handling strings,
// numbers, CDATA sections, and plain text nodes. The parser leaves entities
// alone (see processEntities below), so XML entities are decoded here; CDATA
// is already literal text and is returned as-is.
function text(node) {
  if (!node && node !== 0) return '';
  if (typeof node === 'string') return decodeEntities(node);
  if (typeof node === 'number') return String(node);
  if (node.__cdata) return String(node.__cdata);
  return decodeEntities(String(node['#text'] ?? ''));
}

function toArray(val) {
  if (!val) return [];
  return Array.isArray(val) ? val : [val];
}

// ── XML parser ────────────────────────────────────────────────────────────────

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  textNodeName: '#text',
  cdataPropName: '__cdata',
  // Feeds are untrusted: don't expand DOCTYPE-declared entities (billion
  // laughs / entity expansion DoS). Standard entities are decoded by text().
  processEntities: false,
  htmlEntities: false,
  parseTagValue: false,
  parseAttributeValue: false,
});

// ── OPML parsing ──────────────────────────────────────────────────────────────

function parseOpml(xml) {
  const doc = parser.parse(xml);
  const feeds = [];

  function walk(outlines) {
    for (const o of toArray(outlines)) {
      const xmlUrl = safeUrl(o.xmlUrl && decodeEntities(String(o.xmlUrl)));
      if (xmlUrl) {
        feeds.push({
          title:   truncate(decodeEntities(String(o.title || o.text || xmlUrl)), MAX_TITLE_LENGTH),
          xmlUrl,
          htmlUrl: safeUrl(decodeEntities(String(o.htmlUrl || o.url || '')), xmlUrl),
        });
      }
      if (o.outline) walk(o.outline);
    }
  }

  walk(doc?.opml?.body?.outline);
  if (!feeds.length) throw new Error('No feeds found in OPML');
  return feeds;
}

// ── Feed parsing ──────────────────────────────────────────────────────────────

// Future-dated posts are clamped to now so a feed can't pin itself to the top.
function parseDate(str) {
  if (!str) return null;
  const d = new Date(str);
  if (isNaN(d.getTime())) return null;
  return d.getTime() > Date.now() ? new Date() : d;
}

function buildPost(feedMeta, { title, url, date, content }) {
  return {
    blog_title: feedMeta.title,
    blog_url:   feedMeta.htmlUrl,
    post_title: truncate(stripHtml(title).replace(/\s+/g, ' ').trim(), MAX_TITLE_LENGTH),
    post_url:   safeUrl(url, feedMeta.htmlUrl || feedMeta.xmlUrl),
    post_date:  date ? date.toISOString() : null,
    excerpt:    excerpt(stripHtml(content), EXCERPT_LENGTH),
  };
}

function parseFeed(xml, feedMeta) {
  const doc = parser.parse(xml);

  if (doc.feed) {
    // Atom
    const entry = toArray(doc.feed.entry)[0];
    if (!entry) return null;

    const links = toArray(entry.link);
    const linkEl = links.find(l => l.rel === 'alternate') || links[0] || {};

    return buildPost(feedMeta, {
      title:   text(entry.title),
      url:     (linkEl.href && decodeEntities(String(linkEl.href))) || text(linkEl),
      date:    parseDate(text(entry.updated) || text(entry.published)),
      content: text(entry.content) || text(entry.summary),
    });
  }

  if (doc.rss) {
    // RSS
    const item = toArray(doc.rss?.channel?.item)[0];
    if (!item) return null;

    return buildPost(feedMeta, {
      title:   text(item.title),
      url:     text(item.link) || text(item.guid),
      date:    parseDate(text(item.pubDate)),
      content: text(item.description),
    });
  }

  return null;
}

async function fetchAndParseFeed(feedMeta) {
  try {
    const xml = await fetchText(feedMeta.xmlUrl, MAX_FEED_BYTES);
    const post = parseFeed(xml, feedMeta);
    if (!post) throw new Error('No parseable entries');
    return post;
  } catch (err) {
    console.warn(`Feed failed [${feedMeta.title}]: ${err.message}`);
    return null;
  }
}

// ── Scheduled handler ─────────────────────────────────────────────────────────

async function handleScheduled(env) {
  let feeds;
  try {
    const xml = await fetchText(OPML_URL, MAX_FEED_BYTES);
    feeds = parseOpml(xml);
  } catch (err) {
    console.error(`Failed to fetch/parse OPML: ${err.message}`);
    return;
  }

  console.log(`Fetching ${feeds.length} feeds…`);

  const results = await Promise.allSettled(feeds.map(fetchAndParseFeed));

  const posts = results
    .map(r => (r.status === 'fulfilled' ? r.value : null))
    .filter(Boolean)
    .sort((a, b) => {
      const da = a.post_date ? new Date(a.post_date) : new Date(0);
      const db = b.post_date ? new Date(b.post_date) : new Date(0);
      return db - da;
    });

  console.log(`Got ${posts.length} posts from ${feeds.length} feeds`);

  await env.BLOGROLL_KV.put(POSTS_KEY, JSON.stringify(posts), { expirationTtl: 43200 });
  await env.BLOGROLL_KV.put(LAST_RUN_KEY, new Date().toISOString());
}

// ── HTTP handler ──────────────────────────────────────────────────────────────

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Cache-Control': 'public, max-age=3600',
  'Content-Type': 'application/json',
};

async function handleRequest(request, env, ctx) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (request.method !== 'GET') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  const { success } = await env.RATE_LIMITER.limit({ key: ip });
  if (!success) {
    return new Response('Too Many Requests', { status: 429 });
  }

  const [postsJson, lastUpdated] = await Promise.all([
    env.BLOGROLL_KV.get(POSTS_KEY),
    env.BLOGROLL_KV.get(LAST_RUN_KEY),
  ]);

  if (!postsJson) {
    return new Response(
      JSON.stringify({ posts: [], warming: true }),
      { status: 200, headers: CORS_HEADERS }
    );
  }

  return new Response(
    JSON.stringify({ posts: JSON.parse(postsJson), last_updated: lastUpdated || null }),
    { status: 200, headers: CORS_HEADERS }
  );
}

// ── Entry point ───────────────────────────────────────────────────────────────

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(handleScheduled(env));
  },

  async fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  },
};
