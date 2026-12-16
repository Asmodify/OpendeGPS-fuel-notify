// Автомат шалгалт: the nightly fuel check. After 01:00 local it looks at the day before for every
// truck, and after 09:00 judges that day again with the morning's readings (a night silence that
// crosses midnight has ended by then; engine.runAutoCheckIfDue). It raises an `auto_check` alert
// for each case the live detector cannot see on its own. Plain rules, no outside service, nothing hidden: a case that may be harmless
// still shows, with a tag, and a person decides.
//
//   gap        13  the level after a GPS silence of 45 min or more is lower than the truck's own
//                  norm allows for the km it covered (odometer, else 1.3 x the straight line) plus
//                  at most 3 idle hours, x 1.25. (Until 2026-12-03 a silence after which the truck
//                  turned up 1 km away was allowed 100 L an hour: 311 L over 124 km in 3 h passed.)
//   room        1  a receipt bigger than the free room in the tank at that time
//   sensor     15  the fuel sensor gave no valid reading on most of a day's driving, 2 days or
//                  more running: the days, the km and the receipt litres of that time
//   balance     9  the day's fuel: level at the start + refuels - level at the end, against the
//                  most the day's driving and idling could burn (hard case), and against the
//                  truck's own learned norm (litres a km + litres an idle hour, fitted on its own
//                  past clean days, so a border-queue shuttle and a long-route truck each get a
//                  fair figure): a softer "higher than its norm" case with the litres over it
//   transfer   11  one truck's level fell while another's rose, at the same place and time
//   afterfill  21  a drop within 2 h after a refuel (fuel filled, then taken off into cans)
//   sensor     15+ a dead or stuck sensor (flat while driving 100 km+): receipts against the km
//                  (receipt litres beyond km x norm and a full tank are litres to explain)
//   nightly    25  the tracker goes silent at night and the tank is lower each morning: 2 nights
//                  or more in a week, 25 L or more in all (a slow siphon under 25 L a night)
//
// No "heating" tag: a drop is a drop (the user, 2026-11-05: winter, the sun does not swell the
// fuel; a cold night's shrink is already allowed for by meter.js THERMAL).
//
// The functions here are pure (rows in, cases out); engine.runAutoCheck feeds them and stores
// the cases. Texts are in Mongolian: the user-facing name is "Автомат шалгалт".
import { meterCheck, BURN } from './meter.js';
import { litersAt } from './ledger.js';

const MIN = 60e3;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
export const GAP_MIN_MS = 45 * MIN; // (was 2 h: drops in 1-2 h silences slipped past both checks)
const GAP_MIN_L = 25; // the smallest unexplained fall across a silence worth a case
const GAP_IDLE_MAX_H = 3; // idle hours a silence may be allowed for at most (engine state unknown)
const GAP_DRIVE_KMH = 50;
const WIND = 1.3; // road km per straight-line km when no odometer covers the silence
export const FALLBACK_PER_KM = 0.9; // L/km while a truck has no learned norm (long route ~0.8)
const OVER_NORM = 1.25; // what a truck may burn over its own norm before the litres are a case
const STUCK_MIN_KM = 100; // a day this far with a flat level = a stuck sensor
const NIGHT_MIN_L = 8; // a night's fall beyond its allowance that counts towards rule 25
const NIGHT_SUM_L = 25;
const NIGHT_GAP_MS = 3 * HOUR;
const SETTLE = 10 * MIN;
const MOVE_KMH = 3;
const SENSOR_BAD_SHARE = 0.5; // half or more of the readings while driving had no valid level
const SENSOR_MIN_KM = 30;
const TRANSFER_MS = 45 * MIN;
const TRANSFER_M = 300;
const AFTERFILL_MS = 2 * HOUR;
const BALANCE_MIN_L = 30; // the smallest daily excess worth a case (tank tables read within a few %)
const USUAL_FACTOR = 1.25; // "higher than usual": 25 % over the truck's own median litres a km
export const NORM_MIN_DAYS = 7; // clean past days needed before a truck's own norm is trusted
export const NORM_KEEP_DAYS = 40;
const NORM_PER_KM = [0.15, 3]; // L/km a fit may land on (a shuttle in queues ~1.9, long route ~0.8)
const NORM_PER_IDLE_H = [0, 15]; // L an idle hour

