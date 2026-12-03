// Checks the 2026-12-03 rules on cases shaped like the real ones (node scripts/check-theft-rules.mjs).
// Nothing here talks to the GPS server or the live database.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gapCases, sensorDay, sensorCase, nightlyCase, balanceCase } from '../src/autocheck.js';
import { VehicleDetector } from '../src/detector.js';

const MIN = 60e3;
const HOUR = 60 * MIN;
const cal = { emptyMv: 0, fullMv: 10000, tankLiters: 600 };
const mv = (l) => (l / 600) * 10000;
const t0 = Date.parse('2026-11-27T00:00:00Z');
const pwrOff = 24000;
let ok = 0;
const pass = (name) => { ok++; console.log('ok', name); };

/** standing readings every 5 min from t for h hours at `l` litres, at (lat, lng), odo metres */
function stand(t, h, l, lat, lng, odo) {
  const out = [];
  for (let k = 0; k <= h * 12; k++) out.push({ t: t + k * 5 * MIN, f: mv(l), spd: 0, pwr: pwrOff, lat, lng, odo });
  return out;
}

// 1. 2671УЕУ 11-27: silent 3 h 9 min, 124 km on the odometer, 475 L -> 164 L
{
  const rows = [...stand(t0 + 6 * HOUR, 2, 475, 43.6, 105.5, 1_000_000), ...stand(t0 + 11 * HOUR + 9 * MIN, 2, 164, 43.2, 106.6, 1_124_000)];
  const cs = gapCases({ rows, from: t0, to: t0 + 24 * HOUR, cal, th: {}, norm: { perKm: 0.8, perIdleH: 5, spread: 15, days: 20 } });
  assert.equal(cs.length, 1);
  assert.ok(cs[0].lostL > 150, `lost ${cs[0].lostL}`);
  pass(`gap 311 L over 124 km is a case (${cs[0].lostL} L unexplained)`);
}
// 2. an honest trip in a silence: 151 km, 121 L at 0.8 L/km -> no case
{
  const rows = [...stand(t0 + 6 * HOUR, 2, 400, 43.6, 105.5, 2_000_000), ...stand(t0 + 12 * HOUR, 2, 279, 43.1, 107.0, 2_151_000)];
  const cs = gapCases({ rows, from: t0, to: t0 + 24 * HOUR, cal, th: {}, norm: { perKm: 0.8, perIdleH: 5, spread: 15, days: 20 } });
  assert.equal(cs.length, 0);
  pass('honest 151 km trip in a silence is not a case');
}
// 3. 4833ӨМҮ 12-02: 2 h silence, 1 km, 200 L -> 130 L
{
  const rows = [...stand(t0 + 6 * HOUR, 2, 200, 43.6, 105.5, 3_000_000), ...stand(t0 + 10 * HOUR + 5 * MIN, 2, 130, 43.605, 105.505, 3_001_000)];
  const cs = gapCases({ rows, from: t0, to: t0 + 24 * HOUR, cal, th: {}, norm: null });
  assert.equal(cs.length, 1);
  pass(`70 L in a 2 h silence at the same place is a case (${cs[0].lostL} L)`);
}
// 4. a 50 min silence with a 40 L fall at a stop (was invisible: silences under 2 h were skipped)
{
  const rows = [...stand(t0 + 6 * HOUR, 2, 300, 43.6, 105.5, 4_000_000), ...stand(t0 + 8 * HOUR + 50 * MIN, 2, 260, 43.6, 105.5, 4_000_000)];
  const cs = gapCases({ rows, from: t0, to: t0 + 24 * HOUR, cal, th: {}, norm: null });
  assert.equal(cs.length, 1);
  pass('40 L in a 50 min silence is a case');
}
// 5. stuck sensor: 22 L while driving 300 km
{
  const rows = [];
  for (let k = 0; k < 240; k++) rows.push({ t: t0 + k * 5 * MIN, f: mv(22), spd: 60, pwr: 27000, lat: 43 + k * 0.01, lng: 105, odo: null });
  const d = sensorDay({ rows, th: {}, cal });
  assert.equal(d.bad, true);
  assert.equal(d.stuck, true);
  const c = sensorCase({ days: [{ day: '2026-10-22', ...d }, { day: '2026-10-23', ...d }], receipts: [{ date: '2026-10-22', litres: 550 }, { date: '2026-10-23', litres: 550 }], norm: { perKm: 0.8, perIdleH: 5 }, tankLiters: 600 });
  assert.ok(c && c.facts.stuck);
  pass(`stuck sensor seen; receipts vs km: ${c.facts.receiptLitres} L of receipts for ${c.facts.km} km (excess ${c.facts.excess} L)`);
}
// 6. tracker silent at night, tank lower each morning
{
  const c = nightlyCase({ day: '2026-12-02', nights: [{ day: '2026-11-29', gapH: 6.6, lostL: 14 }, { day: '2026-11-30', gapH: 14.3, lostL: 0 }, { day: '2026-12-01', gapH: 13.4, lostL: 12 }] });
  assert.ok(c && c.lostL === 26);
  assert.equal(nightlyCase({ day: '2026-12-02', nights: [{ day: '2026-12-01', gapH: 13, lostL: 30 }] }), null);
  pass('two silent nights with 26 L lower in the morning is a case; one night is not');
}
// 7. daily balance: 400 km on a 0.8 L/km truck using 480 L (150 L over its norm) was under the 1.3 L/km floor
{
  const bal = { start: { t: t0, v: 500 }, end: { t: t0 + 20 * HOUR, v: 20 }, refuelsL: 0, km: 400, idleH: 2, used: 480, ceiling: 1.3 * 400 + 12, perKm: 1.05 };
  const c = balanceCase({ bal, norm: { perKm: 0.8, perIdleH: 5, spread: 10, days: 20 }, tolL: 30 });
  assert.ok(c && c.severity === 'critical', JSON.stringify(c));
  pass(`480 L for 400 km on a 0.8 L/km truck is now a case with litres (${c.lostL} L)`);
}

