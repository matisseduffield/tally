// Tally's server: a Cloudflare Worker with a D1 database (binding DB).
//
//   GET  /api/g/:id       the whole group: { group, members, entries }, plus
//                         deleting: the purge time, if a countdown is running
//   GET  /api/g/:id?since=N   the group and members, and only the entries
//                         changed after version N ({ ..., delta: true })
//   GET  /api/g/:id?since=N&have=a.b   the same, without the pictures the
//                         phone says it holds (see photoTag): those people
//                         come back with photoHeld: true and no photo
//   POST /api/g/:id/ops   apply changes { ops: [...], since?, have? }, answer
//                         with the group (only what changed after `since`, if
//                         given, and without the pictures in `have`), plus
//                         refused: the entries it left as they were
//   DELETE /api/g/:id     start the 14-day countdown to deleting the group
//   POST /api/g/:id/keep  undo that, any time before it runs out
//   POST /api/g/:id/code  the group's join code: { code, until }
//   GET  /api/code/:code  the group a join code leads to: { id }
//   GET  /, /g/:id, /j/:code, ...   the web app, served from the public tally-releases
//                         repo, where every release publishes it
//   GET  /app             Tally's page at teloone.au (the phone apps will come only from the stores)
//   POST /api/oops        an error report from the app (see "Error reports" at the end)
//   scheduled             the daily Cron Trigger: purge what has run out
//
// There are no accounts: a group's 22-character random id is its link, and
// anyone holding it can read, change and delete the group. Responses carry the
// group's version as an ETag, so polling an unchanged group costs a 304.
//
// Since a link is all it takes, deleting isn't instant. DELETE only adds a row
// to pending_deletes, and anyone with the link can undo it for 14 days. The
// group works normally meanwhile. Starting or undoing a countdown adds 1 to the
// group's version and changes nothing else in it, so phones get a new ETag
// rather than a 304, and see `deleting` appear or go. Apps that don't know the
// field ignore it.
//
// A join code is four capital letters that lead to a group for a week, so a
// group can be read out or typed. One group has one live code; asking again
// returns it and gives it another week. Codes are short, so wrong guesses are
// counted per network address (kept only as a scrambled stub) and cut off.
//
// Once the time is up the group reads as gone at once, and the daily cron
// removes its people and entries and blanks its row, leaving only the random
// id. That id has to stay: a phone can hold queued changes for days, and a
// queue with a 'group' op first looks just like a new group, so with no trace
// of the id it would bring the group back. Reads of a deleted id answer 404 and
// writes 422 with { deleted: true }. Those two codes are chosen for the apps
// already out there: 404 tells them the group is gone, and 422 makes them (1.2
// on) drop their queue, where 404 would have them send it again on every poll.
// Anything else would read as being offline.
// Deployed by hand from this file (see README); schema in schema.sql.

const WEB = 'https://raw.githubusercontent.com/matisseduffield/tally-releases/main/web/';
// No app file is published: old links to /app go to Tally's page, which shows the stores.
const APP_PAGE = 'https://teloone.au/apps/tally/';
const ID = /^[A-Za-z0-9_-]{22}$/;
const CODE = /^[A-Z]{3,5}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_OPS = 200;
const MAX_BODY = 256 * 1024;
const MAX_MEMBERS = 100;
const MAX_ENTRIES = 20000;
// A person's picture: a small square JPEG the app has already cut down, as base64.
const MAX_PHOTO = 12000;
// A live group always has a currency, so a blank one marks a deleted group.
const LIVE = "currency <> ''";
const GRACE_MS = 14 * 24 * 60 * 60 * 1000;
// Each cron round is one transaction over at most this many groups.
const PURGE_BATCH = 25;
const PURGE_ROUNDS = 4;
// Join codes: no vowels, so they never spell anything.
const LETTERS = 'BCDFGHJKLMNPQRSTVWXZ';
const JOIN = /^[BCDFGHJKLMNPQRSTVWXZ]{4}$/;
const JOIN_MS = 7 * 24 * 60 * 60 * 1000;
const GUESSES = 10;
const HOUR = 60 * 60 * 1000;

// The Android app's signing certificate, so links to groups open in the app.
const ASSET_LINKS = [{
  relation: ['delegate_permission/common.handle_all_urls'],
  target: {
    namespace: 'android_app',
    package_name: 'com.matisseduffield.tally',
    sha256_cert_fingerprints: ['C3:EB:DE:0A:A2:98:2F:BA:80:45:79:7F:E3:05:60:B2:83:B1:A3:D1:9C:E6:F0:F9:2D:5C:AA:BD:A2:46:30:02'],
  },
}];