const round1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
const median = (xs) => {
  const s = xs.filter(Number.isFinite).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const pos = (s) => Number.isFinite(s?.lat) && Number.isFinite(s?.lng) && !(s.lat === 0 && s.lng === 0);
export function distM(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371e3 * Math.asin(Math.sqrt(Math.min(1, h)));
}
/** Km driven across rows: GPS where both readings have a position (jumps over 250 km/h dropped),
 *  else speed over time; silences over 15 min are not counted. */
export function kmOf(rows) {
  let km = 0;
  for (let i = 1; i < rows.length; i++) {
    const p = rows[i - 1];
    const s = rows[i];
    const h = (s.t - p.t) / HOUR;
    if (h > 0.25) continue;
    if (pos(p) && pos(s)) {
      const d = distM(p, s) / 1000;
      if (d <= h * 250 + 0.1) { km += d; continue; }
    }
    if ((p.spd ?? 0) >= MOVE_KMH || (s.spd ?? 0) >= MOVE_KMH) km += (((p.spd ?? 0) + (s.spd ?? 0)) / 2) * h;
  }
  return km;
}
const validOf = (th) => {
  const sensorMin = Number.isFinite(th?.sensorMinValidMv) ? th.sensorMinValidMv : 100;
  const powerCut = Number.isFinite(th?.powerCutMv) ? th.powerCutMv : 5000;
  return (s) => s.f !== null && s.f !== undefined && s.f >= sensorMin && (s.pwr === null || s.pwr === undefined || s.pwr >= powerCut);
};
/** Standing readings at least SETTLE after the last moving one: the level at rest. */
function settled(rows, th) {
  const valid = validOf(th);
  const out = [];
  let lastMove = -Infinity;
  for (const s of rows) {
    if ((s.spd ?? 0) >= MOVE_KMH) { lastMove = s.t; continue; }
    if (valid(s) && s.t - lastMove >= SETTLE) out.push(s);
  }
  return out;
}
const hasTable = (cal) => !!(cal && (cal.tankLiters || (Array.isArray(cal.table) && cal.table.length >= 2)));

// ------------------------------------------------------------------ 13: lower level after a GPS gap
/** The level at rest next to `edge` (dir -1 before, +1 after): median of the nearest settled
 *  readings within 6 h, or null. */
function levelAt(st, edge, dir, cal) {
  const xs = st.filter((s) => (dir < 0 ? s.t <= edge && s.t >= edge - 6 * HOUR : s.t >= edge && s.t <= edge + 6 * HOUR));
  const pick = dir < 0 ? xs.slice(-5) : xs.slice(0, 5);
  return pick.length >= 2 ? { t: pick[dir < 0 ? pick.length - 1 : 0].t, v: litersAt(median(pick.map((s) => s.f)), cal) } : null;
}
/** Hours standing with the engine on between consecutive readings (silences over 15 min skipped). */
function idleHours(rows) {
  let ms = 0;
  for (let i = 1; i < rows.length; i++) {
    const p = rows[i - 1];
    const dt = rows[i].t - p.t;
    if (dt > 15 * MIN || (p.spd ?? 0) >= MOVE_KMH) continue;
    if (Number.isFinite(p.pwr) && p.pwr >= (p.pwr > 18000 ? 26400 : 13300)) ms += dt;
  }
  return ms / HOUR;
}
/** Km covered across one silence: the odometer when it reads sanely, else the straight line x
 *  WIND, else 0. */
export function silenceKm(p, s) {
  const dt = s.t - p.t;
  if (Number.isFinite(p.odo) && Number.isFinite(s.odo)) {
    const d = s.odo - p.odo;
    if (d >= 0 && d <= (dt / 1000) * 70 + 2000) return d / 1000;
  }
  return pos(p) && pos(s) ? (distM(p, s) / 1000) * WIND : 0;
}
/** What a truck may burn: its own norm (litres a km, litres an idle hour), else the fallback. */
export const burnRate = (norm) => ({ perKm: Math.min(norm?.perKm ?? FALLBACK_PER_KM, 3), perIdleH: norm?.perIdleH ?? BURN.idle });

/** Idle hours a silence of gapH hours that covered gapKm may be allowed for: the time not
 *  needed to drive the km at GAP_DRIVE_KMH, at most GAP_IDLE_MAX_H (engine state unknown). */
export const silentIdleHours = (gapH, gapKm) => Math.min(GAP_IDLE_MAX_H, Math.max(0, gapH - gapKm / GAP_DRIVE_KMH));
/** The litres a truck may burn over km and idle hours: its own norm (else the fallback) x
 *  OVER_NORM, plus the thermal allowance (2.5 % of the level before, at least 1 % of the tank). */
export function burnAllowL({ km, idleH, norm = null, beforeL, tankLiters = null }) {
  const rate = burnRate(norm);
  return OVER_NORM * (rate.perKm * km + rate.perIdleH * idleH) + Math.max((beforeL || 0) * 0.025, (tankLiters || 600) * 0.01);
}

/** GPS silences of GAP_MIN_MS or more inside [from, to): the level at rest before and after,
 *  against the truck's own norm for the km it covered (seen + silent) and the idle hours (seen,
 *  plus at most GAP_IDLE_MAX_H of the silence), x OVER_NORM, plus the thermal allowance. rows
 *  cover from - 7 h .. to + 7 h. */
export function gapCases({ rows, from, to, cal, th, norm = null }) {
  if (!hasTable(cal)) return [];
  const out = [];
  const st = settled(rows, th);
  const rate = burnRate(norm);
  const tank = cal?.tankLiters || 600;
  for (let i = 1; i < rows.length; i++) {
    const p = rows[i - 1];
    const s = rows[i];
    if (s.t - p.t < GAP_MIN_MS || p.t < from || p.t >= to) continue;
    const before = levelAt(st, p.t, -1, cal);
    const after = levelAt(st, s.t, 1, cal);
    if (!before || !after) continue;
    const fell = before.v - after.v;
    if (!(fell >= GAP_MIN_L)) continue;
    const seen = rows.filter((r) => (r.t >= before.t && r.t <= p.t) || (r.t >= s.t && r.t <= after.t));
    const seenKm = kmOf(rows.filter((r) => r.t >= before.t && r.t <= p.t)) + kmOf(rows.filter((r) => r.t >= s.t && r.t <= after.t));
    const gapKm = silenceKm(p, s);
    const gapH = (s.t - p.t) / HOUR;
    const idleH = idleHours(seen) + silentIdleHours(gapH, gapKm);
    const km = seenKm + gapKm;
    const allow = burnAllowL({ km, idleH, norm, beforeL: before.v, tankLiters: tank });
    const lost = fell - allow;
    if (!(lost >= GAP_MIN_L)) continue;
    const moved = pos(p) && pos(s) ? distM(p, s) : null;
    out.push({
      rule: 'gap', severity: 'critical', fromT: p.t, t: s.t, lostL: round1(lost),
      lat: s.lat ?? p.lat, lng: s.lng ?? p.lng,
      title: 'GPS тасарсны дараа түлш дутуу',
      detail: `GPS ${fmtDur(s.t - p.t)} мэдээлэлгүй байсан${moved !== null ? (moved >= 1000 ? `, тэр хооронд ${round1(moved / 1000)} км өөр газар очсон` : ', тэр хооронд хөдлөөгүй') : ''}. ` +
        `Түвшин ${round1(before.v)} л → ${round1(after.v)} л (${round1(fell)} л буурсан). ` +
        `${round1(km)} км, сул ажиллагаа ${round1(idleH)} ц: машины норм (${round1(rate.perKm * 100)} л/100км, ${round1(rate.perIdleH)} л/ц) × 1.25-аар ${round1(allow)} л хүртэл шатна. ${round1(lost)} л тайлбаргүй.`,
      facts: { gapMs: s.t - p.t, movedM: moved === null ? null : Math.round(moved), km: round1(km), gapKm: round1(gapKm), idleH: round1(idleH), before, after, allow: round1(allow), norm },
    });
  }
  return out;
}

// ------------------------------------------------------------------ 1: receipt bigger than tank room
/** Receipts (engine.receiptResults rows) whose litres exceed the free room in the tank. */
export function roomCases({ receipts, tankLiters }) {
  return receipts.filter((r) => r.nofit && Number.isFinite(r.room) && Number.isFinite(r.litres)).map((r) => {
    const over = round1(r.litres - r.room);
    return {
      rule: 'room', severity: 'critical', key: `room:${r.id}`, t: r.refuel?.t ?? r.t ?? null, fromT: null, lostL: over,
      title: 'Баримт савны багтаамжаас их',
      detail: `${r.date}${r.station ? ` (${r.station})` : ''} баримт ${round1(r.litres)} л, гэвч тэр үед саванд ${round1(r.room)} л л багтах зай байсан` +
        `${tankLiters ? ` (сав ${tankLiters} л)` : ''}. ${over} л саванд орох боломжгүй.`,
      facts: { receiptId: r.id, litres: r.litres, room: r.room, status: r.status },
    };
  });
}

// ------------------------------------------------------------------ 15: sensor dead for days
/** One day's sensor state: { km, drivingReadings, badShare, bad } (bad = most of the driving had
 *  no valid reading, and the truck drove SENSOR_MIN_KM or more). */
export function sensorDay({ rows, th, cal = null }) {
  const valid = validOf(th);
  const driving = rows.filter((s) => (s.spd ?? 0) >= MOVE_KMH);
  const km = kmOf(rows);
  const badShare = driving.length ? driving.filter((s) => !valid(s)).length / driving.length : 0;
  // stuck: valid readings that do not move while the truck drives a long way (a float jammed or
  // a probe wired to a fixed voltage: 2076УЕУ sat on 22 L for a month)
  const vals = driving.filter(valid).map((s) => s.f);
  const range = vals.length ? Math.max(...vals) - Math.min(...vals) : null;
  const tankMv = hasTable(cal) ? null : 10000;
  const flat = vals.length >= 20 && km >= STUCK_MIN_KM && range !== null &&
    (tankMv ? range <= tankMv * 0.01 : litersAt(Math.max(...vals), cal) - litersAt(Math.min(...vals), cal) <= Math.max(5, (cal?.tankLiters || 600) * 0.01));
  const dead = driving.length >= 20 && km >= SENSOR_MIN_KM && badShare >= SENSOR_BAD_SHARE;
  return { km: round1(km), drivingReadings: driving.length, badShare: round1(badShare * 100) / 100, bad: dead || flat, stuck: flat && !dead };
}
/** days: [{ day, km, bad }] oldest first, ending with the day checked; receipts of the truck. */
export function sensorCase({ days, receipts, norm = null, tankLiters = null }) {
  let n = 0;
  for (let i = days.length - 1; i >= 0 && days[i].bad; i--) n++;
  if (n < 2) return null;
  const streak = days.slice(days.length - n);
  const first = streak[0].day;
  const last = streak[streak.length - 1].day;
  const km = round1(streak.reduce((a, d) => a + (d.km || 0), 0));
  const rs = receipts.filter((r) => r.date >= first && r.date <= last);
  const litres = round1(rs.reduce((a, r) => a + (r.litres || 0), 0));
  // receipts against the km: what the km could burn (own norm x 1.25), plus one full tank that
  // may still be in it, is all the receipts can explain
  const rate = burnRate(norm);
  const expected = round1(km * rate.perKm);
  const excess = round1(litres - OVER_NORM * km * rate.perKm - (tankLiters || 600));
  const stuck = streak.some((d) => d.stuck);
  return {
    rule: 'sensor', severity: 'critical', key: `sensor:${first}`, lostL: excess >= GAP_MIN_L ? excess : null,
    title: stuck ? 'Түлшний мэдрэгч гацсан (явж байхад заалт хөдлөхгүй)' : 'Түлшний мэдрэгч олон хоног заагаагүй',
    detail: `${first} - ${last}: ${n} хоног мэдрэгч ${stuck ? 'гацсан' : 'заагаагүй'}, тэр хооронд ${km} км явсан. ` +
      `Энэ хугацааны баримт ${rs.length} ширхэг, нийт ${litres} л; ${km} км-т нормоор ${expected} л шатна.` +
      (excess >= GAP_MIN_L ? ` Нормоос × 1.25 болон нэг дүүрэн савнаас ${excess} л илүү баримт: хаашаа орсныг шалгах.` : ' Мэдрэгчгүй үед түлшийг зөвхөн баримт ба км-ээр шалгана.'),
    facts: { first, last, days: n, km, receipts: rs.length, receiptLitres: litres, expected, excess, stuck },
  };
}

// ------------------------------------------------------------------ 9: the day's fuel balance
/** The day's balance: level at rest near the day's start and end, the refuels between (litres),
 *  the km, and the burn ceiling. null when either level is missing (a dead sensor: rule 15). */
export function dayBalance({ rows, dayStart, cal, th, refuelsL = 0 }) {
  if (!hasTable(cal)) return null;
  const dayEnd = dayStart + DAY;
  const st = settled(rows, th);
  const near = (edge, dir) => {
    const xs = st.filter((s) => (dir > 0 ? s.t >= edge && s.t <= edge + 6 * HOUR : s.t <= edge && s.t >= edge - 6 * HOUR));
    const pick = dir > 0 ? xs.slice(0, 5) : xs.slice(-5);
    return pick.length >= 2 ? { t: pick[pick.length >> 1].t, v: litersAt(median(pick.map((s) => s.f)), cal) } : null;
  };
  // the level at the first / last rest of the day (the night before / after if it was driving then)
  const start = near(dayStart, 1) || near(dayStart, -1);
  const end = near(dayEnd, -1) || near(dayEnd, 1);
  if (!start || !end || end.t <= start.t) return null;
  const span = rows.filter((s) => s.t >= start.t && s.t <= end.t);
  const km = kmOf(span);
  let idleMs = 0;
  for (let i = 1; i < span.length; i++) {
    const p = span[i - 1];
    const dt = span[i].t - p.t;
    if (dt > 15 * MIN || (p.spd ?? 0) >= MOVE_KMH) continue;
    if (Number.isFinite(p.pwr) && p.pwr >= (p.pwr > 18000 ? 26400 : 13300)) idleMs += dt;
  }
  const fills = typeof refuelsL === 'function' ? refuelsL(start.t, end.t) : refuelsL;
  const used = start.v + fills - end.v;
  const ceiling = BURN.perKm * km + BURN.idle * (idleMs / HOUR);
  return { start, end, refuelsL: round1(fills), km: round1(km), idleH: round1(idleMs / HOUR), used: round1(used), ceiling: round1(ceiling), perKm: km >= 50 ? round1(used / km * 100) / 100 : null };
}
const clamp = (v, [lo, hi]) => Math.min(hi, Math.max(lo, v));
/** A truck's own norm from its past clean days [{ km, idleH, used }]: used ≈ perKm·km +
 *  perIdleH·idleH (least squares, no constant), refitted once without the worst tenth, and the
 *  spread (robust sd of what the norm leaves unexplained). null with fewer than NORM_MIN_DAYS. */
export function fitNorm(days) {
  const ok = (days || []).filter((d) => Number.isFinite(d?.km) && Number.isFinite(d?.idleH) && Number.isFinite(d?.used) && d.used >= 0 && (d.km >= 5 || d.idleH >= 1));
  if (ok.length < NORM_MIN_DAYS) return null;
  const fit = (xs) => {
    let kk = 0, kh = 0, hh = 0, ku = 0, hu = 0;
    for (const d of xs) { kk += d.km * d.km; kh += d.km * d.idleH; hh += d.idleH * d.idleH; ku += d.km * d.used; hu += d.idleH * d.used; }
    const det = kk * hh - kh * kh;
    let a, b;
    if (kk > 0 && hh > 0 && Math.abs(det) > 1e-9 * kk * hh) { a = (ku * hh - hu * kh) / det; b = (kk * hu - kh * ku) / det; }
    if (!(Number.isFinite(a) && Number.isFinite(b)) || a < NORM_PER_KM[0] || b < 0) {
      // one term only (all days alike, or the fit went negative): litres a km, idle at the fixed 6 L/h
      b = BURN.idle;
      const k = xs.reduce((s, d) => s + d.km, 0);
      a = k > 0 ? xs.reduce((s, d) => s + Math.max(0, d.used - b * d.idleH), 0) / k : NORM_PER_KM[0];
    }
    return { a: clamp(a, NORM_PER_KM), b: clamp(b, NORM_PER_IDLE_H) };
  };
  let n = fit(ok);
  const res = (m, d) => d.used - (m.a * d.km + m.b * d.idleH);
  const sorted = ok.slice().sort((x, y) => Math.abs(res(n, x)) - Math.abs(res(n, y)));
  const kept = sorted.slice(0, Math.max(NORM_MIN_DAYS, Math.ceil(sorted.length * 0.9)));
  n = fit(kept);
  const spread = 1.4826 * median(kept.map((d) => Math.abs(res(n, d))));
  return { perKm: round1(n.a * 1000) / 1000, perIdleH: round1(n.b), spread: round1(spread), days: kept.length };
}
/** A case from a day's balance: beyond the burn ceiling (proof), or over the truck's own learned
 *  norm (a softer case to look at, with the litres over it). The hard ceiling is raised to what the
 *  truck's own norm allows where that is higher (a border-queue shuttle honestly burns more a km
 *  than 1.3 L): its normal day is never called proof. usualPerKm is the older median L/km, used
 *  while no norm is learned yet. */
export function balanceCase({ bal, norm = null, usualPerKm = null, tolL = 0 }) {
  if (!bal) return null;
  const allow = Math.max(BALANCE_MIN_L, tolL);
  const expected = norm ? round1(norm.perKm * bal.km + norm.perIdleH * bal.idleH) : null;
  // the truck's own norm x 1.25 (plus twice its daily spread) is the ceiling; until it has one
  // (7 clean days), the fixed 1.3 L/km. (Until 2026-12-03 the 1.3 L/km stayed the floor even with
  // a norm, so 100-150 L on a long day passed as burnt.)
  const ceiling = norm ? round1(expected * USUAL_FACTOR + 2 * (norm.spread || 0)) : bal.ceiling;
  const overCeiling = bal.used - ceiling;
  const base = `Өглөө ${round1(bal.start.v)} л + цэнэглэлт ${bal.refuelsL} л − орой ${round1(bal.end.v)} л = ${bal.used} л зарцуулсан, ${bal.km} км явсан`;
  const normText = norm
    ? `Энэ машины өөрийн норм ${round1(norm.perKm * 100)} л/100км, сул ажиллагаа ${norm.perIdleH} л/ц (сүүлийн ${norm.days} хоногоос): өнөөдөр ${expected} л байх ёстой.`
    : '';
  if (overCeiling >= allow) {
    return {
      rule: 'balance', severity: 'critical', lostL: round1(overCeiling), fromT: bal.start.t, t: bal.end.t,
      title: 'Өдрийн түлшний тэнцэл зөрсөн',
      detail: `${base}. Шатаж болох дээд хэмжээ ${round1(ceiling)} л${norm ? ' (энэ машины норм × 1.25)' : ' (1.3 л/км, сул ажиллагаа 6 л/ц)'}. ${round1(overCeiling)} л тайлбаргүй.` +
        (norm ? ` ${normText} Нормоос ${round1(bal.used - expected)} л их.` : ''),
      facts: { ...bal, ceiling: round1(ceiling), norm, expected, overNorm: norm ? round1(bal.used - expected) : null, usualPerKm },
    };
  }
  if (norm && (bal.km >= 20 || bal.idleH >= 2)) {
    const over = round1(bal.used - expected);
    if (over >= Math.max(allow, 2 * (norm.spread || 0))) {
      return {
        rule: 'balance', severity: 'warning', lostL: null, fromT: bal.start.t, t: bal.end.t,
        title: 'Зарцуулалт нормоос их',
        detail: `${base}. ${normText} Нормоос ${over} л их. Шатаж болох дээд хэмжээнд багтсан тул нотолгоо биш: шалгах.`,
        facts: { ...bal, norm, expected, overNorm: over },
      };
    }
    return null;
  }
  if (Number.isFinite(usualPerKm) && bal.km >= 50) {
    const expected = usualPerKm * bal.km * USUAL_FACTOR;
    const over = bal.used - expected;
    if (over >= allow) {
      return {
        rule: 'balance', severity: 'warning', lostL: null, fromT: bal.start.t, t: bal.end.t,
        title: 'Зарцуулалт хэвийнээс их',
        detail: `${base} (${round1(bal.used / bal.km * 100)} л/100км). Энэ машины хэвийн ${round1(usualPerKm * 100)} л/100км. ` +
          `Хэвийнээс ${round1(bal.used - usualPerKm * bal.km)} л их. Нотолгоо биш: шалгах.`,
        facts: { ...bal, usualPerKm, overUsual: round1(bal.used - usualPerKm * bal.km) },
      };
    }
  }
  return null;
}

// ------------------------------------------------------------------ 25: tracker silent every night
/** The night after `dayStart` (18:00 .. 06:00 local): the longest silence of NIGHT_GAP_MS or
 *  more that starts in it, and the fall across it beyond the thermal and idle allowance.
 *  { day, gapH, lostL } or null when the tracker reported through the night. */
export function nightSilence({ rows, dayStart, day, cal, th }) {
  if (!hasTable(cal)) return null;
  const st = settled(rows, th);
  let best = null;
  for (let i = 1; i < rows.length; i++) {
    const p = rows[i - 1];
    const s = rows[i];
    if (s.t - p.t < NIGHT_GAP_MS || p.t < dayStart + 18 * HOUR || p.t >= dayStart + 27 * HOUR) continue;
    if (!best || s.t - p.t > best.s.t - best.p.t) best = { p, s };
  }
  if (!best) return null;
  const before = levelAt(st, best.p.t, -1, cal);
  const after = levelAt(st, best.s.t, 1, cal);
  const km = silenceKm(best.p, best.s);
  const fell = before && after ? before.v - after.v : null;
  const allow = before ? before.v * 0.025 + OVER_NORM * FALLBACK_PER_KM * km + BURN.idle * 0.5 : 0;
  return { day, from: best.p.t, gapH: round1((best.s.t - best.p.t) / HOUR), km: round1(km), lostL: fell === null ? null : round1(Math.max(0, fell - allow)) };
}
/** nights: [{ day, gapH, lostL }] of the last 7 days (oldest first). A case when 2 or more nights
 *  each lost NIGHT_MIN_L or more beyond their allowance, NIGHT_SUM_L or more in all. */
export function nightlyCase({ nights, day }) {
  const hits = nights.filter((n) => n && n.lostL >= NIGHT_MIN_L);
  const sum = round1(hits.reduce((a, n) => a + n.lostL, 0));
  if (hits.length < 2 || sum < NIGHT_SUM_L) return null;
  return {
    rule: 'nightly', severity: 'critical', key: `nightly:${hits[0].day}`, lostL: sum,
    title: 'Трекер шөнө бүр унтарч, өглөө түлш дутуу',
    detail: `Сүүлийн 7 хоногт ${hits.length} шөнө трекер ажиллахгүй болж, өглөө нь түвшин доогуур байсан: ` +
      hits.map((n) => `${n.day} (${n.gapH} ц, ${n.lostL} л)`).join(', ') + `. Нийт ${sum} л тайлбаргүй. Шөнө машин хаана, хэнтэй байсныг шалгах.`,
    facts: { nights: hits, sum, upTo: day },
  };
}

// ------------------------------------------------------------------ 11 + 21: from the day's alerts
/** alerts: views of the day's fuel_drain and refuel alerts (all trucks), each { id, imei, type,
 *  t, fromT, lat, lng, amountL, shortName }. */
export function transferCases(alerts) {
  const drains = alerts.filter((a) => a.type === 'fuel_drain' && pos(a) && a.amountL > 0);
  const fills = alerts.filter((a) => a.type === 'refuel' && pos(a) && a.amountL > 0);
  const out = [];
  for (const d of drains) {
    for (const f of fills) {
      if (f.imei === d.imei) continue;
      const dt = Math.abs((f.fromT ?? f.t) - (d.fromT ?? d.t));
      if (dt > TRANSFER_MS || distM(d, f) > TRANSFER_M) continue;
      const ratio = Math.min(d.amountL, f.amountL) / Math.max(d.amountL, f.amountL);
      if (ratio < 0.5) continue;
      out.push({
        rule: 'transfer', severity: 'critical', key: `transfer:${d.id}:${f.id}`, imei: d.imei, fromT: d.fromT ?? d.t, t: d.t, lat: d.lat, lng: d.lng, lostL: round1(d.amountL),
        title: 'Өөр машин руу түлш шилжүүлсэн байж болзошгүй',
        detail: `${d.shortName || d.imei}-ийн түлш ${round1(d.amountL)} л буурах үед ${f.shortName || f.imei}-д ${round1(f.amountL)} л нэмэгдсэн, ` +
          `${Math.round(distM(d, f))} м зайд, ${Math.round(dt / MIN)} мин зөрүүтэй.`,
        facts: { drainId: d.id, refuelId: f.id, otherImei: f.imei, distM: Math.round(distM(d, f)), dtMs: dt },
      });
    }
  }
  return out;
}
export function afterfillCases(alerts) {
  const out = [];
  const byImei = new Map();
  for (const a of alerts) {
    if (!byImei.has(a.imei)) byImei.set(a.imei, []);
    byImei.get(a.imei).push(a);
  }
  for (const list of byImei.values()) {
    const fills = list.filter((a) => a.type === 'refuel' && a.amountL > 0);
    for (const d of list.filter((a) => a.type === 'fuel_drain' && a.amountL > 0)) {
      const start = d.fromT ?? d.t;
      const f = fills.find((x) => start >= x.t && start - x.t <= AFTERFILL_MS);
      if (!f) continue;
      out.push({
        rule: 'afterfill', severity: 'critical', key: `afterfill:${d.id}`, imei: d.imei, fromT: start, t: d.t, lat: d.lat, lng: d.lng, lostL: round1(d.amountL),
        title: 'Цэнэглэсний дараахан түлш буурсан',
        detail: `${round1(f.amountL)} л цэнэглэснээс ${Math.round((start - f.t) / MIN)} мин дараа ${round1(d.amountL)} л буурсан.`,
        facts: { drainId: d.id, refuelId: f.id },
      });
    }
  }
  return out;
}

function fmtDur(ms) {
  const m = Math.round(ms / MIN);
  const h = Math.floor(m / 60);
  return h ? `${h} ц ${m % 60} мин` : `${m} мин`;
}
