// The real Worker against a real SQLite database built from schema.sql, in
// memory. Nothing here touches the network or the live database.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const read = file => fs.readFileSync(path.join(__dirname, '../worker', file), 'utf8');
const load = () => import('data:text/javascript;base64,' + Buffer.from(read('worker.js')).toString('base64')).then(m => m.default);

// D1's prepare/bind/first/batch over node:sqlite. A batch is one transaction.
function fakeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(read('schema.sql'));
  const statement = (sql, args = []) => ({
    bind: (...next) => statement(sql, next),
    first: async () => db.prepare(sql).get(...args) ?? null,
    run: () => (/^\s*(SELECT|WITH)/i.test(sql) ? { results: db.prepare(sql).all(...args) } : { results: [], meta: db.prepare(sql).run(...args) }),
  });
  return {
    prepare: sql => statement(sql),
    async batch(stmts) {
      db.exec('BEGIN');
      try {
        const out = stmts.map(s => s.run());
        db.exec('COMMIT');
        return out;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    raw: db,
  };
}

const DAY = 24 * 60 * 60 * 1000;
const ID = 'g'.repeat(22), ME = 'm'.repeat(22), YOU = 'y'.repeat(22), E1 = 'e'.repeat(22), E2 = 'f'.repeat(22);
const expense = (id = E1) => ({
  type: 'entry', id,
  data: { kind: 'expense', amount: 10, currency: 'EUR', rate: 1, date: '2026-11-07', by: ME, title: 'Dinner', paidBy: ME, split: { mode: 'equal', parts: { [ME]: 1, [YOU]: 1 } } },
});

async function setup(t) {
  const env = { DB: fakeD1() };
  const worker = await load();
  // The clock the Worker reads, so a test can step past a countdown.
  const real = Date.now;
  let skew = 0;
  Date.now = () => real() + skew;
  t.after(() => { Date.now = real; });
  const call = async (method, url, { body, headers } = {}) => {
    const res = await worker.fetch(new Request('https://x.test' + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env);
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
  };
  const post = (ops, since, id = ID) => call('POST', `/api/g/${id}/ops`, { body: since === undefined ? { ops } : { ops, since } });
  const count = table => env.DB.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  const row = (sql, ...args) => ({ ...env.DB.raw.prepare(sql).get(...args) });
  const start = () => call('DELETE', `/api/g/${ID}`);
  const keep = () => call('POST', `/api/g/${ID}/keep`);
  const cron = () => worker.scheduled({ cron: '0 3 * * *' }, env);
  const created = await post([{ type: 'group', name: 'Trip', currency: 'EUR' }, { type: 'member', id: ME, name: 'Me' }, { type: 'member', id: YOU, name: 'You' }, expense()]);
  assert.equal(created.status, 200);
  return { env, worker, call, post, count, row, start, keep, cron, advance: ms => { skew += ms; } };
}

// ---- the countdown

test('asking to delete only starts a countdown: the group is untouched', async t => {
  const { call, start, count, row } = await setup(t);
  const before = row('SELECT * FROM groups');
  const members = count('members'), entries = count('entries');
  const res = await start();
  assert.equal(res.status, 200);
  const days = (res.body.deleting - Date.now()) / DAY;
  assert.ok(days > 13.99 && days <= 14, `${days} days`);
  assert.equal(count('pending_deletes'), 1);
  assert.equal(row('SELECT purge_at FROM pending_deletes').purge_at, res.body.deleting);
  assert.equal(count('members'), members);
  assert.equal(count('entries'), entries);
  // Only the version moves, so phones notice.
  assert.deepEqual(row('SELECT * FROM groups'), { ...before, version: before.version + 1 });
  const read = await call('GET', `/api/g/${ID}`);
  assert.equal(read.status, 200);
  assert.equal(read.body.group.name, 'Trip');
  assert.equal(read.body.entries.length, 1);
  assert.equal(read.body.deleting, res.body.deleting);
});

test('asking again keeps the first date and changes nothing', async t => {
  const { start, row, advance, count } = await setup(t);
  const first = await start();
  const version = row('SELECT version FROM groups').version;
  advance(3 * DAY);
  const again = await start();
  assert.equal(again.status, 200);
  assert.equal(again.body.deleting, first.body.deleting);
  assert.equal(row('SELECT purge_at FROM pending_deletes').purge_at, first.body.deleting);
  assert.equal(row('SELECT version FROM groups').version, version);
  assert.equal(count('pending_deletes'), 1);
});

test('undo removes the countdown, and anyone can do it twice', async t => {
  const { call, start, keep, count, row, cron, advance } = await setup(t);
  await start();
  const version = row('SELECT version FROM groups').version;
  const res = await keep();
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { deleting: null });
  assert.equal(count('pending_deletes'), 0);
  assert.equal(row('SELECT version FROM groups').version, version + 1);
  const read = await call('GET', `/api/g/${ID}`);
  assert.equal(read.status, 200);
  assert.equal('deleting' in read.body, false);
  assert.equal((await keep()).status, 200);
  assert.equal(row('SELECT version FROM groups').version, version + 1);
  // And it really is off: nothing happens when the date comes round.
  advance(15 * DAY);
  await cron();
  assert.equal((await call('GET', `/api/g/${ID}`)).status, 200);
  assert.equal(count('entries'), 1);
});

test('a countdown started after an undo gets a fresh date', async t => {
  const { start, keep, advance } = await setup(t);
  const first = await start();
  advance(DAY);
  await keep();
  const second = await start();
  assert.ok(second.body.deleting >= first.body.deleting + DAY);
});

test('undo can\'t revive what has run out, even before the cron', async t => {
  const { call, start, keep, advance, count } = await setup(t);
  await start();
  advance(14 * DAY + 1000);
  const res = await keep();
  assert.equal(res.status, 404);
  assert.equal(res.body.deleted, true);
  assert.equal(count('pending_deletes'), 1);
  assert.equal((await call('GET', `/api/g/${ID}`)).status, 404);
});

test('undo for a group that was never there is a plain 404', async t => {
  const { call } = await setup(t);
  const res = await call('POST', `/api/g/${'n'.repeat(22)}/keep`);
  assert.equal(res.status, 404);
  assert.equal(res.body.deleted, undefined);
  assert.equal((await call('GET', `/api/g/${ID}/keep`)).status, 405);
});

// ---- what phones see

test('starting and undoing each break the 304, and quiet polls still get one', async t => {
  const { call, start, keep } = await setup(t);
  const first = await call('GET', `/api/g/${ID}`);
  const tag = first.headers.get('ETag'), v = first.body.group.version;
  // Both ways phones poll: with a version, and (old apps) by ETag alone.
  const polls = (etag, version) => [
    call('GET', `/api/g/${ID}?since=${version}`, { headers: { 'If-None-Match': etag } }),
    call('GET', `/api/g/${ID}`, { headers: { 'If-None-Match': etag } }),
  ];
  for (const p of await Promise.all(polls(tag, v))) assert.equal(p.status, 304);

  const { body: { deleting } } = await start();
  const [delta, whole] = await Promise.all(polls(tag, v));
  assert.equal(delta.status, 200);
  assert.equal(delta.body.deleting, deleting);
  assert.equal(delta.body.delta, true);
  assert.deepEqual(delta.body.entries, []); // no group data is rewritten
  assert.equal(whole.status, 200);
  assert.equal(whole.body.deleting, deleting);
  const tag2 = delta.headers.get('ETag'), v2 = delta.body.group.version;
  assert.notEqual(tag2, tag);
  for (const p of await Promise.all(polls(tag2, v2))) assert.equal(p.status, 304);

  await keep();
  const [delta2, whole2] = await Promise.all(polls(tag2, v2));
  assert.equal(delta2.status, 200);
  assert.equal('deleting' in delta2.body, false);
  assert.equal(whole2.status, 200);
  assert.equal('deleting' in whole2.body, false);
});

test('repeating the delete doesn\'t wake every phone', async t => {
  const { call, start } = await setup(t);
  await start();
  const read = await call('GET', `/api/g/${ID}`);
  await start();
  const res = await call('GET', `/api/g/${ID}?since=${read.body.group.version}`, { headers: { 'If-None-Match': read.headers.get('ETag') } });
  assert.equal(res.status, 304);
});

test('a group with no countdown answers exactly as it did: no deleting field', async t => {
  const { call, post } = await setup(t);
  const read = await call('GET', `/api/g/${ID}`);
  assert.deepEqual(Object.keys(read.body).sort(), ['entries', 'group', 'members']);
  assert.deepEqual(Object.keys(read.body.group).sort(), ['currency', 'id', 'name', 'version']);
  const written = await post([expense(E2)]);
  assert.deepEqual(Object.keys(written.body).sort(), ['entries', 'group', 'members']);
});

test('during a countdown old apps read and write as normal', async t => {
  const { call, post, start, count } = await setup(t);
  const { body: { deleting } } = await start();
  // What an old app does with an answer: it only knows these keys.
  const read = await call('GET', `/api/g/${ID}`);
  assert.equal(read.status, 200);
  assert.deepEqual(Object.keys(read.body.group).sort(), ['currency', 'id', 'name', 'version']);
  assert.equal(read.body.members.length, 2);
  const renamed = await post([{ type: 'group', name: 'Trip 2', currency: 'EUR' }, expense(E2)], read.body.group.version);
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.group.name, 'Trip 2');
  assert.equal(renamed.body.deleting, deleting);
  assert.equal(count('entries'), 2);
  // Writing doesn't move the date.
  assert.equal((await call('GET', `/api/g/${ID}`)).body.deleting, deleting);
});

