// Checks the 2026-12-08 night-stop rule (node scripts/check-night-stop.mjs): a tracker that goes
// quiet while the truck is parked with the engine off is not alerted; one that goes quiet while
// driving still is; a fuel drop across the night is still alerted; driving off unseen is alerted.
// Nothing here talks to the GPS server or the live database.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { loadConfig } from '../src/config.js';

const MIN = 60e3;
const HOUR = 60 * MIN;
const cal = { emptyMv: 0, fullMv: 10000, tankLiters: 600 };
const mv = (l) => Math.round((l / 600) * 10000);
let ok = 0;
const pass = (name) => { ok++; console.log('ok', name); };
const iso = (t) => new Date(t).toISOString().replace('T', ' ').slice(0, 19);

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fw-night-'));
  const db = new Store(dir);
  const base = loadConfig({ CONFIG: path.join(dir, 'none.json') });
  const engine = new Engine({ cfg: { ...base, defaultCalibration: cal, calibrations: {}, timezone: 'Asia/Ulaanbaatar', dataDir: dir }, db, hub: null });
  engine.historyReady = true;
  const close = () => { db.close?.(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { db, engine, close };
}
const T0 = Date.parse('2026-12-07T14:00:00Z'); // 22:00 local

function run(lastReport, backAt, backOpts = {}, extra = () => {}) {
  const { db, engine, close } = setup();
  // the engine's own parameter names
  const c = engine.cfg;
  const p = (now, seen, o) => engine.applyObjects([{ imei: '1', name: 'T1', dt_tracker: iso(seen), dt_server: iso(seen), lat: o.lat ?? 43.6, lng: o.lng ?? 105.5, speed: o.spd ?? 0,
    params: { [c.ignitionParam]: o.ign, [c.powerParam]: o.pwr, [c.fuelParam]: mv(o.l ?? 400) } }], now);
  engine.startedAt = T0 - HOUR;
  p(T0 - 5 * MIN, T0 - 6 * MIN, { ...lastReport });
  p(T0, T0, { ...lastReport }); // last report
  for (let t = T0 + 30 * MIN; t < backAt; t += 30 * MIN) p(t, T0, lastReport);
  p(backAt, backAt, { ...lastReport, ...backOpts });
  extra(engine, db, p);
  const rows = db.db.prepare('SELECT type, title, severity, key FROM alerts ORDER BY id').all();
  close();
  return rows;
}

// 1. night stop: parked, ignition 0, battery voltage (not charging), silent 10 h, same fuel -> nothing
{
  const rows = run({ spd: 0, ign: 0, pwr: 24500, l: 400 }, T0 + 10 * HOUR);
  assert.deepEqual(rows, [], JSON.stringify(rows));
  pass('engine off, silent 10 h overnight, same fuel: no alert, no "back online"');
}
// 2. ignition stuck at 1 but battery switch cut (power 0) -> still a night stop
{
  const rows = run({ spd: 0, ign: 1, pwr: 0, l: 400 }, T0 + 9 * HOUR);
  assert.deepEqual(rows, []);
  pass('ignition stuck at 1 but power cut: treated as engine off, no alert');
}
// 3. went quiet while driving -> alerted after 30 min, as before
{
  const rows = run({ spd: 60, ign: 1, pwr: 27800, l: 400 }, T0 + 2 * HOUR);
  assert.ok(rows.some((r) => r.type === 'offline' && r.title === 'Tracker stopped reporting'), JSON.stringify(rows));
  assert.ok(rows.some((r) => r.type === 'back_online'));
  pass('quiet while driving: "Tracker stopped reporting" + "back online" as before');
}
// 4. stopped with the engine running (charging voltage) -> alerted after 6 h, as before
{
  const rows = run({ spd: 0, ign: 1, pwr: 27800, l: 400 }, T0 + 8 * HOUR);
  assert.ok(rows.some((r) => r.type === 'offline' && r.title === 'Tracker stopped reporting'), JSON.stringify(rows));
  pass('quiet while idling (engine on): alerted after 6 h as before');
}
// 5. night stop with 60 L gone in the morning -> fuel drop alert
{
  const rows = run({ spd: 0, ign: 0, pwr: 24500, l: 400 }, T0 + 10 * HOUR, { l: 340 });
  const drop = rows.filter((r) => r.title === 'Fuel dropped while tracker was offline');
  assert.equal(drop.length, 1, JSON.stringify(rows));
  assert.equal(drop[0].severity, 'critical');
  assert.ok(!rows.some((r) => r.title === 'Tracker stopped reporting'));
  pass('night stop with 60 L gone: "Fuel dropped while tracker was offline" (critical), nothing else');
}
// 6. silent more than 24 h with the engine off -> alerted once
{
  const rows = run({ spd: 0, ign: 0, pwr: 24500, l: 400 }, T0 + 26 * HOUR);
  assert.equal(rows.filter((r) => r.title === 'Tracker stopped reporting').length, 1, JSON.stringify(rows));
  pass('engine off but silent 26 h: alerted once at 24 h');
}
// 7. drove off unseen: first stored report after the silence is 40 km away
{
  const rows = run({ spd: 0, ign: 0, pwr: 24500, l: 400 }, T0 + 8 * HOUR, { spd: 50, ign: 1, pwr: 27800, lat: 43.95, lng: 105.5, l: 350 }, (engine, db, p) => {
    const back = T0 + 8 * HOUR;
    db.insertSamples('1', [{ t: back, f: mv(350), spd: 50, ign: 1, pwr: 27800, lat: 43.95, lng: 105.5, odo: null }]);
    p(back + 70 * MIN, back + 69 * MIN, { spd: 50, ign: 1, pwr: 27800, lat: 44.0, lng: 105.5, l: 340 });
  });
  assert.ok(rows.some((r) => r.title === 'Truck moved while tracker was off' && r.severity === 'critical'), JSON.stringify(rows));
  pass('engine off, then first report 39 km away: "Truck moved while tracker was off"');
}
// 8. backlog fills the gap (no coverage at the sleep spot, then drove): first stored report is at the spot -> nothing
{
  const rows = run({ spd: 0, ign: 0, pwr: 24500, l: 400 }, T0 + 8 * HOUR, { spd: 50, ign: 1, pwr: 27800, lat: 43.95, lng: 105.5, l: 380 }, (engine, db, p) => {
    const back = T0 + 8 * HOUR;
    db.insertSamples('1', [
      { t: back - 60 * MIN, f: mv(400), spd: 0, ign: 1, pwr: 27800, lat: 43.6, lng: 105.5, odo: null },
      { t: back, f: mv(380), spd: 50, ign: 1, pwr: 27800, lat: 43.95, lng: 105.5, odo: null },
    ]);
    p(back + 70 * MIN, back + 69 * MIN, { spd: 50, ign: 1, pwr: 27800, lat: 44.0, lng: 105.5, l: 370 });
  });
  assert.ok(!rows.some((r) => r.title === 'Truck moved while tracker was off'), JSON.stringify(rows));
  pass('drive recorded in the backlog after the stop: no "moved unseen" alert');
}
console.log(`${ok} checks passed`);