// The iPhone app, so links to groups open in it. Apple reads this once per install.
const APPLE_LINKS = {
  applinks: { details: [{ appIDs: ['4CN49LRZ9H.com.matisseduffield.tally'], components: [{ '/': '/g/*' }, { '/': '/j/*' }] }] },
};

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, If-None-Match',
  'Access-Control-Expose-Headers': 'ETag',
  'Access-Control-Max-Age': '86400',
};
// Group links are secrets: never leak them in a Referer, never index them.
const PRIVATE = { 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex', 'X-Content-Type-Options': 'nosniff' };

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS, ...PRIVATE, ...headers } });
const fail = (status, error) => json({ error }, status);
const deleted = status => json({ error: 'This group was deleted', deleted: true }, status);
// Has this countdown run out? (purge_at is null when there isn't one.)
const expired = (purgeAt, now) => purgeAt !== null && purgeAt !== undefined && purgeAt <= now;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    try {
      if (url.pathname === '/api/oops' && request.method === 'POST') return await oopsReport(request, env);
      const api = url.pathname.match(/^\/api\/g\/([^/]+)(\/ops|\/keep|\/code)?$/);
      if (api) {
        const id = api[1];
        if (!ID.test(id)) return fail(404, 'No such group');
        if (request.method === 'GET' && !api[2]) return await getGroup(env, id, request);
        if (request.method === 'POST' && api[2] === '/ops') return await applyOps(env, id, request);
        if (request.method === 'POST' && api[2] === '/keep') return await keepGroup(env, id);
        if (request.method === 'POST' && api[2] === '/code') return await groupCode(env, id);
        if (request.method === 'DELETE' && !api[2]) return await deleteGroup(env, id);
        return fail(405, 'Method not allowed');
      }
      const code = url.pathname.match(/^\/api\/code\/([^/]+)$/);
      if (code) return request.method === 'GET' ? await findCode(env, code[1], request) : fail(405, 'Method not allowed');
      if (url.pathname === '/app') return new Response(null, { status: 302, headers: { Location: APP_PAGE, 'Cache-Control': 'no-store', ...PRIVATE } });
      if (url.pathname === '/.well-known/apple-app-site-association') return json(APPLE_LINKS, 200, { 'Cache-Control': 'public, max-age=3600' });
      if (url.pathname === '/.well-known/assetlinks.json') return json(ASSET_LINKS, 200, { 'Cache-Control': 'public, max-age=3600' });
      if (request.method === 'GET') return await serveWeb(url.pathname, url.search);
      return fail(404, 'Not found');
    } catch (e) {
      oopsServer(env, ctx, e, url.pathname);
      return fail(500, 'Something went wrong');
    }
  },
  async scheduled(event, env) {
    const now = Date.now();
    await oopsTidy(env);
    try {
      await purgeExpired(env, now);
      await env.DB.batch([
        env.DB.prepare('DELETE FROM codes WHERE expires <= ?').bind(now),
        env.DB.prepare('DELETE FROM guesses WHERE since <= ?').bind(now - HOUR),
      ]);
    } catch (e) { await oopsServer(env, null, e, 'nightly'); throw e; }
  },
};