// ---- when it runs out

test('past its date a group is gone at once, whatever the cron has done', async t => {
  const { call, post, start, advance, count } = await setup(t);
  const before = await call('GET', `/api/g/${ID}`);
  const tag = before.headers.get('ETag');
  await start();
  advance(14 * DAY + 1000);
  for (const [url, headers] of [
    [`/api/g/${ID}`, {}],
    [`/api/g/${ID}`, { 'If-None-Match': tag }],
    [`/api/g/${ID}?since=1`, {}],
    [`/api/g/${ID}?since=1`, { 'If-None-Match': tag }],
    [`/api/g/${ID}?since=999`, {}],
  ]) {
    const res = await call('GET', url, { headers });
    assert.equal(res.status, 404, url);
    assert.equal(res.body.deleted, true);
  }
  const write = await post([expense(E2)]);
  assert.equal(write.status, 422);
  assert.equal(write.body.deleted, true);
  assert.deepEqual((await call('DELETE', `/api/g/${ID}`)).body, { deleted: true });
  assert.equal(count('entries'), 1); // waiting for the cron
});

test('the cron purges what has run out and leaves a blank row', async t => {
  const { start, cron, advance, count, row } = await setup(t);
  await start();
  advance(14 * DAY + 1000);
  await cron();
  assert.equal(count('entries'), 0);
  assert.equal(count('members'), 0);
  assert.equal(count('pending_deletes'), 0);
  const g = row('SELECT * FROM groups');
  assert.equal(g.id, ID);
  assert.equal(g.name, '');
  assert.equal(g.currency, '');
  assert.equal(g.split, null);
  assert.equal(g.version, 0);
});

