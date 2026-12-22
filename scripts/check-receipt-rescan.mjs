// Checks the 2026-12-14 receipt changes (node scripts/check-receipt-rescan.mjs): the daily re-read
// of the receipt feed picks up receipts dated behind the cursor, marks them backfill, and their
// check is not sent back. Nothing here talks to the live server.
import assert from 'node:assert/strict';
import { OpenTeeLink } from '../src/opentee.js';

let ok = 0;
const pass = (name) => { ok++; console.log('ok', name); };
const IMEI = '352016708573589';
const now = Date.parse('2026-12-14T03:00:00Z');

// the server's feed: rows ordered by (created_at, id), cursor "createdAt|id"
const feed = [
  { id: 'aaaaaaaa-0000-0000-0000-000000000001', imei: IMEI, liters: 400, at: '2026-11-03T04:00:00.000000Z' }, // SQL import, dated back
  { id: 'aaaaaaaa-0000-0000-0000-000000000002', imei: IMEI, liters: 300, at: '2026-12-13T05:00:00.000000Z' }, // app, normal
  { id: 'aaaaaaaa-0000-0000-0000-000000000003', imei: 'unknown', liters: 200, at: '2026-11-10T05:00:00.000000Z' }, // no tracker
  { id: 'aaaaaaaa-0000-0000-0000-000000000004', imei: IMEI, liters: 350, at: '2026-11-20T04:00:00.000000Z', checked: false }, // entered late by the office
  { id: 'aaaaaaaa-0000-0000-0000-000000000005', imei: IMEI, liters: 250, at: '2026-11-21T04:00:00.000000Z', checked: true }, // import with its own check
];
const posts = [];
const fetchImpl = async (url, opts) => {
  const u = new URL(url);
  if (opts.method === 'POST') {
    posts.push(JSON.parse(opts.body));
    return { ok: true, status: 200, json: async () => ({ success: true }), text: async () => '' };
  }
  const cur = u.searchParams.get('cursor') || '';
  const [at, id] = cur ? cur.split('|') : ['2026-11-04T00:00:00Z', '']; // first pull: last 40 days
  const rows = feed.filter((r) => (cur ? r.at > at || (r.at === at && r.id > id) : r.at >= at)).sort((a, b) => (a.at + a.id).localeCompare(b.at + b.id));
  const last = rows[rows.length - 1];
  const body = { success: true, receipts: rows, cursor: last ? `${last.at}|${last.id}` : cur, more: false };
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
};
const settings = new Map();
const meta = new Map();
let checked = 0;
const engine = {
  tzOffsetMin: 480,
  recs: new Map([[IMEI, { v: { name: '1874УЕУ' } }]]),
  db: { setSetting: (k, v) => settings.set(k, v), getSetting: (k, f) => settings.get(k) ?? f },
  receiptsStored: () => settings.get('receipts') ?? [],
  checkReceipts: () => { checked++; },
  receiptResults: () => (settings.get('receipts') ?? []).map((r) => ({ ...r, status: 'short', missing: 50, refuel: { t: 0, fromT: 0, before: 100, after: 450, wentIn: 350 } })),
  ledger: null,
};
const store = { getMeta: (k) => meta.get(k), setMeta: (k, v) => meta.set(k, v), db: { prepare: () => ({ all: () => [], get: () => null, run: () => null }) } };
const link = new OpenTeeLink({ cfg: { openTee: { enabled: true, url: 'http://x', key: 'k'.repeat(32) } }, engine, db: store, fetchImpl });

// 1. the cursor already sits past 2026-12-13: the normal read alone would never see the 11-03 one
meta.set('opentee.receiptCursor', `2026-12-13T05:00:00.000000Z|${feed[1].id}`);
meta.set('opentee.receiptRescanAt', String(now - 2 * 24 * 3600e3));
await link.pullReceipts(now);
const list = engine.receiptsStored();
const back = list.find((r) => r.entryId === feed[0].id);
assert.ok(back, 'the receipt dated back is added');
assert.equal(back.backfill, true);
assert.equal(back.date, '2026-11-02'); // 18 h upload window: from the day before
assert.equal(back.dateTo, '2026-11-03');
assert.equal(meta.get('opentee.receiptCursor'), `2026-12-13T05:00:00.000000Z|${feed[1].id}`, 'the main cursor is not moved back');
assert.equal(checked, 1);
pass('the daily re-read adds a receipt dated behind the cursor, marked backfill');

