// Self-test for the restart replay (engine.replay): samples held after a GPS gap (waiting for the
// tracker's backlog) must not be lost when the program restarts before they are judged. A fake
// detector records in which mode each sample reached it; a throw-away database. Nothing is
// fetched or sent.
//
//   node --no-warnings tools/replay-selftest.mjs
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
const IMEI = '999999061234600';

/** A detector that remembers each sample with the engine's mode, and raises a fuel drop when the
 *  reading falls 1000 mV or more from the one before. */
function fakeDetector(seen) {
  return class {
    constructor(v, settings, emit) {
      this.v = v;
      this.emit = emit;
      this.prev = null;
    }
    push(s) {
      seen.push({ t: s.t, mode: this.engine?.recs.get(IMEI)?.mode });
      if (this.prev && this.prev.f - s.f >= 1000) {
        this.emit({ type: 'fuel_drain', severity: 'critical', t: s.t, fromT: this.prev.t, title: 'Fuel drop', detail: 'test', amountMv: this.prev.f - s.f, onLevel: true });
      }
      this.prev = s;
    }
  };
}

function rowsOf(t0, n, step, f, spd = 0) {
  // API rows: [dt_tracker, lat, lng, altitude, angle, speed, params]
  const out = [];
  for (let k = 0; k < n; k++) {
    const t = new Date(t0 + k * step);
    const d = t.toISOString().replace('T', ' ').slice(0, 19);
    out.push([d, '43.6', '105.5', '0', '0', String(spd), { io9: String(f), io239: '1', io66: '27500' }]);
  }
  return out;
}

async function makeEngine(dir, seen) {
  const cfg = loadConfig({ DATA_DIR: dir, NO_BACKFILL: '1', TIMEZONE: 'UTC' });
  cfg.excelFile = '';
  cfg.timezone = 'UTC';
  const db = openDb(dir);
  const engine = new Engine({ cfg, db, hub: null });
  await engine.loadDetector();
  const Fake = fakeDetector(seen);
  Fake.prototype.engine = engine;
  engine.DetectorClass = Fake;
  return { engine, db, cfg };
}

for (const [label, restartAfter, expectHold] of [['restart within 2 h', 30 * MIN, true], ['restart after 2 h', 3 * HOUR, false]]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ftw-replay-'));
  try {
    const seen1 = [];
    const now0 = Date.UTC(2026, 11, 10, 10, 0);
    let { engine, db } = await makeEngine(dir, seen1);
    engine.applyObjects([{
      imei: IMEI, name: '9999ТСТ/Түлшний мэдрэгчтэй/', group_name: 'Test', dt_tracker: '2026-12-10 10:00:00', dt_server: '2026-12-10 10:00:00',
      lat: '43.6', lng: '105.5', speed: '40', params: { io9: '6000', io239: '1', io66: '27500' },
    }], now0);
    let rec = engine.recs.get(IMEI);
    // driving 08:00 - 09:00 at 6000 mV, then nothing until 09:40, then 09:40 - 10:00 at 4000 mV
    engine.ingest(rec, rowsOf(now0 - 2 * HOUR, 60, MIN, 6000, 40), 'live', { now: now0 - HOUR + MIN, allowHold: true });
    const judgedT = rec.detT;
    engine.ingest(rec, rowsOf(now0 - 20 * MIN, 20, MIN, 4000, 0), 'live', { now: now0, allowHold: true, backlog: true });
    check(`${label}: the samples after the gap are held, not judged`, !!rec.hold && rec.detT === judgedT && seen1.length === 60, { hold: rec.hold, n: seen1.length });
    check(`${label}: the judged-up-to time is saved`, db.getSetting(`pushed:${IMEI}`, null) === judgedT);
    db.close();

    // restart
    const seen2 = [];
    ({ engine, db } = await makeEngine(dir, seen2));
    engine.loadVehiclesFromDb();
    const now1 = now0 + restartAfter;
    engine.replay(now1);
    rec = engine.recs.get(IMEI);
    const replayed = seen2.filter((s) => s.mode === 'replay');
    const back = seen2.filter((s) => s.mode === 'backfill');
    check(`${label}: only the judged samples are replayed`, replayed.length === 60 && replayed.every((s) => s.t <= judgedT), replayed.length);
    if (expectHold) {
      check(`${label}: the held samples are held again`, !!rec.hold && rec.hold.from === judgedT && back.length === 0, rec.hold);
      // the backlog is over: the next poll judges them (live)
      engine.ingest(rec, [], 'live', { now: now1 + 21 * MIN, allowHold: true, backlog: false });
      const live = seen2.filter((s) => s.mode === 'live');
      check(`${label}: judged on the next poll after the hold`, !rec.hold && live.length === 20, live.length);
    } else {
      check(`${label}: the held samples are judged in backfill mode`, !rec.hold && back.length === 20, back.length);
    }
    const drains = engine.queryAlerts({ types: ['fuel_drain'], limit: 10 });
    check(`${label}: the 2000 mV drop in them is stored`, drains.length === 1 && drains[0].imei === IMEI, drains.length);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// keepHours under 30 days would make every clean-up fail (the database keeps a month of data)
{
  const f = path.join(os.tmpdir(), `ftw-keephours-${process.pid}.json`);
  fs.writeFileSync(f, '{"keepHours": 24}');
  try {
    check('config: keepHours is at least 720', loadConfig({ CONFIG: f }).keepHours === 720 && loadConfig({}).keepHours >= 720);
  } finally {
    fs.rmSync(f, { force: true });
  }
}

console.log(`\n${failed ? 'FAILED' : 'OK'}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