test('the cron leaves running countdowns and other groups alone', async t => {
  const { call, post, start, cron, advance, count, row } = await setup(t);
  const other = 'o'.repeat(22), them = 't'.repeat(22), third = 'h'.repeat(22), they = 'u'.repeat(22);
  await post([{ type: 'group', name: 'Flat', currency: 'AUD' }, { type: 'member', id: them, name: 'Them' }], undefined, other);
  await post([{ type: 'group', name: 'Club', currency: 'AUD' }, { type: 'member', id: they, name: 'They' }], undefined, third);
  await start();
  advance(7 * DAY);
  await call('DELETE', `/api/g/${third}`);
  advance(7 * DAY + 1000);
  await cron();
  assert.equal((await call('GET', `/api/g/${ID}`)).status, 404);
  assert.equal((await call('GET', `/api/g/${other}`)).body.group.name, 'Flat');
  const club = await call('GET', `/api/g/${third}`);
  assert.equal(club.status, 200);
  assert.ok(club.body.deleting > Date.now());
  assert.equal(count('pending_deletes'), 1);
  assert.equal(count('members'), 2);
  assert.equal(row('SELECT COUNT(*) AS n FROM groups').n, 3);
});

test('with nothing due the cron does one read, and only clears old join codes and old error reports', async t => {
  const { env, start, cron } = await setup(t);
  await start();
  const seen = [];
  const prepare = env.DB.prepare;
  env.DB.prepare = sql => { seen.push(sql); return prepare(sql); };
  const batch = env.DB.batch;
  let batches = 0;
  env.DB.batch = stmts => { batches++; return batch(stmts); };
  await cron();
  assert.equal(seen.length, 4);
  assert.match(seen[0], /^DELETE FROM oops WHERE last_at/);
  assert.match(seen[1], /^SELECT 1 FROM pending_deletes/);
  assert.match(seen[2], /^DELETE FROM codes WHERE expires/);
  assert.match(seen[3], /^DELETE FROM guesses WHERE since/);
  assert.equal(batches, 1);
});

test('the cron works through more than one batch, up to its limit', async t => {
  const { call, post, cron, advance, count } = await setup(t);
  const id = n => String(n).padStart(22, 'a');
  for (let n = 0; n < 60; n++) {
    await post([{ type: 'group', name: 'G' + n, currency: 'AUD' }], undefined, id(n));
    await call('DELETE', `/api/g/${id(n)}`);
  }
  advance(14 * DAY + 1000);
  await cron();
  assert.equal(count('pending_deletes'), 0);
  // A round touches no more than its batch, so a backlog is spread over days.
  for (let n = 60; n < 170; n++) {
    await post([{ type: 'group', name: 'G' + n, currency: 'AUD' }], undefined, id(n));
    await call('DELETE', `/api/g/${id(n)}`);
  }
  advance(14 * DAY + 1000);
  await cron();
  assert.equal(count('pending_deletes'), 10);
  await cron();
  assert.equal(count('pending_deletes'), 0);
});

test('after the purge, writes are refused and queues can\'t bring it back', async t => {
  const { call, post, start, cron, advance, count, row } = await setup(t);
  await start();
  advance(14 * DAY + 1000);
  await cron();
  const rename = { type: 'group', name: 'Trip again', currency: 'EUR' };
  // What a phone's queue can hold: a rename first is what would recreate it.
  for (const [ops, since] of [
    [[rename]],
    [[rename], 3],
    [[rename, { type: 'member', id: ME, name: 'Me' }, expense(E2)]],
    [[{ type: 'member', id: ME, name: 'Me' }]],
    [[expense(E2)], 3],
  ]) {
    const res = await post(ops, since);
    assert.equal(res.status, 422);
    assert.equal(res.body.deleted, true);
  }
  assert.equal(count('entries'), 0);
  assert.equal(count('members'), 0);
  assert.equal(row('SELECT name FROM groups').name, '');
  assert.equal((await call('GET', `/api/g/${ID}`)).status, 404);
  assert.deepEqual((await call('DELETE', `/api/g/${ID}`)).body, { deleted: true });
  assert.equal((await call('POST', `/api/g/${ID}/keep`)).status, 404);
  assert.equal(count('pending_deletes'), 0);
});

test('reads of a purged group are 404, never a stale 304', async t => {
  const { call, start, cron, advance } = await setup(t);
  const tag = (await call('GET', `/api/g/${ID}`)).headers.get('ETag');
  await start();
  advance(14 * DAY + 1000);
  await cron();
  for (const [url, headers] of [
    [`/api/g/${ID}`, { 'If-None-Match': tag }],
    [`/api/g/${ID}?since=1`, { 'If-None-Match': tag }],
    [`/api/g/${ID}?since=0`, { 'If-None-Match': '"0"' }],
  ]) {
    const res = await call('GET', url, { headers });
    assert.equal(res.status, 404, url);
    assert.equal(res.body.deleted, true);
  }
});

test('a purge landing between the check and the write leaves nothing', async t => {
  const { env, worker, start, cron, advance, count, row } = await setup(t);
  await start();
  advance(14 * DAY - 1000);
  // The cron finishes the moment the Worker has done its check, as a second
  // invocation could, and before this write goes in.
  const realBatch = env.DB.batch.bind(env.DB);
  let batches = 0;
  env.DB.batch = async stmts => {
    if (++batches === 2) {
      env.DB.batch = realBatch;
      advance(2000);
      await cron();
    }
    return realBatch(stmts);
  };
  const res = await worker.fetch(new Request(`https://x.test/api/g/${ID}/ops`, {
    method: 'POST',
    body: JSON.stringify({ ops: [{ type: 'group', name: 'Trip again', currency: 'EUR' }, { type: 'member', id: 'z'.repeat(22), name: 'New' }, expense(E2)] }),
  }), env);
  assert.equal(res.status, 422);
  assert.equal((await res.json()).deleted, true);
  assert.equal(count('entries'), 0);
  assert.equal(count('members'), 0);
  assert.equal(row('SELECT name, currency FROM groups').currency, '');
});