// 2. the no-tracker receipt is not added and not reported by the re-read
assert.ok(!list.some((r) => r.entryId === feed[2].id));
assert.ok(!(JSON.parse(meta.get('opentee.receiptsNoTracker') || '[]')).includes(feed[2].id));
pass('a receipt of a vehicle with no tracker is left alone by the re-read');

// 3. not again within a day
const before = engine.receiptsStored().length;
await link.pullReceipts(now + 3600e3);
assert.equal(engine.receiptsStored().length, before);
pass('the re-read runs once a day');

// 4. a backfill receipt's check is not sent back (the import keeps its own check); an app one is
settings.set('receipts', [...engine.receiptsStored(), { id: `ot-${feed[1].id}`, entryId: feed[1].id, imei: IMEI, date: '2026-12-12', litres: 300 }]);
await link.pushReceiptChecks(now);
const sent = posts.flatMap((p) => p.checks.map((c) => c.id));
assert.ok(sent.includes(feed[1].id), 'the app receipt check is sent');
assert.ok(!sent.includes(feed[0].id), 'the backfill receipt check is not sent');
assert.ok(sent.includes(feed[3].id), 'a late receipt the server has no check for is sent');
assert.ok(!sent.includes(feed[4].id), 'a late receipt already checked keeps its check');
pass('the check of a re-read receipt stays here; the app receipt check is sent');

