// Self-test for the staff's route groups (src/routegroups.js: <DATA_DIR>/route-groups.json) and
// that the engine shows them in place of the GPS provider's groups. A throw-away database and
// made-up plates; nothing is fetched or sent.
//
//   node --no-warnings tools/routegroups-selftest.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db.js';
import { Engine } from '../src/engine.js';
import { ROUTE_GROUPS_FILE, RouteGroups, plateOf, routeGroupIndex } from '../src/routegroups.js';

let failed = 0;
let passed = 0;
function check(name, ok, info) {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info !== undefined ? `  -- ${typeof info === 'string' ? info : JSON.stringify(info)}` : ''}`);
}

const LIST = {
  groups: {
    'Ханги': ['0001ААА', '0002ААА'],
    'MTL': ['0003ААА', ' 0004ааа '],
    'ЭТТ-Богино': ['0005ААА', '0001ААА'], // 0001ААА again: its first group wins
  },
  aliases: { '0009ААА': '0003ААА', '0008ААА': '7777ЯЯЯ' }, // the second points at an unlisted plate
};

// ---- matching a tracker name ----
check('plate from a name with the fuel sensor note', plateOf('0001ААА/Түлш мэдрэгчтэй/') === '0001ААА');
check('plate from a name with a space and lower case', plateOf(' 0004ааа /Түлшний мэдрэгчтэй/') === '0004ААА');
check('no plate in an IMEI-only name', plateOf('999999000000009') === null && plateOf(null) === null);
const idx = routeGroupIndex(LIST);
check('index: 5 plates and 1 alias', idx.size === 6, idx.size);
check('index: a plate listed twice keeps its first group', idx.get('0001ААА') === 'Ханги');
check('index: lower-case plate in the list is matched', idx.get('0004ААА') === 'MTL');
check('index: alias takes the group of its plate', idx.get('0009ААА') === 'MTL' && !idx.has('0008ААА'));
check('index: junk gives an empty index', routeGroupIndex(null).size === 0 && routeGroupIndex({ groups: { A: 'x' } }).size === 0);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ftw-groups-'));
const file = path.join(dir, ROUTE_GROUPS_FILE);
const write = (text) => { fs.writeFileSync(file, text); };

// ---- the file: missing, readable, changed, broken ----
{
  const seen = [];
  const rg = new RouteGroups(dir, (g) => seen.push(g));
  check('no file: the provider group is shown', rg.groupOf('0001ААА', 'Hangi Urt') === 'Hangi Urt' && rg.groupOf('0001ААА', '') === null && !rg.active);
  write('﻿' + JSON.stringify(LIST)); // with a byte order mark, as PowerShell writes it
  rg.refresh(Date.now(), true);
  check('file in place: the list decides', rg.active && rg.groupOf('0002ААА/Түлш мэдрэгчтэй/', 'Hangi Urt') === 'Ханги', seen.at(-1));
  check('file in place: an unlisted truck has no group', rg.groupOf('7777ЯЯЯ', 'Hangi Urt') === null && rg.groupOf('no plate', 'Hangi Urt') === null);
  check('file in place: reported 6 trucks in 3 groups', seen.at(-1)?.trucks === 6 && seen.at(-1)?.groups === 3 && !seen.at(-1)?.error, seen.at(-1));
  write(JSON.stringify({ groups: { 'УРТАД': ['0002ААА'] } }) + ' ');
  rg.refresh(Date.now(), true);
  check('file changed: the truck follows to its new group', rg.groupOf('0002ААА', 'x') === 'УРТАД' && rg.groupOf('0001ААА', 'x') === null);
  write('{ not json');
  rg.refresh(Date.now(), true);
  check('broken file: back to the provider group, with an error', !rg.active && rg.groupOf('0002ААА', 'Hangi Urt') === 'Hangi Urt' && /Cannot read/.test(rg.error ?? ''), rg.error);
  fs.rmSync(file);
  rg.refresh(Date.now(), true);
  check('file removed: the provider group again, no error', !rg.active && rg.error === null && rg.groupOf('0002ААА', 'Hangi Urt') === 'Hangi Urt');
}

// ---- the engine ----
const NOW = Date.UTC(2026, 11, 9, 2, 0);
const obj = (imei, name, group) => ({
  imei, name, group_name: group, dt_tracker: '2026-12-09 01:59:00', dt_server: '2026-12-09 01:59:00',
  lat: '42.77', lng: '109.9', speed: '0', params: { io239: '0', io66: '25500' },
});
const OBJS = [
  obj('999999000000001', '0001ААА /Түлш мэдрэгчтэй/', 'Hangi Bogino'),
  obj('999999000000002', '0003ААА /Түлшний мэдрэгчтэй/', 'ЭТТ урт'),
  obj('999999000000003', '0005ААА/fuel sensor/', 'ЭТТ богино'),
  obj('999999000000004', '7777ЯЯЯ', 'ЭТТ урт'),
  obj('999999000000005', '6666ЯЯЯ', ''),
];
const db = openDb(dir);
try {
  const cfg = loadConfig({ DATA_DIR: dir, NO_BACKFILL: '1' });
  cfg.excelFile = '';
  const engine = new Engine({ cfg, db, hub: null });
  await engine.loadDetector();
  const g = (e, imei) => e.recs.get(imei)?.info.group ?? null;

  engine.applyObjects(OBJS, NOW);
  check('engine, no list: provider groups as before', g(engine, '999999000000001') === 'Hangi Bogino' && g(engine, '999999000000004') === 'ЭТТ урт' && g(engine, '999999000000005') === null, engine.groups());

  write(JSON.stringify(LIST));
  engine.routeGroups.refresh(Date.now(), true);
  engine.applyObjects(OBJS, NOW + 60e3);
  check('engine, list: 0001ААА is Ханги, not "Hangi Bogino"', g(engine, '999999000000001') === 'Ханги', g(engine, '999999000000001'));
  check('engine, list: 0003ААА is MTL, not "ЭТТ урт"', g(engine, '999999000000002') === 'MTL', g(engine, '999999000000002'));
  check('engine, list: 0005ААА is ЭТТ-Богино', g(engine, '999999000000003') === 'ЭТТ-Богино', g(engine, '999999000000003'));
  check('engine, list: trucks outside the list have no group', g(engine, '999999000000004') === null && g(engine, '999999000000005') === null);
  check('engine, list: the group list holds only the staff groups', JSON.stringify([...engine.groups()].sort()) === JSON.stringify(['MTL', 'Ханги', 'ЭТТ-Богино'].sort()), engine.groups());
  check('engine, list: the dashboard truck list carries the group', engine.vehiclesView?.(NOW + 60e3)?.find?.((v) => v.imei === '999999000000001')?.group === 'Ханги');

  // a second engine on the same database: a stored provider group must not come back
  db.db.prepare("UPDATE vehicles SET group_name = 'Hangi Urt' WHERE imei = '999999000000001'").run();
  const engine2 = new Engine({ cfg, db, hub: null });
  engine2.loadVehiclesFromDb();
  check('engine, list: loaded from the database, still Ханги', g(engine2, '999999000000001') === 'Ханги', g(engine2, '999999000000001'));
} finally {
  try { db.close?.(); } catch { /* ignore */ }
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${failed ? 'FAILED' : 'OK'}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