// ---- the route itself

test('a group that never existed is still a plain 404', async t => {
  const { call } = await setup(t);
  const res = await call('GET', `/api/g/${'n'.repeat(22)}`);
  assert.equal(res.status, 404);
  assert.equal(res.body.deleted, undefined);
  assert.equal((await call('DELETE', `/api/g/${'n'.repeat(22)}`)).status, 404);
  assert.equal((await call('POST', `/api/g/${'n'.repeat(22)}/ops`, { body: { ops: [expense()] } })).status, 404);
});

test('the app, on its own origin, is allowed to send DELETE', async t => {
  const { worker, env } = await setup(t);
  const res = await worker.fetch(new Request(`https://x.test/api/g/${ID}`, { method: 'OPTIONS' }), env);
  assert.match(res.headers.get('Access-Control-Allow-Methods'), /\bDELETE\b/);
});

test('DELETE only works on the group itself', async t => {
  const { call, count } = await setup(t);
  assert.equal((await call('DELETE', `/api/g/${ID}/ops`)).status, 405);
  assert.equal((await call('DELETE', `/api/g/${ID}/keep`)).status, 405);
  assert.equal((await call('DELETE', '/api/g/short')).status, 404);
  assert.equal(count('pending_deletes'), 0);
});

test('live groups work as before', async t => {
  const { call, post } = await setup(t);
  const first = await call('GET', `/api/g/${ID}`);
  assert.equal(first.status, 200);
  assert.equal(first.body.group.name, 'Trip');
  assert.equal(first.body.members.length, 2);
  assert.equal(first.body.entries.length, 1);
  const tag = first.headers.get('ETag');
  assert.equal((await call('GET', `/api/g/${ID}`, { headers: { 'If-None-Match': tag } })).status, 304);
  const renamed = await post([{ type: 'group', name: 'Trip 2', currency: 'EUR' }], first.body.group.version);
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.group.name, 'Trip 2');
  assert.equal(renamed.body.group.version, first.body.group.version + 1);
  const later = await post([expense(E2)]);
  assert.equal(later.body.entries.length, 2);
  const delta = await call('GET', `/api/g/${ID}?since=${renamed.body.group.version}`);
  assert.equal(delta.body.delta, true);
  assert.deepEqual(delta.body.entries.map(e => e.id), [E2]);
  const removed = await post([{ ...expense(E2), deleted: true }]);
  assert.equal(removed.body.entries.find(e => e.id === E2).deleted, true);
});

// ---- changes made on an old copy

const edit = (title, base, more = {}) => ({ ...expense(), data: { ...expense().data, title }, ...(base === undefined ? {} : { base }), ...more });
const titleOf = (row, id = E1) => JSON.parse(row('SELECT data FROM entries WHERE id = ?', id).data).title;

test('an app that names no base writes over a newer change, as it always did', async t => {
  const { post, row } = await setup(t);
  const theirs = await post([edit('Theirs')]);
  const mine = await post([edit('Mine')], 2);
  assert.equal(mine.status, 200);
  assert.equal('refused' in mine.body, false);
  assert.equal(titleOf(row), 'Mine');
  assert.equal(mine.body.group.version, theirs.body.group.version + 1);
});

test('a change made on an old copy leaves the other phone\'s newer change alone', async t => {
  const { post, row } = await setup(t);
  // Both phones hold version 2. One changes the amount; the other, still on 2, the title.
  const theirs = await post([{ ...edit('Dinner', 2), data: { ...expense().data, amount: 12 } }], 2);
  assert.equal(theirs.status, 200);
  assert.equal('refused' in theirs.body, false);
  const mine = await post([edit('Supper', 2)], 2);
  assert.equal(mine.status, 200);
  assert.deepEqual(mine.body.refused, [E1]);
  const kept = JSON.parse(row('SELECT data FROM entries WHERE id = ?', E1).data);
  assert.deepEqual([kept.title, kept.amount], ['Dinner', 12]);
  assert.equal(row('SELECT v FROM entries WHERE id = ?', E1).v, 3);
  // The rest of the batch still goes in, and a stale delete is held back the same way.
  const mixed = await post([edit('Supper', 2, { deleted: true }), expense(E2)], 2);
  assert.deepEqual(mixed.body.refused, [E1]);
  assert.equal(row('SELECT deleted FROM entries WHERE id = ?', E1).deleted, 0);
  assert.equal(row('SELECT COUNT(*) AS n FROM entries').n, 2);
  // Once it has their change, it can make its own.
  const again = await post([edit('Supper', mixed.body.group.version)], mixed.body.group.version);
  assert.equal('refused' in again.body, false);
  assert.equal(titleOf(row), 'Supper');
});

test('one phone\'s own changes in a row never refuse each other', async t => {
  const { post, row } = await setup(t);
  // Made offline on the same copy and sent together.
  const both = await post([edit('One', 2), edit('Two', 2)], 2);
  assert.equal('refused' in both.body, false);
  assert.equal(titleOf(row), 'Two');
  // Sent apart: the first answer gives the version the second is then based on.
  const first = await post([edit('Three', both.body.group.version)], both.body.group.version);
  const second = await post([edit('Four', first.body.group.version)], first.body.group.version);
  assert.equal('refused' in second.body, false);
  assert.equal(titleOf(row), 'Four');
  // A new entry and a change to it, queued before the group had ever synced.
  const fresh = await post([expense(E2), { ...edit('Late', 0), id: E2 }], second.body.group.version);
  assert.equal('refused' in fresh.body, false);
  assert.equal(titleOf(row, E2), 'Late');
});