// 5. the officer looks at receipt shortfalls, also old ones from a late import; it may confirm one
//    but never call it a false alarm, and a receipt dated back is saved without a notification
{
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { Store } = await import('../src/db.js');
  const { Engine } = await import('../src/engine.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw-receipt-'));
  const db = new Store(dir);
  const cal = { emptyMv: 0, fullMv: 10000, tankLiters: 600 };
  const engine = new Engine({ cfg: { thresholds: {}, defaultCalibration: cal, calibrations: {}, timezone: 'Asia/Ulaanbaatar', dataDir: dir }, db, hub: null });
  engine.historyReady = true;
  const notified = [];
  engine.notifier = { enqueue: (v) => notified.push(v) };
  const nowMs = Date.now();
  const old = nowMs - 30 * 24 * 3600e3;
  const day = new Date(old + 8 * 3600e3).toISOString().slice(0, 10);
  // a short receipt and a no-refuel receipt, a month old (as checkReceipts makes them)
  db.setSetting('receipts', [
    { id: 'ot-s', entryId: 's', imei: IMEI, vehicle: 'T', date: day, litres: 400, addedAt: nowMs, backfill: true },
    { id: 'ot-n', entryId: 'n', imei: IMEI, vehicle: 'T', date: day, litres: 300, addedAt: nowMs, backfill: true },
  ]);
  engine.receiptResults = () => [
    { id: 'ot-s', imei: IMEI, date: day, litres: 400, status: 'short', missing: 120, room: 500, refuel: { t: old, fromT: old - 600e3, before: 100, after: 380, wentIn: 280 } },
    { id: 'ot-n', imei: IMEI, date: day, litres: 300, status: 'norefuel', missing: 300 },
  ];
  engine.checkReceipts(nowMs);
  const s1 = db.getAlert(db.alertIdByKey('receipt:ot-s'));
  const n1 = db.getAlert(db.alertIdByKey('receipt:ot-n'));
  assert.ok(s1 && n1, 'both receipt alerts saved');
  assert.equal(notified.length, 0, 'a month-old receipt is not notified');
  pass('receipts dated a month back are saved as alerts without a notification');

  const asked = [];
  engine.secondOpinionFn = async (c) => {
    asked.push(c);
    return { view: c.lostL === 300 ? 'likely_normal' : 'likely_theft', label: 'x', confidence: 90, reason: 'r', checks: [], verdict: c.lostL === 300 ? 'false_alarm' : 'confirmed', note: 'n' };
  };
  engine.officerSweepAt = 0;
  engine.db.setSetting('autocheck:officer:verdict-backfill', true);
  engine.runOfficerSweep(nowMs);
  await engine.officerChain;
  assert.equal(asked.length, 2, 'both receipt cases asked');
  assert.deepEqual(asked.map((c) => c.lostL).sort((a, b) => a - b), [120, 300]);
  const s2 = db.getAlert(s1.id);
  const n2 = db.getAlert(n1.id);
  assert.equal(s2.verdict, 'confirmed');
  assert.equal(s2.reviewed_by, 'officer');
  assert.equal(n2.verdict, null, 'the officer never clears a receipt case');
  assert.match(n2.extra, /"officer"/);
  pass('the officer judges receipt cases: confirms a short one, never clears one');

  // not asked twice
  engine.officerSweepAt = 0;
  engine.runOfficerSweep(nowMs + 2 * 3600e3);
  await engine.officerChain;
  assert.equal(asked.length, 2);
  pass('a receipt case is asked once');
  db.close?.();
  fs.rmSync(dir, { recursive: true, force: true });
}
// 6. a list row that repeats the driver's own receipt (3647УБТ 11-12 440.49 L list, 11-13 440 L app)
//    is a double: the app receipt keeps the refuel, the list row is left out, its alert closed
{
  const { matchReceipts, receiptDuplicates } = await import('../src/receipts.js');
  const app = { id: 'ot-app', imei: IMEI, vehicle: 'T', date: '2026-11-12', dateTo: '2026-11-13', litres: 440 };
  const list = { id: 'ot-list', imei: IMEI, vehicle: 'T', date: '2026-11-11', dateTo: '2026-11-12', litres: 440.49, backfill: true };
  const other = { id: 'ot-other', imei: IMEI, vehicle: 'T', date: '2026-11-20', dateTo: '2026-11-20', litres: 300, backfill: true };
  const refuel = { id: 1, imei: IMEI, t: Date.parse('2026-11-12T10:16:00Z'), fromT: Date.parse('2026-11-12T10:00:00Z'), amountL: 427 };
  const dups = receiptDuplicates([app, list, other], { refuels: [refuel], tzMin: 480 });
  assert.deepEqual([...dups.sure], [['ot-list', 'ot-app']]);
  assert.equal(dups.maybe.size, 0);
  pass('a list row that repeats an app receipt and its one refuel is a double; a different fill is not');
  // two real fills 2 days apart with about the same litres: two refuels -> not a double
  const refuel2 = { id: 2, imei: IMEI, t: Date.parse('2026-11-11T02:16:00Z'), fromT: Date.parse('2026-11-11T02:00:00Z'), amountL: 430 };
  const two = receiptDuplicates([app, list], { refuels: [refuel, refuel2], tzMin: 480 });
  assert.equal(two.sure.size, 0);
  assert.deepEqual([...two.maybe], [['ot-list', 'ot-app']]);
  pass('a second refuel in their time: not a double, kept and marked for a person');
  const none = receiptDuplicates([app, list], { refuels: [], tzMin: 480 });
  assert.equal(none.sure.size, 0);
  assert.equal(none.maybe.size, 1);
  assert.equal(receiptDuplicates([app, list]).sure.size, 0);
  pass('no refuel (or refuels unknown): not a double');
  // even without the double check, the app receipt claims the refuel first
  const res = matchReceipts([list, app], [refuel], { calFor: () => ({}), tzMin: 480, now: Date.parse('2026-12-14T00:00:00Z') });
  assert.equal(res.find((r) => r.id === 'ot-app').refuel?.id, 1);
  pass('an app receipt gets the refuel before a late-read list row');

  // an alert already raised for the list row is closed as a double, sent as recovered, not judged
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { Store } = await import('../src/db.js');
  const { Engine } = await import('../src/engine.js');
  const { toOpenTeeEvent } = await import('../src/opentee.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw-dup-'));
  const db = new Store(dir);
  const engine = new Engine({ cfg: { thresholds: {}, defaultCalibration: { emptyMv: 0, fullMv: 10000, tankLiters: 600 }, calibrations: {}, timezone: 'Asia/Ulaanbaatar', dataDir: dir }, db, hub: null });
  engine.raiseAlert({ key: 'receipt:ot-list', imei: IMEI, name: 'T', type: 'receipt_mismatch', severity: 'warning', t: Date.parse('2026-11-11T16:00:00Z'), title: 'Receipt 440 L, no refuel recorded', detail: 'x' }, 'backfill');
  db.setSetting('receipts', [{ ...app, addedAt: 1 }, { ...list, addedAt: 2 }]);
  engine.raiseAlert({ type: 'refuel', imei: IMEI, name: 'T', severity: 'info', t: Date.parse('2026-11-12T10:16:00Z'), fromT: Date.parse('2026-11-12T10:00:00Z'), amountMv: 4270, title: 'Refuel', detail: 'x', fromMv: 1000, toMv: 5270 }, 'backfill');
  engine.checkReceipts(Date.parse('2026-12-14T03:00:00Z'));
  const row = db.getAlert(db.alertIdByKey('receipt:ot-list'));
  assert.equal(row.severity, 'info');
  assert.match(row.title, /^Давхар баримт/);
  assert.equal(JSON.parse(row.extra).duplicateOf, 'ot-app');
  assert.equal(toOpenTeeEvent(row, null).status, 'recovered');
  assert.ok(!engine.receiptResults().some((r) => r.id === 'ot-list'), 'the double is left out of the receipt check');
  pass('an alert raised for a double is closed (info, recovered in Open Teever) and the double left out');

  // a second refuel turns up (two real fills): the closed alert opens again, counted, marked
  engine.raiseAlert({ type: 'refuel', imei: IMEI, name: 'T', severity: 'info', t: Date.parse('2026-11-11T02:16:00Z'), fromT: Date.parse('2026-11-11T02:00:00Z'), amountMv: 4300, title: 'Refuel', detail: 'x', fromMv: 1000, toMv: 5300 }, 'backfill');
  engine.checkReceipts(Date.parse('2026-12-14T04:00:00Z'));
  const again = db.getAlert(db.alertIdByKey('receipt:ot-list'));
  assert.notEqual(again.severity, 'info');
  assert.doesNotMatch(again.title, /Давхар баримт/);
  assert.match(again.detail, /давхардсан байж магадгүй/);
  assert.equal(JSON.parse(again.extra).maybeDuplicateOf, 'ot-app');
  assert.equal(JSON.parse(again.extra).duplicateOf, undefined);
  assert.ok(engine.receiptResults().some((r) => r.id === 'ot-list'), 'kept in the receipt check');
  pass('two refuels: the alert closed as a double opens again, counted, marked for a person');
  db.close?.();
  fs.rmSync(dir, { recursive: true, force: true });
}
// 7. the list keeps receipts by their date (90 days), not by count; a paste never fails for a full list
{
  const { pruneReceipts, receiptKept, RECEIPTS_KEEP_DAYS } = await import('../src/receipts.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { Store } = await import('../src/db.js');
  const { Engine } = await import('../src/engine.js');
  const nowMs = Date.parse('2026-12-16T03:00:00Z');
  assert.equal(RECEIPTS_KEEP_DAYS, 90);
  assert.ok(receiptKept({ date: '2026-09-18' }, nowMs) && !receiptKept({ date: '2026-09-16' }, nowMs));
  assert.ok(receiptKept({ date: '2026-09-10', dateTo: '2026-09-20' }, nowMs), 'a two-day receipt counts by its last day');
  const many = Array.from({ length: 6000 }, (_, i) => ({ id: `n${i}`, imei: IMEI, vehicle: 'T', date: '2026-12-01', litres: 100 + (i % 50) }));
  assert.equal(pruneReceipts([...many, { id: 'old', imei: IMEI, date: '2026-08-01', litres: 50 }], nowMs).length, 6000);
  pass('receipts are kept by date (90 days), not capped by count');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw-keep-'));
  const db = new Store(dir);
  const engine = new Engine({ cfg: { thresholds: {}, defaultCalibration: { emptyMv: 0, fullMv: 10000, tankLiters: 600 }, calibrations: {}, timezone: 'Asia/Ulaanbaatar', dataDir: dir }, db, hub: null });
  engine.addRec(IMEI, { name: '1874УЕУ' }, true);
  db.setSetting('receipts', [...many, { id: 'old', imei: IMEI, vehicle: 'T', date: '2026-08-01', litres: 50 }]);
  const res = engine.addReceipts({ text: '1874УЕУ\t2026-12-10\t321\n1874УЕУ\t2026-08-02\t222' }, nowMs);
  assert.equal(res.added, 1);
  assert.equal(res.skipped.length, 1);
  assert.match(res.skipped[0].reason, /older than 90 days/);
  const stored = engine.receiptsStored();
  assert.equal(stored.length, 6001);
  assert.ok(!stored.some((r) => r.id === 'old'), 'the receipt dated past 90 days left the list');
  pass('a paste onto 6000 receipts works; receipts past 90 days leave the list, an old pasted one is skipped with a reason');
  db.close?.();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`${ok} checks passed`);
