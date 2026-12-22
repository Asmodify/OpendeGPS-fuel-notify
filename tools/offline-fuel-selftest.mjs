// Self-test for the fuel check across a tracker silence (engine.checkOutageFuel): the litres a
// silence may explain follow the Автомат шалгалт gap rule (km x the truck's norm + at most 3 idle
// hours), and such alerts are kept like the fuel ledger. A throw-away database; nothing is
// fetched or sent.
//
//   node --no-warnings tools/offline-fuel-selftest.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db.js';
import { Engine } from '../src/engine.js';

let failed = 0;
let passed = 0;
function check(name, ok, info) {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info !== undefined ? `  -- ${typeof info === 'string' ? info : JSON.stringify(info)}` : ''}`);
}

const MIN = 60e3;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const IMEI = '999999061234700';
const mv = (l) => l * 20; // 500 L tank, 20 mV a litre

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ftw-offline-'));
const db = openDb(dir);
try {
  const cfg = loadConfig({ DATA_DIR: dir, NO_BACKFILL: '1' });
  cfg.excelFile = '';
  cfg.calibrations = { [IMEI]: { tankLiters: 500, table: [[0, 0], [10000, 500]] } };
  const engine = new Engine({ cfg, db, hub: null });
  await engine.loadDetector();
  const now = Date.now();
  engine.applyObjects([{
    imei: IMEI, name: '7777ТСТ/Түлшний мэдрэгчтэй/', group_name: 'Test', dt_tracker: new Date(now).toISOString().slice(0, 19).replace('T', ' '),
    dt_server: new Date(now).toISOString().slice(0, 19).replace('T', ' '), lat: '43.6', lng: '105.5', speed: '0', params: { io9: '6000', io239: '0', io66: '25500' },
  }], now);
  const rec = engine.recs.get(IMEI);
  /** A 10 h silence starting 400 L at (43.6, 105.5); back `dLat` degrees north with `afterL`. */
  const silence = (n, dLat, afterL) => {
    const from = now - (n + 1) * DAY;
    const o = { from, mv: mv(400), lat: 43.6, lng: 105.5, odoKm: null, moving: false, engineOff: false, alerted: true };
    Object.assign(rec.info, { lastSeen: from + 10 * HOUR, lat: 43.6 + dLat, lng: 105.5, speed: 0, fuelRaw: mv(afterL), odometerKm: null });
    engine.checkOutageFuel(rec, o, true);
    return engine.queryAlerts({ types: ['offline'], limit: 50 }).find((a) => a.fromT === from || a.from_t === from || a.key === `${IMEI}:offline_fuel:${from}`);
  };
  // 30 km away after 10 h, 200 L lower: 30 km x 1.3 x 0.9 L + 3 h x 6 L, x 1.25, + 10 L thermal ~ 76 L
  const a = silence(1, 0.27, 200);
  check('10 h silence, moved 30 km, 200 L lower -> alerted (was allowed ~470 L before)', !!a && a.severity === 'critical', a && a.title);
  const b = silence(2, 0.27, 340);
  check('10 h silence, moved 30 km, 60 L lower -> within what it may burn', !b, b && b.title);
  const c = silence(3, 3.6, 50);
  check('10 h silence, moved 400 km, 350 L lower -> burnt on the road, no alert', !c, c && c.title);

  // kept like the ledger: not pruned, cannot be deleted
  engine.raiseAlert({ imei: IMEI, name: 'x', type: 'offline', severity: 'critical', t: now - 200 * DAY, title: 'Tracker stopped reporting', detail: 'x' }, 'backfill');
  db.prune(now - 400 * DAY, now + DAY);
  const left = engine.queryAlerts({ types: ['offline'], limit: 50 });
  check('pruning keeps the fuel-while-offline alert, removes the plain offline one', left.length === 1 && left[0].title !== 'Tracker stopped reporting', left.map((x) => x.title));
  let refused = false;
  try {
    db.db.exec("DELETE FROM alerts WHERE type = 'offline'");
  } catch {
    refused = true;
  }
  check('a fuel-while-offline alert cannot be deleted', refused);
} finally {
  db.close?.();
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${failed ? 'FAILED' : 'OK'}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