test('sending a batch again after its answer was lost changes nothing and refuses nothing', async t => {
  const { post, row } = await setup(t);
  const batch = [edit('One', 2), edit('Two', 2)];
  await post(batch, 2);
  const again = await post(batch, 2);
  assert.equal(again.status, 200);
  assert.equal('refused' in again.body, false);
  assert.equal(titleOf(row), 'Two');
  // With one more change queued behind it meanwhile.
  const more = await post([...batch, edit('Three', 2)], 2);
  assert.equal('refused' in more.body, false);
  assert.equal(titleOf(row), 'Three');
  // But not once someone else has changed it since.
  await post([edit('Theirs')]);
  const late = await post(batch, 2);
  assert.deepEqual(late.body.refused, [E1]);
  assert.equal(titleOf(row), 'Theirs');
});

test('a base that isn\'t a version counts as none', async t => {
  const { post, row } = await setup(t);
  await post([edit('Theirs')]);
  for (const base of [-1, 1.5, 'x', null, {}]) {
    const res = await post([edit('Mine', base)]);
    assert.equal(res.status, 200, String(base));
    assert.equal('refused' in res.body, false);
  }
  assert.equal(titleOf(row), 'Mine');
});

// ---- limits

test('an expense can be split among everyone in a full group', async t => {
  const { post } = await setup(t);
  const ids = Array.from({ length: 98 }, (_, i) => 'p' + String(i).padStart(21, '0'));
  const parts = Object.fromEntries([ME, YOU, ...ids].map(id => [id, 1]));
  const res = await post([...ids.map(id => ({ type: 'member', id, name: 'P' })), { ...expense(E2), data: { ...expense().data, split: { mode: 'equal', parts } } }]);
  assert.equal(res.status, 200);
  assert.equal(Object.keys(res.body.entries.find(e => e.id === E2).split.parts).length, 100);
  assert.equal((await post([{ type: 'group', name: 'Trip', currency: 'EUR', split: { mode: 'shares', parts } }])).status, 200);
});

test('an amount too big to add up exactly in the group\'s currency is refused', async t => {
  const { post } = await setup(t);
  const sized = (amount, rate) => post([{ ...expense(E2), data: { ...expense().data, amount, rate } }]);
  assert.equal((await sized(9999999999, 9999999999)).status, 400);
  assert.equal((await sized(1e6, 1e6)).status, 400);
  assert.equal((await sized(9999999999, 1)).status, 200);
  assert.equal((await sized(1e6, 999999)).status, 200);
});

test('a body that says it is too big is turned away unread, and one that doesn\'t say is still measured', async t => {
  const { call, row } = await setup(t);
  const version = row('SELECT version FROM groups').version;
  const said = await call('POST', `/api/g/${ID}/ops`, { body: { ops: [expense(E2)] }, headers: { 'Content-Length': String(256 * 1024 + 1) } });
  assert.equal(said.status, 413);
  const long = await call('POST', `/api/g/${ID}/ops`, { body: { ops: [expense(E2)], pad: 'x'.repeat(256 * 1024) } });
  assert.equal(long.status, 413);
  assert.equal(row('SELECT version FROM groups').version, version);
  const fine = await call('POST', `/api/g/${ID}/ops`, { body: { ops: [expense(E2)] }, headers: { 'Content-Length': '300' } });
  assert.equal(fine.status, 200);
});

// ---- join codes

test('a group gets a four-letter code that leads back to it, and keeps it', async t => {
  const { call } = await setup(t);
  const made = await call('POST', `/api/g/${ID}/code`);
  assert.equal(made.status, 200);
  assert.match(made.body.code, /^[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
  assert.ok(made.body.until > Date.now() + 6 * DAY);
  assert.equal((await call('POST', `/api/g/${ID}/code`)).body.code, made.body.code);
  assert.deepEqual((await call('GET', `/api/code/${made.body.code}`)).body, { id: ID });
  assert.deepEqual((await call('GET', `/api/code/${made.body.code.toLowerCase()}`)).body, { id: ID });
});

test('no code for a group that does not exist', async t => {
  const { call } = await setup(t);
  assert.equal((await call('POST', `/api/g/${'z'.repeat(22)}/code`)).status, 404);
});

test('a code that has run out leads nowhere, and the group gets a new one', async t => {
  const { call, env } = await setup(t);
  const { code } = (await call('POST', `/api/g/${ID}/code`)).body;
  env.DB.raw.prepare('UPDATE codes SET expires = ?').run(Date.now() - 1);
  assert.equal((await call('GET', `/api/code/${code}`)).status, 404);
  assert.equal((await call('POST', `/api/g/${ID}/code`)).status, 200);
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM codes WHERE expires > ?').get(Date.now()).n, 1);
});

test('wrong guesses are cut off, and start again after an hour', async t => {
  const { call, env } = await setup(t);
  const { code } = (await call('POST', `/api/g/${ID}/code`)).body;
  const wrong = code === 'BBBB' ? 'CCCC' : 'BBBB';
  for (let k = 0; k < 10; k++) assert.equal((await call('GET', `/api/code/${wrong}`)).status, 404);
  assert.equal((await call('GET', `/api/code/${wrong}`)).status, 429);
  assert.equal((await call('GET', `/api/code/${code}`)).status, 429);
  // Someone else is not held up.
  assert.equal((await call('GET', `/api/code/${code}`, { headers: { 'CF-Connecting-IP': '203.0.113.9' } })).status, 200);
  env.DB.raw.prepare('UPDATE guesses SET since = ?').run(Date.now() - 61 * 60 * 1000);
  assert.equal((await call('GET', `/api/code/${code}`)).status, 200);
  assert.equal((await call('GET', `/api/code/${wrong}`)).status, 404);
  assert.equal(env.DB.raw.prepare('SELECT n FROM guesses').get().n, 1);
});

test('rubbish in place of a code is a miss, not an error', async t => {
  const { call } = await setup(t);
  for (const bad of ['AEIO', 'BCD', 'BCDFG', '%27--', 'B1CD']) assert.equal((await call('GET', `/api/code/${bad}`)).status, 404);
});

test('a deleted group has no code, and its old one leads nowhere', async t => {
  const { call, start, cron, advance, count } = await setup(t);
  const { code } = (await call('POST', `/api/g/${ID}/code`)).body;
  await start();
  // Still there while the countdown runs.
  assert.deepEqual((await call('GET', `/api/code/${code}`)).body, { id: ID });
  advance(14 * DAY + 1000);
  assert.equal((await call('GET', `/api/code/${code}`, { headers: { 'CF-Connecting-IP': '203.0.113.9' } })).status, 404);
  assert.equal((await call('POST', `/api/g/${ID}/code`)).status, 404);
  await cron();
  assert.equal(count('codes'), 0);
  assert.equal((await call('POST', `/api/g/${ID}/code`)).status, 404);
});

test('the daily clean-up drops codes and guesses that have run out', async t => {
  const { call, env, cron, count } = await setup(t);
  await call('POST', `/api/g/${ID}/code`);
  await call('GET', '/api/code/BBBB');
  env.DB.raw.prepare('UPDATE codes SET expires = 1').run();
  env.DB.raw.prepare('UPDATE guesses SET since = 1').run();
  await cron();
  assert.equal(count('codes'), 0);
  assert.equal(count('guesses'), 0);
});

test('the word filter stars out listed words in names, titles and notes', async t => {
  const { post } = await setup(t);
  const r = await post([{ type: 'group', name: 'Trip  filtertestword', currency: 'EUR' }, { type: 'member', id: YOU, name: 'F1LTERTESTWORDS' }]);
  assert.equal(r.status, 200);
  assert.equal(r.body.group.name, 'Trip  ***');
  assert.equal(r.body.members.find(m => m.id === YOU).name, '***');
  assert.equal(r.body.members.find(m => m.id === ME).name, 'Me');
});

// ---- pictures

// A stand-in picture: the first bytes of a JPEG, then filler, as base64.
const jpeg = (bytes = 300, fill = 7) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(bytes - 4, fill)]).toString('base64');
const photoOf = (res, id) => res.body.members.find(m => m.id === id).photo;