// 8. verdicts: a false alarm needs a reason, "gave it to another truck" becomes Шилжүүлсэн, 30 L+ needs a second person
{
  const { Store } = await import('../src/db.js');
  const { Engine } = await import('../src/engine.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw-check-'));
  const db = new Store(dir);
  const engine = new Engine({ cfg: { thresholds: {}, defaultCalibration: cal, calibrations: {}, timezone: 'Asia/Ulaanbaatar', dataDir: dir }, db, hub: null });
  const mk = (key, amountL) => {
    engine.raiseAlert({ key, imei: '1', name: 'T', type: 'auto_check', severity: 'critical', t: Date.now() - HOUR, title: 'x', detail: 'y', rule: 'gap', lostL: amountL }, 'live');
    return db.alertIdByKey(key);
  };
  const a = mk('a', 58);
  assert.throws(() => engine.reviewAlert(a, { verdict: 'false_alarm' }, 'u1'), /шалтгаан/);
  let v = engine.reviewAlert(a, { verdict: 'false_alarm', note: 'busad mahindaa ogson' }, 'u1');
  assert.equal(v.verdict, 'moved');
  const b = mk('b', 64);
  v = engine.reviewAlert(b, { verdict: 'false_alarm', reason: 'sensor' }, 'u1');
  assert.equal(v.verdict, 'unchecked');
  assert.ok(v.faPending);
  v = engine.reviewAlert(b, { verdict: 'false_alarm', reason: 'sensor' }, 'u1');
  assert.equal(v.verdict, 'unchecked', 'the same person twice is not two people');
  v = engine.reviewAlert(b, { verdict: 'false_alarm', reason: 'recovered' }, 'u2');
  assert.equal(v.verdict, 'false_alarm');
  assert.equal(v.faReason, 'Түвшин эргэж ирсэн');
  const c = mk('c', 12);
  v = engine.reviewAlert(c, { verdict: 'false_alarm', reason: 'normal_burn' }, 'u1');
  assert.equal(v.verdict, 'false_alarm');
  pass('verdicts: reason asked, given-away fuel = Шилжүүлсэн, 30 L+ waits for a second person');

  // the audit of old false alarms: moved / reopened / small one kept
  const d1 = mk('d1', 92); db.setReview(d1, 'false_alarm', 'Dahin dahin oor mashindaa ogj baigaa', Date.now(), null);
  const d2 = mk('d2', 64); db.setReview(d2, 'false_alarm', null, Date.now(), null);
  const d3 = mk('d3', 14); db.setReview(d3, 'false_alarm', null, Date.now(), null);
  const res = engine.auditFalseAlarms();
  assert.equal(engine.alertView(db.getAlert(d1)).verdict, 'moved');
  assert.equal(engine.alertView(db.getAlert(d2)).verdict, 'unchecked');
  assert.equal(engine.alertView(db.getAlert(d3)).verdict, 'false_alarm');
  assert.equal(engine.auditFalseAlarms(), null, 'runs once');
  pass(`audit: ${res.moved} moved, ${res.reopened.length} opened again, small unexplained one kept`);
  db.close?.();
  fs.rmSync(dir, { recursive: true, force: true });
}