// The statements that read a group: everything, or the entries written after
// version `since`. Run in the same batch as any writes, so they see them.
function readStatements(env, id, since) {
  return [
    env.DB.prepare(`SELECT id, name, currency, version, split, purge_at FROM groups LEFT JOIN pending_deletes ON group_id = id WHERE id = ? AND ${LIVE}`).bind(id),
    env.DB.prepare('SELECT id, name, removed, photo FROM members WHERE group_id = ? ORDER BY rowid').bind(id),
    since === null
      ? env.DB.prepare('SELECT id, data, deleted, created_at, updated_at FROM entries WHERE group_id = ?').bind(id)
      : env.DB.prepare('SELECT id, data, deleted, created_at, updated_at FROM entries WHERE group_id = ? AND v > ?').bind(id, since),
  ];
}
// `have`: the tags of the pictures the phone already holds, or null. A person
// whose picture is one of them is sent with photoHeld: true and no photo; with
// no tags, or any that don't match, every answer is as it always was.
function groupFrom([g, members, entries], since, now, have = null) {
  const row = g.results[0];
  if (!row || expired(row.purge_at, now)) return null;
  const { split, purge_at: deleting, ...group } = row;
  if (split) group.split = JSON.parse(split);
  const state = {
    group,
    members: members.results.map(m => (have && m.photo && !m.removed && have.has(photoTag(m.id, m.photo))
      ? { id: m.id, name: m.name, removed: false, photoHeld: true }
      : { id: m.id, name: m.name, removed: !!m.removed, photo: m.photo || null })),
    entries: entries.results.map(e => ({ ...JSON.parse(e.data), id: e.id, deleted: !!e.deleted, createdAt: e.created_at, updatedAt: e.updated_at })),
  };
  if (since !== null) state.delta = true;
  if (deleting !== null) state.deleting = deleting;
  return state;
}
// A version the client already has, or null for everything. A version
// newer than the server's (a reset, say) gets everything too.
function sinceOf(v) {
  const n = typeof v === 'string' && /^\d{1,12}$/.test(v) ? Number(v) : typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;
  return n;
}
// The pictures a phone says it holds: up to a hundred short tags with dots
// between. Anything else counts as none, and every picture is sent.
const HAVE = /^[0-9a-z]{1,11}(\.[0-9a-z]{1,11}){0,99}$/;
const haveOf = v => (typeof v === 'string' && HAVE.test(v) ? new Set(v.split('.')) : null);
// A picture's tag: a 53-bit hash of whose it is and the picture itself. The
// app works out the same one (photoTag in web/lib.js); the two must match.
function photoTag(id, photo) {
  const s = id + ':' + photo;
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}
const sameTag = (a, b) => !!a && a.replace(/^W\//, '') === b;
// A read found no live group: was there one?
async function missing(env, id) {
  const row = await env.DB.prepare('SELECT 1 FROM groups WHERE id = ?').bind(id).first();
  return row ? deleted(404) : fail(404, 'No such group');
}

async function getGroup(env, id, request) {
  const asked = new URL(request.url).searchParams;
  let since = sinceOf(asked.get('since'));
  const have = haveOf(asked.get('have'));
  const tag = request.headers.get('If-None-Match');
  const now = Date.now();
  if (since === null && tag) {
    // Old clients poll for the whole group: check the version first.
    const head = await env.DB.prepare(`SELECT version, purge_at FROM groups LEFT JOIN pending_deletes ON group_id = id WHERE id = ? AND ${LIVE}`).bind(id).first();
    if (!head || expired(head.purge_at, now)) return missing(env, id);
    if (sameTag(tag, `"${head.version}"`)) return notModified(`"${head.version}"`);
  }
  let state = groupFrom(await env.DB.batch(readStatements(env, id, since)), since, now, have);
  if (!state) return missing(env, id);
  if (since !== null && since > state.group.version) {
    since = null;
    state = groupFrom(await env.DB.batch(readStatements(env, id, null)), null, now, have);
    if (!state) return missing(env, id);
  }
  const etag = `"${state.group.version}"`;
  if (sameTag(tag, etag)) return notModified(etag);
  return json(state, 200, { ETag: etag });
}
const notModified = etag => new Response(null, { status: 304, headers: { ETag: etag, ...CORS, ...PRIVATE } });

async function applyOps(env, id, request) {
  // Turned away before it's read, when it says how big it is.
  if (Number(request.headers.get('Content-Length')) > MAX_BODY) return fail(413, 'Too much at once');
  const text = await request.text();
  if (text.length > MAX_BODY) return fail(413, 'Too much at once');
  let body;
  try { body = JSON.parse(text); } catch { return fail(400, 'Bad request'); }
  const ops = Array.isArray(body && body.ops) ? body.ops : null;
  if (!ops || !ops.length || ops.length > MAX_OPS) return fail(400, 'Bad request');
  const since = sinceOf(body.since);

  const now = Date.now();
  const [head, known] = await env.DB.batch([
    env.DB.prepare('SELECT version, currency, purge_at, (SELECT COUNT(*) FROM entries WHERE group_id = ?1) AS n FROM groups LEFT JOIN pending_deletes ON group_id = id WHERE id = ?1').bind(id),
    env.DB.prepare('SELECT id FROM members WHERE group_id = ?').bind(id),
  ]);
  const exists = head.results[0];
  if (exists && (!exists.currency || expired(exists.purge_at, now))) return deleted(422);
  // A new group must start with its name and currency.
  if (!exists && !(ops[0] && ops[0].type === 'group')) return fail(404, 'No such group');
  // Entries may only name people in the group, including any added now.
  const people = new Set(known.results.map(m => m.id));
  for (const op of ops) if (op && op.type === 'member' && ID.test(op.id || '')) people.add(op.id);
  if (people.size > MAX_MEMBERS) return fail(422, 'Too many people');
  if (exists && exists.n + ops.length > MAX_ENTRIES && ops.some(op => op && op.type === 'entry')) return fail(422, 'This group is full');
  const stmts = [];
  // Entries whose ops say which version of the group they were made on.
  const based = new Set();
  for (const op of ops) {
    if (!op || typeof op !== 'object') return fail(400, 'Bad request');
    if (op.type === 'group') {
      const name = cleanText(op.name, 60);
      if (!name || !CODE.test(op.currency || '')) return fail(400, 'Bad group');
      // The group's default split for new expenses: kept unless the op names it (null clears it).
      const hasSplit = 'split' in op;
      const split = hasSplit && op.split !== null ? cleanSplit(op.split, ['equal', 'percent', 'shares']) : null;
      if (hasSplit && op.split !== null && !split) return fail(400, 'Bad group');
      stmts.push(env.DB.prepare(
        `INSERT INTO groups (id, name, currency, version, created_at, updated_at, split) VALUES (?1, ?2, ?3, 1, ?4, ?4, ?6)
         ON CONFLICT(id) DO UPDATE SET name = ?2, updated_at = ?4,
           currency = CASE WHEN EXISTS (SELECT 1 FROM entries WHERE group_id = ?1) THEN groups.currency ELSE ?3 END,
           split = CASE WHEN ?5 = 1 THEN ?6 ELSE groups.split END
         WHERE groups.${LIVE}`,
      ).bind(id, name, op.currency, now, hasSplit ? 1 : 0, split ? JSON.stringify(split) : null));
    } else if (op.type === 'member') {
      const name = cleanText(op.name, 40);
      if (!ID.test(op.id || '') || !name) return fail(400, 'Bad member');
      // Their picture: kept unless the op names it (null clears it). Apps from
      // before pictures never name it, so a rename from one leaves it alone.
      const hasPhoto = 'photo' in op;
      if (hasPhoto && op.photo !== null && !isPhoto(op.photo)) return fail(400, 'Bad photo');
      stmts.push(env.DB.prepare(
        `INSERT INTO members (id, group_id, name, removed, updated_at, photo) VALUES (?1, ?2, ?3, ?4, ?5, ?8)
         ON CONFLICT(id) DO UPDATE SET name = ?3, removed = COALESCE(?6, members.removed), updated_at = ?5,
           photo = CASE WHEN ?7 = 1 THEN (CASE WHEN COALESCE(?6, members.removed) = 1 THEN NULL ELSE ?8 END) ELSE members.photo END
         WHERE members.group_id = ?2`,
      // Removing a person takes their picture with them, whichever app asks.
      ).bind(op.id, id, name, op.removed ? 1 : 0, now, flag(op.removed), hasPhoto || op.removed ? 1 : 0, hasPhoto && !op.removed ? op.photo : null));
    } else if (op.type === 'entry') {
      if (!ID.test(op.id || '')) return fail(400, 'Bad entry');
      const data = cleanEntry(op.data, people);
      if (!data) return fail(400, 'Bad entry');
      // base: the group version the phone had when it made this change (older
      // apps don't say, and write as they always did). An entry someone
      // else has written since is left alone, so a change made on an old copy
      // can't undo theirs. Three writes still go through: the same data again
      // (a retry whose answer was lost), one after another write in this same
      // batch (a phone's own edits in a row), and one with no base.
      const base = sinceOf(op.base);
      if (base !== null) based.add(op.id);
      // v: the group version this write becomes part of (bumped at the end).
      stmts.push(env.DB.prepare(
        `INSERT INTO entries (id, group_id, data, deleted, created_at, updated_at, v)
           VALUES (?1, ?2, ?3, ?4, ?5, ?5, (SELECT version + 1 FROM groups WHERE id = ?2))
         ON CONFLICT(id) DO UPDATE SET data = ?3, deleted = COALESCE(?6, entries.deleted), updated_at = ?5,
           v = (SELECT version + 1 FROM groups WHERE id = ?2)
         WHERE entries.group_id = ?2
           AND (?7 IS NULL OR entries.v <= ?7 OR entries.data = ?3 OR entries.v = (SELECT version + 1 FROM groups WHERE id = ?2))`,
      ).bind(op.id, id, JSON.stringify(data), op.deleted ? 1 : 0, now, flag(op.deleted), base));
    } else {
      return fail(400, 'Bad request');
    }
  }
  stmts.push(env.DB.prepare(`UPDATE groups SET version = version + 1, updated_at = ? WHERE id = ? AND ${LIVE}`).bind(now, id));
  // If the group was deleted since the check above, these writes must leave
  // nothing behind. The batch is one transaction, so this is the last word.
  for (const table of ['members', 'entries']) {
    stmts.push(env.DB.prepare(`DELETE FROM ${table} WHERE group_id = ?1 AND EXISTS (SELECT 1 FROM groups WHERE id = ?1 AND currency = '')`).bind(id));
  }
  // Which entries this batch wrote, to tell the phone the ones it didn't.
  if (based.size) stmts.push(env.DB.prepare('SELECT id FROM entries WHERE group_id = ?1 AND v = (SELECT version FROM groups WHERE id = ?1)').bind(id));
  // Writes and the read-back in one batch: one transaction, one round trip.
  const fresh = since !== null && exists && since <= exists.version ? since : null;
  const results = await env.DB.batch([...stmts, ...readStatements(env, id, fresh)]);
  const state = groupFrom(results.slice(-3), fresh, now, haveOf(body.have));
  if (!state) return deleted(422);
  if (based.size) {
    const written = new Set(results[results.length - 4].results.map(e => e.id));
    const refused = [...based].filter(entry => !written.has(entry));
    if (refused.length) state.refused = refused;
  }
  return json(state, 200, { ETag: `"${state.group.version}"` });
}

// Where a group stands, for the answers below.
const standing = (env, id) => env.DB.prepare('SELECT currency, purge_at FROM groups LEFT JOIN pending_deletes ON group_id = id WHERE id = ?').bind(id);

// Anyone with the link can do this, as they can edit anything else, and anyone
// can undo it. Asking again keeps the first date, and changes nothing.
async function deleteGroup(env, id) {
  const now = Date.now();
  const [, , found] = await env.DB.batch([
    env.DB.prepare(`UPDATE groups SET version = version + 1 WHERE id = ?1 AND ${LIVE} AND NOT EXISTS (SELECT 1 FROM pending_deletes WHERE group_id = ?1)`).bind(id),
    env.DB.prepare(`INSERT INTO pending_deletes (group_id, purge_at) SELECT id, ?2 FROM groups WHERE id = ?1 AND ${LIVE} ON CONFLICT(group_id) DO NOTHING`).bind(id, now + GRACE_MS),
    standing(env, id),
  ]);
  const row = found.results[0];
  if (!row) return fail(404, 'No such group');
  if (!row.currency || expired(row.purge_at, now)) return json({ deleted: true });
  return json({ deleting: row.purge_at });
}

// Calls the countdown off. Too late once it has run out, even if the cron
// hasn't been round yet. Doing it twice is fine.
async function keepGroup(env, id) {
  const now = Date.now();
  const [, , found] = await env.DB.batch([
    env.DB.prepare('UPDATE groups SET version = version + 1 WHERE id = ?1 AND EXISTS (SELECT 1 FROM pending_deletes WHERE group_id = ?1 AND purge_at > ?2)').bind(id, now),
    env.DB.prepare('DELETE FROM pending_deletes WHERE group_id = ?1 AND purge_at > ?2').bind(id, now),
    standing(env, id),
  ]);
  const row = found.results[0];
  if (!row) return fail(404, 'No such group');
  if (!row.currency || row.purge_at !== null) return deleted(404);
  return json({ deleting: null });
}

// The cron. With nothing due it's one indexed read and no writes. Every
// statement in a round picks the same groups, and the last one is what clears
// them, so a round is all or nothing and an undo can't land halfway through.
// Anything past the rounds waits for tomorrow; it already reads as gone.
async function purgeExpired(env, now) {
  const due = `SELECT group_id FROM pending_deletes WHERE purge_at <= ?1 ORDER BY purge_at LIMIT ${PURGE_BATCH}`;
  for (let round = 0; round < PURGE_ROUNDS; round++) {
    const any = await env.DB.prepare('SELECT 1 FROM pending_deletes WHERE purge_at <= ? LIMIT 1').bind(now).first();
    if (!any) return;
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM entries WHERE group_id IN (${due})`).bind(now),
      env.DB.prepare(`DELETE FROM members WHERE group_id IN (${due})`).bind(now),
      env.DB.prepare(`DELETE FROM codes WHERE group_id IN (${due})`).bind(now),
      env.DB.prepare(`UPDATE groups SET name = '', currency = '', split = NULL, version = 0, created_at = ?1, updated_at = ?1 WHERE id IN (${due})`).bind(now),
      env.DB.prepare(`DELETE FROM pending_deletes WHERE group_id IN (${due})`).bind(now),
    ]);
  }
}

function randomCode() {
  let code = '';
  while (code.length < 4) {
    // Bytes past 239 are thrown back, so every letter is as likely as the next.
    for (const b of crypto.getRandomValues(new Uint8Array(8))) if (b < 240 && code.length < 4) code += LETTERS[b % 20];
  }
  return code;
}

// The group's code: the one it has, with another week on it, or a new one.
async function groupCode(env, id) {
  const db = env.DB, now = Date.now(), until = now + JOIN_MS;
  const g = await standing(env, id).first();
  if (!g) return fail(404, 'No such group');
  if (!g.currency || expired(g.purge_at, now)) return deleted(404);
  const have = await db.prepare('SELECT code FROM codes WHERE group_id = ? AND expires > ? ORDER BY expires DESC').bind(id, now).first();
  if (have) {
    await db.batch([db.prepare('UPDATE codes SET expires = ? WHERE code = ?').bind(until, have.code)]);
    return json({ code: have.code, until });
  }
  for (let k = 0; k < 8; k++) {
    const code = randomCode();
    // A code another group still holds is left alone; one that has run out is taken over.
    const [made] = await db.batch([db.prepare(
      'INSERT INTO codes (code, group_id, expires) VALUES (?, ?, ?) ' +
      'ON CONFLICT(code) DO UPDATE SET group_id = excluded.group_id, expires = excluded.expires WHERE codes.expires <= ?'
    ).bind(code, id, until, now)]);
    if (made.meta && made.meta.changes) return json({ code, until });
  }
  return fail(503, 'Try again');
}

// Who is asking, without keeping their address: a stub of its hash. An IPv6
// address counts by its network, since one phone can hold a great many.
async function asker(request) {
  let ip = request.headers.get('CF-Connecting-IP') || 'local';
  if (ip.includes(':')) ip = ip.split(':').slice(0, 4).join(':');
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('tally ' + ip));
  return [...new Uint8Array(hash)].slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function findCode(env, raw, request) {
  const db = env.DB, now = Date.now();
  const who = await asker(request);
  const tries = await db.prepare('SELECT n FROM guesses WHERE who = ? AND since > ?').bind(who, now - HOUR).first();
  if (tries && tries.n >= GUESSES) return fail(429, 'Too many tries');
  const code = String(raw).toUpperCase();
  // A code for a group that has since been deleted leads nowhere.
  const hit = JOIN.test(code) ? await db.prepare(
    'SELECT c.group_id FROM codes c JOIN groups ON id = c.group_id LEFT JOIN pending_deletes p ON p.group_id = c.group_id ' +
    `WHERE c.code = ?1 AND c.expires > ?2 AND ${LIVE} AND (p.purge_at IS NULL OR p.purge_at > ?2)`
  ).bind(code, now).first() : null;
  if (hit) return json({ id: hit.group_id });
  // A miss counts; the count starts again an hour after its first.
  await db.batch([db.prepare(
    'INSERT INTO guesses (who, n, since) VALUES (?, 1, ?) ON CONFLICT(who) DO UPDATE SET ' +
    'n = CASE WHEN guesses.since <= ? THEN 1 ELSE guesses.n + 1 END, since = CASE WHEN guesses.since <= ? THEN excluded.since ELSE guesses.since END'
  ).bind(who, now, now - HOUR, now - HOUR)]);
  return fail(404, 'No such code');
}

// An op's removed/deleted: 1 or 0 when it says, null (keep what's there) when it doesn't.
const flag = v => (v === undefined ? null : v ? 1 : 0);

// A picture is plain base64 of a JPEG, and small: nothing else is kept.
function isPhoto(p) {
  if (typeof p !== 'string' || !p.length || p.length > MAX_PHOTO || p.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(p)) return false;
  let head;
  try { head = atob(p.slice(0, 4)); } catch { return false; }
  return head.charCodeAt(0) === 0xff && head.charCodeAt(1) === 0xd8 && head.charCodeAt(2) === 0xff;
}

// The word filter: slurs and a few crude words are starred out of anything typed.
// The list is kept as hashes, so the words themselves aren't written here.
const BAD = new Set([336914794, 373809855, 919192496, 1372089695, 1584456691, 1825958011, 1937589700, 2090526271, 2235558830, 2285825857, 2307522440, 2491417249, 2505785029, 2758825305, 3114006918, 3168946342, 3573646226, 3656079069, 3691556361, 4010308924, 4064161250, 4137990222, 4146676842, 4183830597, 4203129625, 4253324943]);
// The same words with doubled letters pulled to one, for words typed drawn out.
const BAD_FLAT = new Set([336914794, 373809855, 641486548, 919192496, 958105440, 1372089695, 1584456691, 1631846163, 1825958011, 1937589700, 2090526271, 2235558830, 2307522440, 2491417249, 3114006918, 3168946342, 3573646226, 3691556361, 3739672974, 3990946575, 4010308924, 4035825995, 4137990222, 4146676842, 4253324943]);
const LOOKALIKE = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's', '!': 'i' };
function hash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}
function isBad(word) {
  // Read as it sounds: lower case, digits and signs as the letters they stand for. A 1 can be an i or an l.
  const bare = word.toLowerCase().replace(/^[^a-z0-9\$]+|[^a-z0-9$]+$/g, '');
  const read = one => bare.replace(/[013457\$!]/g, c => (c === '1' ? one : LOOKALIKE[c])).replace(/[^a-z]/g, '');
  const hit = (set, x) => x.length > 2 && (set.has(hash(x)) || (x.endsWith('s') && set.has(hash(x.slice(0, -1)))));
  // Only a drawn-out word is read with its doubles pulled in, so ordinary words that differ by a double stay.
  return [read('i'), read('l')].some(w => hit(BAD, w) || (/(.)\1\1/.test(w) && (hit(BAD, w.replace(/(.)\1{2,}/g, '$1$1')) || hit(BAD_FLAT, w.replace(/(.)\1+/g, '$1')))));
}
const mask = s => s.replace(/\S+/g, w => (isBad(w) ? '***' : w));

function cleanText(s, max) {
  return typeof s === 'string' ? mask(s.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max)) : '';
}
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);

// Only the fields the app uses, each checked; anything else is dropped.
function cleanEntry(d, people) {
  if (!d || typeof d !== 'object') return null;
  const amount = num(d.amount), rate = num(d.rate);
  if (!(amount > 0 && amount < 1e10) || !(rate > 0 && rate < 1e10)) return null;
  // In the group's currency it must stay a sum that adds up exactly.
  if (!(amount * rate < 1e12)) return null;
  if (!CODE.test(d.currency || '') || !DATE.test(d.date || '')) return null;
  const base = { kind: d.kind, amount, currency: d.currency, rate, date: d.date, by: people.has(d.by) ? d.by : undefined, note: cleanText(d.note, 200) || undefined };
  if (d.kind === 'payment') {
    if (!people.has(d.from) || !people.has(d.to) || d.from === d.to) return null;
    return { ...base, from: d.from, to: d.to };
  }
  if (d.kind !== 'expense' || !people.has(d.paidBy)) return null;
  const split = cleanSplit(d.split, ['equal', 'exact', 'percent', 'shares']);
  if (!split || Object.keys(split.parts).some(k => !people.has(k))) return null;
  const out = { ...base, title: cleanText(d.title, 80) || 'Expense', paidBy: d.paidBy, split };
  // Several payers: member -> amount, in the expense's currency.
  if (d.paid !== undefined) {
    const paid = cleanParts(d.paid);
    if (!paid || Object.keys(paid).some(k => !people.has(k))) return null;
    if (Object.keys(paid).length > 1) out.paid = paid;
  }
  // A repeating expense, and the copies made from it.
  if (d.repeat !== undefined) {
    if (!['weekly', 'monthly'].includes(d.repeat)) return null;
    out.repeat = d.repeat;
  }
  if (d.of !== undefined) {
    if (!ID.test(d.of)) return null;
    out.of = d.of;
  }
  return out;
}

// member id -> positive number, one for each person at most.
function cleanParts(p) {
  if (!p || typeof p !== 'object') return null;
  const keys = Object.keys(p);
  if (!keys.length || keys.length > MAX_MEMBERS) return null;
  const out = {};
  for (const k of keys) {
    const v = num(p[k]);
    if (!ID.test(k) || !(v > 0 && v < 1e10)) return null;
    out[k] = v;
  }
  return out;
}
function cleanSplit(sp, modes) {
  if (!sp || typeof sp !== 'object' || !modes.includes(sp.mode)) return null;
  const parts = cleanParts(sp.parts);
  return parts && { mode: sp.mode, parts };
}

// The app's page and its files. Every page path is the app itself (it reads
// the group from the URL); a short edge cache keeps GitHub out of most loads.
// The page names its scripts with ?v=N, which is passed on, so each version is
// cached apart: a new page never gets an old lib.js from either cache.
const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', json: 'application/json', woff2: 'font/woff2', svg: 'image/svg+xml', png: 'image/png' };
async function serveWeb(path, search = '') {
  let file = path.replace(/^\/+/, '');
  if (!file || /^[gj]\/[^/]+$/.test(file)) file = 'index.html';
  if (!/^[a-z0-9-]+(\/[a-z0-9-]+)*\.(html|js|json|woff2|svg|png)$/.test(file)) return fail(404, 'Not found');
  const version = /^\?v=\d+$/.test(search) ? search : '';
  const res = await fetch(WEB + file + version, { cf: { cacheTtl: 300, cacheEverything: true } });
  if (!res.ok) return fail(404, 'Not found');
  const type = TYPES[file.split('.').pop()];
  // The page is checked every time, so it and the versions it names arrive together.
  const cache = file.endsWith('.html') ? 'no-cache' : version || file.endsWith('.woff2') ? 'public, max-age=604800' : 'public, max-age=60';
  return new Response(res.body, { headers: { 'Content-Type': type, 'Cache-Control': cache, ...PRIVATE } });
}

// ---- Error reports --------------------------------------------------------------------------------------------
// POST /api/oops: the app's error reports (web/oops.js sends them as text/plain with no-cors, so no CORS is needed;
// platform is i, a or w: iPhone, Android or website),
// and anything that breaks in this Worker itself. One row per distinct error (table `oops`): how many times, first
// and last seen. No IP address, names, links or ids are kept: they're blanked by the app and again here.
// D1 writes are shared by every app on the account, so this can't flood them: the table holds at most OOPS_ROWS
// errors, a known error is written again at most once per OOPS_EVERY per server copy (the times in between are
// added up in memory and written then), and one server copy writes at most OOPS_HOURLY times an hour.
// The daily email of what broke is sent by the dailies Worker. Rows not seen for OOPS_KEEP_DAYS are deleted.
const OOPS_ROWS = 1000;
const OOPS_EVERY = 10 * 60 * 1000;
const OOPS_HOURLY = 30;
const OOPS_KEEP_DAYS = 30;
const OOPS_NOISE = /Failed to fetch|Load failed|NetworkError|network connection|Internet connection|offline|AbortError|aborted|ResizeObserver loop|^Script error\.?$/i;
const oopsState = { hour: 0, writes: 0, keys: new Map() };

function oopsClean(s, n) {
  return String(s == null ? '' : s).slice(0, n * 4)
    .replace(/(?:https?|app|file):\/\/[^\/\s)]*/g, '')
    .replace(/[?#][^\s)'":]*/g, '')
    .replace(/\/([gj])\/[^\/\s):]+/g, '/$1/~')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '~@~')
    .replace(/[\w-]{12,}/g, function (w) { return /\d/.test(w) ? '~' : w; })
    .replace(/[\u0000-\u0008\u000b-\u001f]/g, '')
    .slice(0, n);
}

// Quoted text in a message (or the message at the top of a stack) can be what someone typed: blanked.
const oopsQuotes = s => s.replace(/(["'`])([^"'`\n]{25,}|[^"'`\n]*\s[^"'`\n]*)\1/g, '$1~$1');

// Keep one error: side is 'app' or 'server'. Never throws.
async function oopsKeep(env, side, r) {
  try {
    if (!env.DB) return;
    const message = oopsQuotes(oopsClean(r.message, 300).replace(/\d{5,}/g, '#'));
    if (!message || OOPS_NOISE.test(message)) return;
    const row = {
      side, message,
      stack: oopsQuotes(oopsClean(r.stack, 800).replace(/(^|[^:\d])\d{5,}/g, '$1#')),
      place: oopsClean(r.place, 80),
      platform: { i: 'ios', a: 'android', w: 'web', server: 'server' }[r.platform] || 'web',
      version: String(r.version || '').replace(/[^\w.-]/g, '').slice(0, 20),
    };
    const top = (row.stack.split('\n').find(l => /:\d+/.test(l)) || '').trim();
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode([side, row.platform, row.version, row.message, top].join('|')));
    const key = [...new Uint8Array(digest).slice(0, 10)].map(b => b.toString(16).padStart(2, '0')).join('');
    const now = Date.now(), hour = Math.floor(now / 3600000);
    const k = oopsState.keys.get(key) || { at: 0, n: 0 };
    k.n++;
    oopsState.keys.set(key, k);
    if (oopsState.keys.size > 500) { oopsState.keys.clear(); oopsState.keys.set(key, k); }
    if (now - k.at < OOPS_EVERY) return;
    if (oopsState.hour !== hour) { oopsState.hour = hour; oopsState.writes = 0; }
    if (oopsState.writes >= OOPS_HOURLY) return;
    oopsState.writes++;
    const n = k.n;
    k.at = now; k.n = 0;
    await env.DB.prepare(
      'INSERT INTO oops (key, side, platform, version, place, message, stack, count, first_at, last_at) ' +
      'SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9 WHERE EXISTS (SELECT 1 FROM oops WHERE key = ?1) OR (SELECT COUNT(*) FROM oops) < ?10 ' +
      'ON CONFLICT(key) DO UPDATE SET count = count + excluded.count, last_at = excluded.last_at')
      .bind(key, side, row.platform, row.version, row.place, row.message, row.stack, n, now, OOPS_ROWS).run();
  } catch (e) { /* reporting must never break the app */ }
}

// The app's report: always answers 204, whatever it sent.
async function oopsReport(request, env) {
  try {
    const text = await request.text();
    if (text.length <= 8192) {
      const r = JSON.parse(text);
      if (r && typeof r === 'object') await oopsKeep(env, 'app', r);
    }
  } catch (e) { /* not a report */ }
  return new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*' } });
}

// This Worker's own error, from a catch that answers 500 or a nightly job that failed.
function oopsServer(env, ctx, e, place) {
  const p = oopsKeep(env, 'server', { message: (e && (e.name ? e.name + ': ' : '') + e.message) || String(e), stack: e && e.stack, place, platform: 'server' });
  if (ctx && ctx.waitUntil) ctx.waitUntil(p);
  return p;
}

// Nightly: forget errors not seen for a while.
async function oopsTidy(env) {
  try { await env.DB.prepare('DELETE FROM oops WHERE last_at < ?').bind(Date.now() - OOPS_KEEP_DAYS * 86400000).run(); } catch (e) { /* no table yet */ }
}