test('a person’s picture is set, read back, and moves the version on', async t => {
  const { post, call } = await setup(t);
  const before = (await call('GET', `/api/g/${ID}`)).body;
  assert.deepEqual(before.members.map(m => m.photo), [null, null]);
  const pic = jpeg();
  const set = await post([{ type: 'member', id: ME, name: 'Me', photo: pic }], before.group.version);
  assert.equal(set.status, 200);
  assert.equal(photoOf(set, ME), pic);
  assert.equal(photoOf(set, YOU), null);
  assert.equal(set.body.group.version, before.group.version + 1);
  // Another phone polling with the old version gets the picture, not a 304.
  const poll = await call('GET', `/api/g/${ID}?since=${before.group.version}`, { headers: { 'If-None-Match': `"${before.group.version}"` } });
  assert.equal(poll.status, 200);
  assert.equal(photoOf(poll, ME), pic);
  assert.equal(photoOf(await call('GET', `/api/g/${ID}`), ME), pic);
});

test('a picture is cleared by null, and replaced by another', async t => {
  const { post, row } = await setup(t);
  await post([{ type: 'member', id: ME, name: 'Me', photo: jpeg(300, 1) }]);
  const next = jpeg(400, 2);
  assert.equal(photoOf(await post([{ type: 'member', id: ME, name: 'Me', photo: next }]), ME), next);
  const cleared = await post([{ type: 'member', id: ME, name: 'Me', photo: null }]);
  assert.equal(cleared.status, 200);
  assert.equal(photoOf(cleared, ME), null);
  assert.equal(row('SELECT photo FROM members WHERE id = ?', ME).photo, null);
});

test('a change that doesn’t name the picture leaves it as it is', async t => {
  const { post, row } = await setup(t);
  const pic = jpeg();
  await post([{ type: 'member', id: ME, name: 'Me', photo: pic }]);
  // As an app from before pictures renames.
  const renamed = await post([{ type: 'member', id: ME, name: 'Myself' }]);
  assert.equal(renamed.body.members.find(m => m.id === ME).name, 'Myself');
  assert.equal(photoOf(renamed, ME), pic);
  // Removing a person takes their picture with them, and bringing them back doesn't return it.
  assert.equal(photoOf(await post([{ type: 'member', id: ME, name: 'Myself', removed: true }]), ME), null);
  assert.equal(row('SELECT photo FROM members WHERE id = ?', ME).photo, null);
  const back = await post([{ type: 'member', id: ME, name: 'Myself', removed: false }]);
  assert.equal(photoOf(back, ME), null);
  assert.equal(back.body.members.find(m => m.id === ME).removed, false);
  // And a picture change doesn't touch removed.
  await post([{ type: 'member', id: YOU, name: 'You', removed: true }]);
  const pictured = await post([{ type: 'member', id: YOU, name: 'You', photo: pic }]);
  assert.equal(pictured.body.members.find(m => m.id === YOU).removed, true);
  // Nor does it stick: a picture sent for someone already removed (queued offline, say) isn't kept.
  assert.equal(photoOf(pictured, YOU), null);
  assert.equal(row('SELECT photo FROM members WHERE id = ?', YOU).photo, null);
});

test('someone new can arrive with a picture', async t => {
  const { post } = await setup(t);
  const pic = jpeg(), id = 'n'.repeat(22);
  const res = await post([{ type: 'member', id, name: 'New', photo: pic }]);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.members.find(m => m.id === id), { id, name: 'New', removed: false, photo: pic });
});

