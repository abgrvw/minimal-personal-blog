/* Self-hosted article view counter (Cloudflare Pages Functions + D1).
   Binding: DB -> D1 database "blog-views".
   GET  /api/views?slug=issue-7  -> { slug, views }
   GET  /api/views               -> { views: { "issue-7": 12, ... } }
   POST /api/views { slug }      -> { slug, views } (counts at most once
   per visitor per article per day, Asia/Shanghai). Raw IPs are never
   stored; only a SHA-256 hash of IP + User-Agent + slug + day is kept. */

const SLUG_RE = /^[a-z0-9-]{1,64}$/;
const BOT_RE = /(bot|crawler|spider|slurp|headless|lighthouse|pingdom|uptimerobot|curl|wget|python-requests|go-http-client|okhttp|scrapy|semrush|ahrefs|mj12|dotbot|petalbot|bytespider|facebookexternalhit|bingpreview|preview|monitor|fetcher)/i;

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

async function ensureTables(db) {
  await db.batch([
    db.prepare(
      'CREATE TABLE IF NOT EXISTS view_counts (' +
        'slug TEXT PRIMARY KEY, views INTEGER NOT NULL DEFAULT 0)'
    ),
    db.prepare(
      'CREATE TABLE IF NOT EXISTS view_dedup (' +
        'hash TEXT PRIMARY KEY, slug TEXT NOT NULL, day TEXT NOT NULL)'
    ),
  ]);
}

async function getViews(db, slug) {
  const row = await db
    .prepare('SELECT views FROM view_counts WHERE slug = ?')
    .bind(slug)
    .first();
  return row ? row.views : 0;
}

function todayShanghai() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(text)
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function onRequest(context) {
  const { request, env } = context;
  if (!env.DB) return json({ error: 'DB binding missing' }, 500);
  const db = env.DB;

  try {
    await ensureTables(db);

    if (request.method === 'GET') {
      const slug = new URL(request.url).searchParams.get('slug');
      if (slug === null) {
        const { results } = await db
          .prepare('SELECT slug, views FROM view_counts')
          .all();
        const views = {};
        for (const row of results || []) views[row.slug] = row.views;
        return json({ views });
      }
      if (!SLUG_RE.test(slug)) return json({ error: 'invalid slug' }, 400);
      return json({ slug, views: await getViews(db, slug) });
    }

    if (request.method === 'POST') {
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ error: 'invalid JSON' }, 400);
      }
      const slug = body && body.slug;
      if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
        return json({ error: 'invalid slug' }, 400);
      }

      const ua = request.headers.get('User-Agent') || '';
      if (!ua || BOT_RE.test(ua)) {
        return json({ slug, views: await getViews(db, slug) });
      }

      const ip = request.headers.get('CF-Connecting-IP') || '';
      const day = todayShanghai();
      const hash = await sha256Hex([ip, ua, slug, day].join('|'));

      const inserted = await db
        .prepare(
          'INSERT OR IGNORE INTO view_dedup (hash, slug, day) VALUES (?, ?, ?)'
        )
        .bind(hash, slug, day)
        .run();

      if (inserted.meta && inserted.meta.changes > 0) {
        await db
          .prepare(
            'INSERT INTO view_counts (slug, views) VALUES (?, 1) ' +
              'ON CONFLICT(slug) DO UPDATE SET views = views + 1'
          )
          .bind(slug)
          .run();
        await db
          .prepare('DELETE FROM view_dedup WHERE day < ?')
          .bind(day)
          .run();
      }

      return json({ slug, views: await getViews(db, slug) });
    }

    return json({ error: 'method not allowed' }, 405);
  } catch (e) {
    return json({ error: 'internal error' }, 500);
  }
}
