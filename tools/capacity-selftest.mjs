// Checks the per-truck tank size (calibrations.json vehicles[imei].capacityLiters):
// it is read, kept apart from the litre table, and used for "does the receipt fit".
//
//   node --no-warnings tools/capacity-selftest.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadCalibrations } from '../src/config.js';
import { matchReceipts, localMs } from '../src/receipts.js';

let failed = 0;
const check = (name, ok, info) => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? `  -- ${info}` : ''}`); };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
const file = path.join(dir, 'calibrations.json');
fs.writeFileSync(file, JSON.stringify({
  tables: { t600: [[0, 0], [10000, 600]] },
  vehicles: { A: { table: 't600', capacityLiters: 480 }, B: { table: 't600' }, C: { table: 't600', capacityLiters: 5 } },
}));
const { vehicles, error } = loadCalibrations(file);
check('file reads', !error, error);
check('capacity kept', vehicles.A.capacityLiters === 480);
check('table top stays the litre scale', vehicles.A.tankLiters === 600);
check('no capacity when not given', vehicles.B.capacityLiters === undefined);
check('silly capacity ignored', vehicles.C.capacityLiters === undefined);

// 400 L receipt, sensor 100 L -> 500 L: fits a 600 L tank, not a 480 L one
const t = localMs('2026-12-20', '10:00', 480);
const receipts = ['A', 'B'].map((imei) => ({ id: `r${imei}`, imei, vehicle: imei, date: '2026-12-20', time: '10:00', litres: 400 }));
const refuels = ['A', 'B'].map((imei, i) => ({ id: i + 1, imei, t, fromT: t, fromMv: 1666.7, toMv: 7333.3 }));
const calFor = (imei) => ({ ...vehicles[imei] });
const res = Object.fromEntries(matchReceipts(receipts, refuels, { calFor, now: t + 86_400_000 }).map((r) => [r.imei, r]));
check('480 L tank: room counted from the real size', Math.abs(res.A.room - 380) < 1, `room ${res.A.room}`);
check('480 L tank: 400 L does not fit', res.A.nofit === true);
check('no size: room from the table top', Math.abs(res.B.room - 500) < 1, `room ${res.B.room}`);
check('no size: 400 L fits', res.B.nofit === false);

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `${failed} FAILED` : 'all passed');
process.exit(failed ? 1 : 0);