test('a picture that is too big is turned away, and nothing is written', async t => {
  const { post, call } = await setup(t);
  const most = jpeg(9000), over = jpeg(9003);
  assert.equal(most.length, 12000);
  assert.equal(over.length, 12004);
  const before = (await call('GET', `/api/g/${ID}`)).body.group.version;
  const res = await post([{ type: 'member', id: YOU, name: 'Renamed' }, { type: 'member', id: ME, name: 'Me', photo: over }]);
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { error: 'Bad photo' });
  const after = (await call('GET', `/api/g/${ID}`)).body;
  assert.equal(after.group.version, before);
  assert.equal(after.members.find(m => m.id === YOU).name, 'You');
  assert.equal(photoOf({ body: after }, ME), null);
  assert.equal((await post([{ type: 'member', id: ME, name: 'Me', photo: most }])).status, 200);
});

test('only base64 of a JPEG is taken as a picture', async t => {
  const { post, call } = await setup(t);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(200)]).toString('base64');
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>').toString('base64');
  const good = jpeg();
  const bad = [png, svg, '', 'data:image/jpeg;base64,' + good, good.slice(0, -2), good + '"><script>', good.replace('A', '-'), ' ' + good + '   ', 7, true, {}, [good], undefined];
  for (const photo of bad) {
    const res = await post([{ type: 'member', id: ME, name: 'Me', photo }]);
    // JSON drops a field that is undefined, so that one is an ordinary rename.
    assert.equal(res.status, photo === undefined ? 200 : 400, JSON.stringify(photo));
    if (photo !== undefined) assert.equal(res.body.error, 'Bad photo');
  }
  assert.equal(photoOf(await call('GET', `/api/g/${ID}`), ME), null);
});

test('requests from before pictures work as they did', async t => {
  const { post, call, row } = await setup(t);
  const other = 'o'.repeat(22), them = 't'.repeat(22);
  const made = await post([{ type: 'group', name: 'Flat', currency: 'AUD' }, { type: 'member', id: them, name: 'Them' }], undefined, other);
  assert.equal(made.status, 200);
  assert.deepEqual(made.body.members, [{ id: them, name: 'Them', removed: false, photo: null }]);
  assert.equal(row('SELECT photo FROM members WHERE id = ?', them).photo, null);
  const renamed = await post([{ type: 'member', id: them, name: 'They' }], 1, other);
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.delta, true);
  assert.deepEqual(renamed.body.members, [{ id: them, name: 'They', removed: false, photo: null }]);
  const gone = await post([{ type: 'member', id: them, name: 'They', removed: true }], undefined, other);
  assert.deepEqual(gone.body.members, [{ id: them, name: 'They', removed: true, photo: null }]);
  // A picture can't be put on someone in another group by naming their id.
  const stray = await post([{ type: 'member', id: them, name: 'X', photo: jpeg() }]);
  assert.equal(stray.status, 200);
  assert.deepEqual((await call('GET', `/api/g/${other}`)).body.members, [{ id: them, name: 'They', removed: true, photo: null }]);
});

// ---- pictures a phone already holds

// The tags are worked out by the app's own code, so the two can't drift apart.
const L = require('../web/lib.js');
const tags = (...pairs) => L.photoTags(new Map(pairs));
const member = (res, id) => res.body.members.find(m => m.id === id);

test('a request that names no pictures gets them all, as it always did', async t => {
  const { post, call } = await setup(t);
  const pic = jpeg();
  const set = await post([{ type: 'member', id: ME, name: 'Me', photo: pic }], 1);
  const whole = [{ id: ME, name: 'Me', removed: false, photo: pic }, { id: YOU, name: 'You', removed: false, photo: null }];
  assert.deepEqual(set.body.members, whole);
  assert.deepEqual((await call('GET', `/api/g/${ID}`)).body.members, whole);
  assert.deepEqual((await call('GET', `/api/g/${ID}?since=1`)).body.members, whole);
  assert.deepEqual((await post([expense(E2)], 2)).body.members, whole);
  assert.deepEqual((await post([expense(E2)])).body.members, whole);
});

test('a picture the phone holds is left out, on a poll and on a write', async t => {
  const { post, call } = await setup(t);
  const pic = jpeg(), other = jpeg(300, 2);
  const v = (await post([{ type: 'member', id: ME, name: 'Me', photo: pic }, { type: 'member', id: YOU, name: 'You', photo: other }])).body.group.version;
  const held = { id: ME, name: 'Me', removed: false, photoHeld: true };
  // Holding one of the two: only the other is sent.
  const poll = await call('GET', `/api/g/${ID}?since=1&have=${tags([ME, pic])}`);
  assert.equal(poll.status, 200);
  assert.deepEqual(poll.body.members, [held, { id: YOU, name: 'You', removed: false, photo: other }]);
  assert.equal(JSON.stringify(poll.body).includes(pic), false);
  // Holding both, and with nothing new: still a 304.
  const both = tags([ME, pic], [YOU, other]);
  assert.equal((await call('GET', `/api/g/${ID}?since=${v}&have=${both}`, { headers: { 'If-None-Match': `"${v}"` } })).status, 304);
  const wrote = await call('POST', `/api/g/${ID}/ops`, { body: { ops: [expense(E2)], since: v, have: both } });
  assert.equal(wrote.status, 200);
  assert.deepEqual(wrote.body.members, [held, { id: YOU, name: 'You', removed: false, photoHeld: true }]);
  // A picture sent in the same request is held too, once it's saved.
  const next = jpeg(300, 3);
  const swapped = await call('POST', `/api/g/${ID}/ops`, { body: { ops: [{ type: 'member', id: ME, name: 'Me', photo: next }], since: v + 1, have: tags([ME, next]) } });
  assert.deepEqual(swapped.body.members, [held, { id: YOU, name: 'You', removed: false, photo: other }]);
});