// 9. silent stop (2076УЕУ 12-03): stops, tracker silent 21 min, 40 L gone, drives off at once
{
  const tab = [[0, 0], [420, 30], [870, 60], [1800, 120], [2270, 150], [2710, 180], [3150, 210]];
  const m = (L) => { for (let i = 1; i < tab.length; i++) if (L <= tab[i][1]) { const [a, b] = tab[i - 1], [c, d] = tab[i]; return Math.round(a + (c - a) * (L - b) / (d - b)); } };
  const c2 = { emptyMv: 0, fullMv: 8630, tankLiters: 590, table: tab };
  const run = (after, afterSettled) => {
    let sd = 7; const rnd = () => ((sd = sd * 16807 % 2147483647) / 2147483647);
    const rows = []; let t = Date.parse('2026-12-03T02:13:00Z');
    for (let k = 0; k < 60; k++) { rows.push({ t, f: m(157 + (rnd() - 0.5) * 12), spd: 30 + rnd() * 25, ign: 1, pwr: 28100, lat: 42.6725 + k * 4e-4, lng: 109.958 }); t += 10e3; }
    for (const [dt, L, sp, p] of [[0, 153.5, 6, 26300], [15e3, 153.5, 6, 26266], [60e3, 159.1, 0, 25833], [84e3, 159.1, 0, 25741]]) rows.push({ t: t + dt, f: m(L), spd: sp, ign: 1, pwr: p, lat: 42.69676, lng: 109.95348 });
    t += 84e3 + 21 * MIN + 13e3;
    if (afterSettled) { for (let k = 0; k < 15; k++) { rows.push({ t, f: m(after), spd: 0, ign: 1, pwr: 25000, lat: 42.69676, lng: 109.95348 }); t += MIN; } }
    else rows.push({ t, f: m(after), spd: 0, ign: 1, pwr: 27991, lat: 42.69676, lng: 109.95347 });
    t += 105e3;
    for (let k = 0; k < 130; k++) { rows.push({ t, f: m(after - 4 + (rnd() - 0.5) * 12), spd: 15 + rnd() * 30, ign: 1, pwr: 28050, lat: 42.6999 + k * 6e-4, lng: 109.95 - k * 3e-4 }); t += 10e3; }
    const got = [];
    const det = new VehicleDetector({ imei: '1', name: 'T', hasFuel: true }, () => ({ th: {}, cal: c2 }), (a) => { got.push(a); return got.length; }, () => {});
    for (const r of rows) det.push(r);
    return got.filter((a) => a.type === 'fuel_drain');
  };
  const hit = run(118.9, false);
  assert.equal(hit.length, 1, 'the 40 L drop across the silence is alerted');
  assert.match(hit[0].detail, /tracker sent no data for 21 min/);
  assert.equal(run(157, false).length, 0, 'no drop across the silence: no alert');
  assert.equal(run(119, true).length, 1, 'stays parked after the silence: alerted when it settles');
  pass(`silent stop: ${hit[0].detail.match(/about (\d+ L)/)[1]} across a 21 min silence is alerted on the way out; no drop, no alert`);
}

// 10. a fuel drop is alerted at once (no 5 h hold) and withdrawn if the level comes back
{
  const { Store } = await import('../src/db.js');
  const { Engine } = await import('../src/engine.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw-instant-'));
  const db = new Store(dir);
  const sent = [];
  const hub = { broadcast: (k, v) => sent.push([k, v]) };
  const engine = new Engine({ cfg: { thresholds: {}, defaultCalibration: cal, calibrations: {}, timezone: 'Asia/Ulaanbaatar', dataDir: dir }, db, hub });
  engine.raiseAlert({ key: 'i1', imei: '1', name: 'T', type: 'fuel_drain', severity: 'critical', t: Date.now(), title: 'Fuel drop while parked', detail: 'x', amountMv: 600, fromMv: 2400, toMv: 1800 }, 'live');
  const id = db.alertIdByKey('i1');
  const v = engine.alertView(db.getAlert(id));
  assert.equal(v.severity, 'critical');
  assert.equal(v.pending, false);
  assert.ok(sent.some(([k, a]) => k === 'alert' && a.id === id && a.severity === 'critical'), 'broadcast at once');
  engine.patchAlert(id, { severity: 'info', amountMv: null }, true);
  const back = engine.alertView(db.getAlert(id));
  assert.equal(back.severity, 'info');
  assert.match(back.title, /Худал|False alarm|буруу|эргэж/i);
  pass('a fuel drop is alerted at once and withdrawn as a false alarm when the level comes back');
  db.close?.();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`${ok} checks passed`);