test('a picture changed on another phone is sent, whatever the phone held', async t => {
  const { post, call } = await setup(t);
  const old = jpeg(), now = jpeg(300, 2);
  await post([{ type: 'member', id: ME, name: 'Me', photo: old }]);
  await post([{ type: 'member', id: ME, name: 'Me', photo: now }]);
  const poll = await call('GET', `/api/g/${ID}?since=2&have=${tags([ME, old])}`);
  assert.deepEqual(member(poll, ME), { id: ME, name: 'Me', removed: false, photo: now });
  // The same picture on someone else is not the same tag.
  await post([{ type: 'member', id: YOU, name: 'You', photo: old }]);
  const mixed = await call('GET', `/api/g/${ID}?since=3&have=${tags([ME, old])}`);
  assert.equal(member(mixed, ME).photo, now);
  assert.equal(member(mixed, YOU).photo, old);
});

test('a picture taken away comes back as null, never as held', async t => {
  const { post, call } = await setup(t);
  const pic = jpeg();
  await post([{ type: 'member', id: ME, name: 'Me', photo: pic }, { type: 'member', id: YOU, name: 'You', photo: pic }]);
  const have = tags([ME, pic], [YOU, pic]);
  await post([{ type: 'member', id: ME, name: 'Me', photo: null }]);
  const cleared = await call('GET', `/api/g/${ID}?since=2&have=${have}`);
  assert.deepEqual(member(cleared, ME), { id: ME, name: 'Me', removed: false, photo: null });
  assert.equal(member(cleared, YOU).photoHeld, true);
  // Removing someone takes their picture, and the phone that held it is told.
  const gone = await call('POST', `/api/g/${ID}/ops`, { body: { ops: [{ type: 'member', id: YOU, name: 'You', removed: true }], since: 3, have } });
  assert.deepEqual(member(gone, YOU), { id: YOU, name: 'You', removed: true, photo: null });
  // And a queued picture for them still can't put it back.
  const late = await call('POST', `/api/g/${ID}/ops`, { body: { ops: [{ type: 'member', id: YOU, name: 'You', photo: pic }], since: 4, have } });
  assert.deepEqual(member(late, YOU), { id: YOU, name: 'You', removed: true, photo: null });
});

test('tags that make no sense are ignored, and every picture is sent', async t => {
  const { post, call } = await setup(t);
  const pic = jpeg();
  await post([{ type: 'member', id: ME, name: 'Me', photo: pic }]);
  const good = tags([ME, pic]);
  for (const have of ['', 'x', good.toUpperCase(), good + '.', good + ',' + good, Array(102).join(good + '.') + good]) {
    const poll = await call('GET', `/api/g/${ID}?since=1&have=${encodeURIComponent(have)}`);
    assert.equal(photoOf(poll, ME), pic, have.slice(0, 40));
  }
  for (const have of [null, 7, [good], { [ME]: good }, true]) {
    const res = await call('POST', `/api/g/${ID}/ops`, { body: { ops: [{ type: 'member', id: YOU, name: 'You' }], since: 2, have } });
    assert.equal(res.status, 200);
    assert.equal(photoOf(res, ME), pic, JSON.stringify(have));
  }
  // Without `since` it works the same: the tags alone decide.
  assert.equal(member(await call('GET', `/api/g/${ID}?have=${good}`), ME).photoHeld, true);
});

test('the app puts back the pictures the server left out, and takes the rest as sent', async t => {
  const { post, call } = await setup(t);
  const mine = jpeg(), yours = jpeg(300, 2), newer = jpeg(300, 3);
  await post([{ type: 'member', id: ME, name: 'Me', photo: mine }, { type: 'member', id: YOU, name: 'You', photo: yours }]);
  // What the phone holds, then a change from another phone.
  const local = (await call('GET', `/api/g/${ID}`)).body.members;
  const held = L.photosHeld(local);
  await post([{ type: 'member', id: YOU, name: 'You', photo: newer }]);
  const poll = await call('GET', `/api/g/${ID}?since=2&have=${L.photoTags(held)}`);
  assert.equal(member(poll, ME).photoHeld, true);
  const merged = L.withPhotos(poll.body.members, held);
  assert.equal(merged.lost, false);
  assert.deepEqual(merged.members, [{ id: ME, name: 'Me', removed: false, photo: mine }, { id: YOU, name: 'You', removed: false, photo: newer }]);
  // The merged copy is just what a phone that asked for everything has.
  assert.deepEqual(merged.members, (await call('GET', `/api/g/${ID}`)).body.members);
});

test('an error report from the app is kept once, blanked, and counted', async () => {
  const { env, worker } = { env: { DB: fakeD1() }, worker: await load() };
  const send = body => worker.fetch(new Request('https://x.test/api/oops', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(body) }), env);
  const r = await send({ message: "TypeError: x is undefined for sam@example.com 0412345678", stack: 'at draw (https://x.test/g/abcdefghij0123456789AB?x=1:10:5)', place: '/g/abcdefghij0123456789AB', platform: 'a', version: '1.2.3' });
  assert.equal(r.status, 204);
  await send({ message: 'TypeError: Failed to fetch' });
  await send('not json');
  const rows = env.DB.raw.prepare('SELECT * FROM oops').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].message, 'TypeError: x is undefined for ~@~ #');
  assert.equal(rows[0].place, '/g/~');
  assert.equal(rows[0].stack, 'at draw (/g/~:10:5)');
  assert.deepEqual([rows[0].side, rows[0].platform, rows[0].version, rows[0].count], ['app', 'android', '1.2.3', 1]);
});
