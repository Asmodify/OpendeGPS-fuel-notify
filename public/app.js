// Fuel Tank Warner — dashboard (vanilla JS, no build step).
// Consumes only the HTTP API documented in README / the interface contract.
import {
  html, raw, esc, setHTML, icon, $, $$, fmtTime, fmtFull, fmtRel, fmtDur, fmtDayHeading, dayKey,
  fmtNum, clamp, isNum, toMs, normCal, mvToPct, dMvToL, dMvToPct, fuelAmount, api, loadPref, savePref, loadView, saveView,
  debounce, downloadText, csvCell, onLoginRequired, METER_LABEL, meterConfirms,
} from './util.js';
import { FuelChart } from './chart.js';

const HOUR = 3600e3;
const SEVS = ['critical', 'warning', 'info'];
const SEV_LABEL = { critical: 'Ноцтой', warning: 'Сэрэмжлүүлэг', info: 'Мэдээлэл', good: 'Болсон' };
const SEV_ICON = { critical: 'octagon', warning: 'triangle', info: 'info', good: 'check' };
const FALLBACK_TYPES = {
  fuel_drain: { severity: 'critical', label: 'Түлш алдагдал' },
  power_cut: { severity: 'critical', label: 'Трекерийн тэжээл тасарсан' },
  sensor_lost: { severity: 'critical', label: 'Түлшний мэдрэгч ажиллахгүй' },
  low_fuel: { severity: 'warning', label: 'Түлш бага' },
  long_idle: { severity: 'warning', label: 'Удаан сул ажилласан' },
  overspeed: { severity: 'warning', label: 'Хурд хэтрүүлсэн' },
  offline: { severity: 'critical', label: 'Холболт тасарсан' },
  server_event: { severity: 'warning', label: 'GPS серверийн үйл явдал' },
  after_hours: { severity: 'warning', label: 'Ажлын бус цагт хөдөлсөн' },
  refuel: { severity: 'info', label: 'Түлш цэнэглэлт' },
  sensor_restored: { severity: 'info', label: 'Түлшний мэдрэгч сэргэсэн' },
  power_restored: { severity: 'info', label: 'Тэжээл сэргэсэн' },
  back_online: { severity: 'info', label: 'Дахин холбогдсон' },
  receipt_mismatch: { severity: 'critical', label: 'Баримт зөрсөн' },
  drive_rest_soon: { severity: 'warning', label: 'Удахгүй амрах шаардлагатай' },
  drive_no_rest: { severity: 'critical', label: 'Амралтгүй жолоодсон' },
  auto_check: { severity: 'critical', label: 'Автомат шалгалт' },
};
const TYPE_ICON = {
  fuel_drain: 'drop-down', refuel: 'drop-up', power_cut: 'bolt-off', power_restored: 'bolt', sensor_lost: 'sensor-off',
  sensor_restored: 'sensor', low_fuel: 'fuel', long_idle: 'clock', overspeed: 'gauge', offline: 'wifi-off',
  back_online: 'wifi', server_event: 'server', after_hours: 'moon', receipt_mismatch: 'sheet',
  drive_rest_soon: 'clock', drive_no_rest: 'clock', auto_check: 'evidence',
};
// Owner's verdict on a fuel drain (saved in the Excel fuel ledger)
const VERDICTS = { unchecked: 'Шалгаагүй', confirmed: 'Хулгай батлагдсан', false_alarm: 'Худал дохио', moved: 'Шилжүүлсэн' };
// why it is a false alarm (the server asks for one); fuel given away is "Шилжүүлсэн", not a false alarm
const FA_REASONS = { sensor: 'Мэдрэгчийн алдаа', recovered: 'Түвшин эргэж ирсэн', normal_burn: 'Хэвийн зарцуулалт' };
const LEDGER_TYPES = ['refuel', 'fuel_drain'];
const REVIEW_TYPES = [...LEDGER_TYPES, 'auto_check']; // cards a person marks or notes
const NOTE_MAX = 500;
const STATUS = {
  moving: { label: 'Явж байна', long: 'Одоо явж байна', order: 0 },
  idle: { label: 'Асаалттай зогссон', long: 'Хөдөлгүүр асаалттай, хөдлөхгүй зогсож байна', order: 1 },
  parked: { label: 'Зогсоолд', long: 'Зогсоолд — хөдөлгүүр унтраастай', order: 2 },
  offline: { label: 'Холбогдоогүй', long: 'Мэдээлэл ирэхгүй байна', order: 3 },
};

// Alert rule definitions (global settings form + per-vehicle overrides)
const RULES = [
  {
    group: 'Түлш', items: [
      { k: 'drainParkedMv', label: 'Зогсоолд түлш буурах', unit: 'мВ', min: 50, max: 5000, step: 10, eq: true,
        help: 'Машин зогсож байхад тогтворжсон түлшний түвшин үүнээс их буурвал ноцтой анхааруулга өгнө — масс таслуур унтраатай байгаад тэжээл орсны дараа түвшин бага байх үед ч мөн адил. Энэ нь таны савнуудад хэдэн литр болохыг хажууд нь харуулна.' },
      { k: 'drainTripMv', label: 'Аялалд тайлбаргүй алдагдал', unit: 'мВ', min: 100, max: 10000, step: 10, eq: true,
        help: 'Аялалын дараа саван дахь түлш хүлээгдэж буйгаас (хөдөлгүүрийн цаг × хэвийн зарцуулалт) үүнээс илүү бага байвал ноцтой анхааруулга өгнө.' },
      { k: 'consumptionMvPerHour', label: 'Хэвийн зарцуулалт', unit: 'мВ / цаг', min: 10, max: 5000, step: 10, eq: true, per: '/ц',
        help: 'Хөдөлгүүр ажиллах цаг тутамд түвшин хэвийн үед хэр буурдаг вэ. Аялалд хэт их зарцуулсан эсэхийг үүгээр дүгнэнэ; их зарцуулдаг машинд өөрийн аяллаас сурсан илүү их хэмжээ зөвшөөрөгдөнө, хэзээ ч бага биш. Ердийн ачааны машин ойролцоогоор 400–600.' },
      { k: 'refuelMv', label: 'Цэнэглэлт гэж тооцох доод хэмжээ', unit: 'мВ', min: 50, max: 5000, step: 10, eq: true,
        help: 'Тогтворжсон түвшин үүнээс их өсвөл түлш цэнэглэлт гэж бүртгэнэ (зөвхөн мэдээлэл).' },
      { k: 'lowFuelPct', label: 'Түлш багын сэрэмжлүүлэг', unit: '% (савны)', min: 0, max: 100, step: 1,
        help: 'Сав үүнээс хоосон болбол сэрэмжлүүлнэ.' },
    ],
  },
  {
    group: 'Мэдрэгч ба трекерийн тэжээл', items: [
      { k: 'sensorMinValidMv', label: 'Түлшний мэдрэгч ажиллахгүй гэж тооцох', unit: 'мВ', min: 0, max: 2000, step: 1,
        help: 'Трекер тэжээлтэй байхад заалт үүнээс бага бол түлшний мэдрэгч салсан эсвэл эвдэрсэн гэсэн үг (сэрэмжлүүлэг). Ажиллахгүй мэдрэгч ихэвчлэн 0, 43 эсвэл 87 мВ заадаг.' },
      { k: 'powerCutMv', label: 'Трекерийн тэжээл тасарсан гэж тооцох', unit: 'мВ', min: 0, max: 30000, step: 100,
        help: 'Машин явж байхад трекерийн гадаад тэжээл үүнээс доош унавал хэн нэгэн салгасан байж болзошгүй (ноцтой). 24 В-ын машин ихэвчлэн 24 000–28 000 мВ заадаг. Зогсоолд тэжээл унтрах (масс таслуур) нь хэвийн тул анхааруулга өгөхгүй.' },
    ],
  },
  {
    group: 'Жолоодлого', items: [
      { k: 'overspeedKmh', label: 'Хурдны хязгаар', unit: 'км/ц', min: 10, max: 250, step: 1, help: 'Машин үүнээс хурдан явбал сэрэмжлүүлнэ.' },
      { k: 'idleMinutes', label: 'Удаан сул ажиллах хугацаа', unit: 'минут', min: 0, max: 1440, step: 1, help: 'Машин хөдлөхгүйгээр хөдөлгүүр үүнээс удаан ажиллавал сэрэмжлүүлнэ. 0 = унтраалттай (сул ажиллагааны анхааруулга өгөхгүй).' },
      { k: 'offlineMinutes', label: 'Холбогдоогүй гэж тооцох хугацаа', unit: 'минут', min: 5, max: 10080, step: 1, help: 'Үүнээс удаан мэдээлэл ирээгүй машиныг холбогдоогүй гэж харуулна. Анхааруулга 6 цаг ажиллахгүй болсны дараа (явж байхдаа ажиллахгүй болсон бол 2 цагийн дараа), эсвэл холбогдоогүй байх хугацаандаа түлшний түвшин өөрчлөгдөөд дахин мэдээлсэн үед өгнө. Программ ажиллаагүй үед болсон анхааруулгыг түүхэнд бүртгэж, гарч ирэх мэдэгдэлгүй хадгална.' },
    ],
  },
  {
    group: 'Шөнийн хөдөлгөөн', items: [
      { k: 'afterHoursEnabled', type: 'bool', label: 'Машин шөнө хөдөлбөл сэрэмжлүүлэх', help: 'Машинууд шөнөжин зогсоолд байх ёстой бол хэрэгтэй.' },
      { k: 'afterHoursStart', type: 'time', label: 'Шөнө эхлэх цаг', help: 'Орон нутгийн цаг.' },
      { k: 'afterHoursEnd', type: 'time', label: 'Шөнө дуусах цаг', help: 'Орон нутгийн цаг.' },
    ],
  },
];
const RULE_BY_KEY = Object.fromEntries(RULES.flatMap((g) => g.items).map((r) => [r.k, r]));
const OVERRIDE_KEYS = ['drainParkedMv', 'drainTripMv', 'consumptionMvPerHour', 'refuelMv', 'lowFuelPct', 'sensorMinValidMv', 'powerCutMv', 'overspeedKmh', 'idleMinutes', 'offlineMinutes'];

// ---------------------------------------------------------------- state
const S = {
  view: null,
  places: [], // named places from the admin web (Газрууд), see loadPlaces
  placesLayer: null,
  meta: { alertTypes: FALLBACK_TYPES, groups: [] },
  // 'local' (Windows program, live updates over SSE) or 'cloud' (Vercel: polled, sign-in)
  mode: 'local',
  features: { sse: true, windowsToast: true, excelFile: true, openFolder: true },
  needLogin: false,
  skew: 0,
  vehicles: [],
  byImei: new Map(),
  vehiclesLoaded: false,
  vehiclesError: null,
  status: null,
  serverDown: false,
  settings: null,
  conn: 'connecting',
  es: null,
  sseDropped: false,
  fleet: savedFleetFilters(),
  map: { filter: loadView('mapFilter', 'all'), group: loadView('mapGroup', ''), names: loadPref('mapNames', false), trail: loadPref('mapTrail', 0), trailDay: '', trailPick: [], q: '', sel: null, active: 0 },
  alerts: {
    list: [], loading: false, error: null, hasMore: false, loaded: false, newIds: new Set(),
    f: savedAlertFilters(),
    temp: null, // { label }: a shortcut (counter badge, "All alerts for this vehicle") is showing its own filter
  },
  report: { hours: 24, rows: null, loading: false, error: null, sort: 'used', dir: -1, loadedAt: 0 },
  evidence: { f: null, list: [], off: new Set(), loading: false, loaded: false, loadedAt: 0, error: null, limited: false }, // f: evDefaults() once the clock skew is known
  receipts: { data: null, loading: false, error: null, loadedAt: 0, filter: loadView('receiptsFilter', 'problems'), showAll: false },
  seen: new Set(),
  prefs: { sound: loadPref('sound', true), bsev: loadPref('bsev', ['critical', 'warning']), theme: loadPref('theme', 'auto') },
  detail: null,
  lastFocus: null,
};
function savedAlertFilters() {
  return { sev: [...SEVS], type: '', imei: '', range: 72, unacked: false, ...pick(loadView('alertFilters', {}), ['sev', 'type', 'imei', 'range', 'unacked']) };
}
/** equip: '' or an EQUIP_FILTER key (GPS tracker / fuel sensor working or not). Older saved
 *  filters had two tick boxes: "with a fuel sensor" and "GPS not working". */
function savedFleetFilters() {
  const p = loadView('fleet', {});
  const old = p && p.equip === undefined ? (p.gps ? 'gps-bad' : p.fuel ? 'fuel-any' : '') : '';
  return { q: '', group: '', status: '', equip: old, problems: false, sort: 'alerts', dir: -1, ...pick(p, ['group', 'status', 'equip', 'problems', 'sort', 'dir']) };
}
function pick(o, keys) {
  const out = {};
  if (o && typeof o === 'object') for (const k of keys) if (o[k] !== undefined) out[k] = o[k];
  return out;
}
const now = () => Date.now() + S.skew;
const typeInfo = (t) => S.meta.alertTypes?.[t] || FALLBACK_TYPES[t] || { severity: 'warning', label: String(t || 'Анхааруулга').replace(/_/g, ' ') };
const typeLabel = (t) => typeInfo(t).label;
const shortName = (n) => String(n ?? '').replace(/\s*\/?\s*Түлш(?:ний)?\s+мэдрэгчтэй\s*\/?\s*/giu, ' ').trim();
const groupKey = (g) => (g === null || g === undefined || g === '' ? '__none' : String(g));
const groupLabel = (g) => (g === null || g === undefined || g === '' ? 'Бүлэггүй' : String(g));
const keyLabel = (k) => (k === '__none' ? 'Бүлэггүй' : String(k)); // a group select's value back to its name
const inGroup = (key) => (v) => !key || groupKey(v.group) === key;
const vName = (imei, fallback) => S.byImei.get(String(imei))?.shortName || shortName(fallback) || String(imei ?? '');
const aName = (a) => S.byImei.get(a.imei)?.shortName || a.shortName || shortName(a.name) || a.imei || 'GPS сервер';
const validLatLng = (v) => isNum(v.lat) && isNum(v.lng) && !(Number(v.lat) === 0 && Number(v.lng) === 0) && Math.abs(v.lat) <= 90 && Math.abs(v.lng) <= 180;
const calFor = (imei) => S.byImei.get(String(imei))?.cal || normCal(S.settings?.vehicles?.[imei]?.cal);
const thFor = (imei) => ({ ...(S.settings?.thresholds || {}), ...(S.settings?.vehicles?.[imei]?.th || {}) });

// ---------------------------------------------------------------- normalisation
function normVehicle(v) {
  const o = { ...v };
  o.imei = String(v.imei);
  o.name = String(v.name ?? '');
  o.shortName = v.shortName ? String(v.shortName) : shortName(v.name) || o.imei;
  o.lastSeen = toMs(v.lastSeen);
  o.activeAlerts = { critical: 0, warning: 0, info: 0, ...(v.activeAlerts || {}) };
  o.cal = normCal(v.cal || S.settings?.vehicles?.[o.imei]?.cal);
  o.status = STATUS[v.status] ? v.status : 'offline';
  o.lat = isNum(v.lat) ? Number(v.lat) : null;
  o.lng = isNum(v.lng) ? Number(v.lng) : null;
  o.speed = isNum(v.speed) ? Number(v.speed) : null;
  o.angle = isNum(v.angle) ? Number(v.angle) : 0;
  o.ign = isNum(v.ign) ? Number(v.ign) : null;
  o.pwrMv = isNum(v.pwrMv) ? Number(v.pwrMv) : null;
  o.gps = v.gps && typeof v.gps === 'object' ? { valid: isNum(v.gps.valid) ? Number(v.gps.valid) : null, sats: isNum(v.gps.sats) ? Number(v.gps.sats) : null } : null;
  o.gpsFault = v.gpsFault && typeof v.gpsFault === 'object' ? { code: String(v.gpsFault.code ?? ''), text: String(v.gpsFault.text ?? '') } : null;
  o.hasFuel = !!v.hasFuel;
  o.muted = !!v.muted;
  o.fuel = v.fuel && typeof v.fuel === 'object' ? { ...v.fuel, trustedAt: toMs(v.fuel.trustedAt), mv: isNum(v.fuel.mv) ? Number(v.fuel.mv) : null } : null;
  o.idleSince = toMs(v.idleSince);
  o._search = [o.shortName, o.name, o.imei, o.group, o.device, o.plate].filter(Boolean).join(' ').toLowerCase();
  return o;
}
function normAlert(a) {
  const o = { ...a };
  o.t = toMs(a.t);
  o.fromT = toMs(a.fromT);
  o.imei = String(a.imei ?? '');
  o.severity = SEVS.includes(a.severity) ? a.severity : typeInfo(a.type).severity;
  o.acked = !!a.acked;
  o.historical = !!a.historical;
  o.ongoing = !!a.ongoing;
  o.verdict = VERDICTS[a.verdict] ? a.verdict : 'unchecked';
  o.note = typeof a.note === 'string' ? a.note : '';
  o.reviewedBy = a.reviewedBy === 'officer' ? 'officer' : a.reviewedBy === 'person' ? 'person' : null;
  return o;
}
const hasProblem = (v) => v.activeAlerts.critical > 0 || v.activeAlerts.warning > 0 || (v.hasFuel && v.fuel?.sensorOk === false);
/** Why the vehicle's GPS tracker looks broken (judged by the server, src/fleetstatus.js), or null. */
function gpsFault(v) {
  const g = v.gpsFault;
  if (!g) return null;
  if (g.code === 'silent' && v.lastSeen) return `${fmtDur(now() - v.lastSeen)} мэдээлэлгүй`; // kept current between refreshes
  return g.text || 'Ажиллахгүй';
}
/** Is the fuel sensor working: 'ok', 'bad' (no signal, frozen, stuck at 10 V, past a full tank),
 *  'unchecked' (the tracker is silent, or no steady reading yet) or 'none' (not fitted).
 *  The server judges it (src/fleetstatus.js fuelSensorState), the same as in the Excel. */
function fuelEquip(v) {
  if (!v.hasFuel) return 'none';
  if (v.fuel?.sensorOk === false || v.fuelSensor === 'fault') return 'bad';
  if (v.fuelSensor === 'ok') return 'ok';
  if (v.fuelSensor === 'nodata' || v.fuelSensor === 'waiting') return 'unchecked';
  return fuelPct(v) !== null ? 'ok' : 'unchecked';
}
const EQUIP_FILTER = {
  'gps-ok': { label: 'GPS ажиллаж байна', pass: (v) => !gpsFault(v) },
  'gps-bad': { label: 'GPS ажиллахгүй', pass: (v) => !!gpsFault(v) },
  'fuel-ok': { label: 'Түлшний мэдрэгч ажиллаж байна', pass: (v) => fuelEquip(v) === 'ok' },
  'fuel-bad': { label: 'Түлшний мэдрэгч гэмтэлтэй', pass: (v) => fuelEquip(v) === 'bad' },
  'fuel-unchecked': { label: 'Түлшний мэдрэгч шалгагдаагүй', pass: (v) => fuelEquip(v) === 'unchecked' },
  'fuel-none': { label: 'Түлшний мэдрэгчгүй', pass: (v) => fuelEquip(v) === 'none' },
  'fuel-any': { label: 'Түлшний мэдрэгчтэй', pass: (v) => v.hasFuel },
};
const GPS_WHY = { silent: '6+ цаг мэдээлэлгүй', never: 'Хэзээ ч мэдээлээгүй', nofix: 'Байршилгүй мэдээлдэг', nopower: 'Тэжээлгүй явж байна' };
const topSev = (v) => (v.activeAlerts.critical > 0 ? 'critical' : v.activeAlerts.warning > 0 ? 'warning' : null);
const problemScore = (v) => (v.activeAlerts.critical || 0) * 1e6 + (v.activeAlerts.warning || 0) * 1e3 + (v.hasFuel && v.fuel?.sensorOk === false ? 1 : 0);

// ---------------------------------------------------------------- small render helpers
const relSpan = (ms) => (isNum(ms) ? html`<span data-rel="${ms}" title="${fmtFull(ms)}">${fmtRel(ms, now())}</span>` : html`<span>хэзээ ч</span>`);
const statusPill = (v) => html`<span class="pill st-${v.status}" title="${statusLong(v)}">${STATUS[v.status].label}</span>`;
function statusLong(v) {
  if (v.status === 'idle' && isNum(v.idleSince) && v.idleSince < now()) return `Хөдөлгүүр асаалттай, ${fmtDur(now() - v.idleSince)} хөдлөөгүй`;
  if (v.status === 'offline' && v.lastSeen) return `${fmtFull(v.lastSeen)}-с хойш мэдээлэл ирээгүй`;
  return STATUS[v.status].long;
}

function fuelPct(v) {
  const f = v.fuel;
  if (!f || !isNum(f.mv)) return null;
  return isNum(f.pct) ? Number(f.pct) : mvToPct(f.mv, v.cal);
}
function fuelLitres(v) {
  const f = v.fuel;
  if (!f || !isNum(f.mv)) return null;
  if (isNum(f.liters)) return Number(f.liters);
  const p = fuelPct(v);
  return v.cal.tankLiters && p !== null ? (clamp(p, 0, 100) / 100) * v.cal.tankLiters : null;
}
/** Why a fuel vehicle shows no level: 'fault' (sensor not reading while powered), 'offline'
 *  (no data), 'wait' (reporting, no steady parked reading yet) or null (a level is known). */
function fuelState(v) {
  const f = v.fuel;
  if (f && f.sensorOk === false) return 'fault';
  if (fuelPct(v) !== null) return null;
  if (v.status === 'offline') return 'offline';
  const th = thFor(v.imei);
  const minMv = Number(th.sensorMinValidMv ?? 100);
  const cut = Number(th.powerCutMv ?? 5000);
  if (f && isNum(f.rawMv) && Number(f.rawMv) < minMv && isNum(v.pwrMv) && v.pwrMv >= cut) return 'fault';
  return 'wait';
}
function fuelCell(v) {
  if (!v.hasFuel) return html`<span class="muted small">Түлшний мэдрэгчгүй</span>`;
  const f = v.fuel;
  const fs = fuelState(v);
  if (fs === 'fault') {
    const why = v.fuel?.fault;
    return html`<div class="gauge nosig" title="${why?.text || 'Түлшний мэдрэгч хүчинтэй заалт өгөхгүй байна: салсан эсвэл эвдэрсэн байж болзошгүй.'}"><span class="gbar"><i></i></span><span class="gtxt"><b>Гэмтэлтэй</b><small>${why?.short || 'дохиогүй'}</small></span></div>`;
  }
  if (fs === 'offline') {
    return html`<div class="gauge wait" title="${v.lastSeen ? `${fmtFull(v.lastSeen)}-с хойш мэдээлэл алга` : 'Энэ машинаас мэдээлэл ирээгүй'}"><span class="gbar"></span><span class="gtxt"><span class="muted">Мэдээлэл алга</span><small>${v.lastSeen ? `${fmtTime(v.lastSeen, now())}-с хойш` : 'холбогдоогүй'}</small></span></div>`;
  }
  const pct = fuelPct(v);
  if (fs === 'wait') {
    return html`<div class="gauge wait" title="Түвшинг машин зогсож байхад хэмждэг. Тогтвортой заалт хүлээж байна."><span class="gbar"></span><span class="gtxt"><span class="muted">Хүлээж байна…</span><small>хэмжигдээгүй</small></span></div>`;
  }
  const low = Number(thFor(v.imei).lowFuelPct ?? 10);
  const p = clamp(pct, 0, 100);
  const L = fuelLitres(v);
  const stale = f.trustedAt && now() - f.trustedAt > 12 * HOUR;
  const cls = p <= low ? 'low' : p <= 25 ? 'mid' : '';
  const title = `${fmtNum(f.mv)} мВ${f.trustedAt ? ` — зогсоолд хэмжсэн: ${fmtRel(f.trustedAt, now())} (${fmtFull(f.trustedAt)})` : ''}`;
  return html`<div class="gauge ${cls}${stale ? ' stale' : ''}" title="${title}"><span class="gbar"><i style="width:${p.toFixed(1)}%"></i></span><span class="gtxt"><b>${fmtNum(p)}%</b><small>${L !== null ? `${fmtNum(L)} л` : `${fmtNum(f.mv)} мВ`}</small></span></div>`;
}
function alertBadges(a, muted) {
  const out = [];
  if (a.critical) out.push(html`<span class="badge crit" title="Танилцаагүй ноцтой анхааруулга: ${a.critical}">${icon('octagon')}${a.critical}</span>`);
  if (a.warning) out.push(html`<span class="badge warn" title="Танилцаагүй сэрэмжлүүлэг: ${a.warning}">${icon('triangle')}${a.warning}</span>`);
  if (muted) out.push(html`<span class="badge mute" title="Энэ машины мэдэгдлийг хаасан">${icon('mute')}</span>`);
  if (!a.critical && !a.warning) out.unshift(html`<span class="ok-mark" title="Нээлттэй анхааруулга алга">${icon('check')}</span>`);
  return out;
}
function emptyState(ic, title, body, action) {
  return html`<div class="empty">${icon(ic, 'big')}<b>${title}</b>${body ? html`<p>${body}</p>` : ''}${action ? html`<button type="button" class="btn" data-action="${action.id}">${action.label}</button>` : ''}</div>`;
}
function vehicleOptionLabel(v, dupes) {
  return dupes.has(v.shortName) ? `${v.shortName} · …${v.imei.slice(-4)}` : v.shortName;
}

// ---------------------------------------------------------------- toasts & banners
function toast({ sev = 'info', title, body, action, timeout }) {
  const box = $('#toasts');
  const el = document.createElement('div');
  el.className = `toast sev-${sev}`;
  el.setAttribute('role', sev === 'critical' ? 'alert' : 'status');
  setHTML(el, html`<div class="toast-ico">${icon(SEV_ICON[sev] || 'info')}</div>
    <div class="toast-body"><b>${title}</b>${body ? html`<div class="toast-text">${body}</div>` : ''}${action ? html`<button type="button" class="link toast-act">${action.label}</button>` : ''}</div>
    <button type="button" class="icon-btn toast-x" aria-label="Хаах">${icon('x')}</button>`);
  const close = () => { el.classList.add('out'); setTimeout(() => el.remove(), 220); };
  el.querySelector('.toast-x').addEventListener('click', close);
  if (action) el.querySelector('.toast-act').addEventListener('click', () => { action.fn(); close(); });
  box.prepend(el);
  while (box.children.length > 4) box.lastElementChild.remove();
  const ms = timeout ?? (sev === 'critical' ? 0 : 7000);
  if (ms) setTimeout(close, ms);
  return close;
}

function renderBanners() {
  const out = [];
  const b = (sev, ic, title, body, extra) => html`<div class="banner sev-${sev}">${icon(ic)}<div class="banner-text"><b>${title}</b>${body ? html` <span>${body}</span>` : ''}</div>${extra || ''}</div>`;
  if (pendingNew.size) {
    const n = pendingNew.size;
    const sev = [...pendingNew.values()].some((x) => x.severity === 'critical') ? 'critical' : 'warning';
    out.push(b(sev, 'bell', `${n} шинэ анхааруулга`, 'Жагсаалтад харахын тулд шинэчилнэ үү.',
      html`<button type="button" class="btn small primary" data-action="refresh-new">Шинэчлэх</button>`));
  }
  if (S.serverDown) {
    out.push(S.mode === 'cloud'
      ? b('critical', 'server', 'GPS түлшний хяналтын сервертэй холбогдож чадахгүй байна.', 'Интернэт холболтоо шалгана уу. Автоматаар дахин оролдож байна…')
      : b('critical', 'server', 'Энэ компьютер дээрх Fuel Tank Warner программтай холбогдож чадахгүй байна.', 'Программ ажиллаж байгаа эсэхийг шалгана уу (start.bat). Автоматаар дахин оролдож байна…'));
  } else if (S.status) {
    const st = S.status;
    const lp = toMs(st.lastObjectsPoll);
    const paused = toMs(st.pausedUntil);
    if (paused && paused > now()) {
      out.push(b('warning', 'clock', 'GPS серверийн хүсэлтийн хязгаарт хүрсэн.', `${fmtTime(paused, now())} хүртэл дахин хүсэлт илгээхгүй (олон дахин асуувал хязгаар хэвээр үлдэнэ) — сүүлийн мэдээллийг харуулж байна; шинэ цэнэглэлт, хулгайг үүний дараа шалгана.`));
    } else if (st.apiOk === false) {
      out.push(b('critical', 'wifi-off', 'GPS сервер хариу өгөхгүй байна.', `${st.lastError ? String(st.lastError).slice(0, 200) + ' — ' : ''}сүүлийн мэдээллийг харуулж, автоматаар дахин оролдож байна.`));
    } else if (lp && now() - lp > 5 * 60e3) {
      out.push(b('warning', 'clock', `${fmtDur(now() - lp)} шинэ мэдээлэл ирээгүй.`, 'Сүүлийн үед GPS серверээс амжилттай мэдээлэл аваагүй байна.'));
    }
    if (st.configError) out.push(b('warning', 'sliders', 'config.json файлд алдаа байна.', String(st.configError).slice(0, 240)));
    if (st.detector && st.detector.ok === false) out.push(b('critical', 'fuel', 'Түлшний шинжилгээний модуль эхэлж чадсангүй.', `${st.detector.error ? String(st.detector.error).slice(0, 200) + ' — ' : ''}түлшний анхааруулга шалгагдахгүй байна.`));
    const bf = st.backfill;
    if (bf && bf.running) {
      const pct = bf.total ? clamp((bf.done / bf.total) * 100, 0, 100) : 0;
      out.push(b('info', 'refresh', `Түүхийг нөхөж байна: ${fmtNum(bf.total ?? 0)} машинаас ${fmtNum(bf.done ?? 0)}.`, 'Өмнөх мэдээллээс олдсон анхааруулгыг “Түүх” гэж тэмдэглэх бөгөөд мэдэгдэл илгээхгүй.', html`<span class="progress" aria-hidden="true"><i style="width:${pct.toFixed(0)}%"></i></span>`));
    }
    const x = st.excel;
    if (x && x.enabled && x.locked) {
      out.push(b('warning', 'sheet', 'Excel файл нээлттэй байна — хаасны дараа шинэчлэгдэнэ.', `${x.file || ''} — энэ хооронд шинэ цэнэглэлт, хулгай аюулгүй хадгалагдана.`));
    } else if (x && x.enabled && x.lastError) {
      out.push(b('warning', 'sheet', 'Excel түлшний бүртгэлийг хадгалж чадсангүй.', `${String(x.lastError).slice(0, 200)} — ${x.blocked ? 'өөрчлөлт гарахад дахин оролдоно' : 'минут тутам дахин оролдож байна'}. Энэ хооронд цэнэглэлт, хулгай аюулгүй хадгалагдана.`));
    }
  }
  if (!S.serverDown && S.settings && !loadPref('notifHintDismissed', false)) {
    const sevs = serverPopupSevs();
    if (sevs.length) {
      // the program already shows Windows pop-ups on this computer: browser pop-ups would only duplicate them
      out.push(html`<div class="banner sev-hint">${icon('bell')}<div class="banner-text"><b>Windows-ийн гарч ирэх мэдэгдэл асаалттай</b> <span>— ${sevs.map((x) => SEV_LABEL[x].toLowerCase()).join(' ба ')} анхааруулга хөтөч хаалттай байсан ч энэ компьютер дээр гарч ирнэ (Тохиргоо → Мэдэгдэл хэсэгт өөрчилнө).</span></div>
        <button type="button" class="icon-btn" data-action="dismiss-notif-hint" aria-label="Хаах">${icon('x')}</button></div>`);
    } else if (notifSupported() && Notification.permission === 'default') {
      out.push(html`<div class="banner sev-hint">${icon('bell')}<div class="banner-text"><b>Түлш алдагдахад гарч ирэх мэдэгдэл авах</b> <span>— энэ цонх ард байсан ч.</span></div>
        <button type="button" class="btn small primary" data-action="enable-notif">Мэдэгдэл асаах</button>
        <button type="button" class="icon-btn" data-action="dismiss-notif-hint" aria-label="Хаах">${icon('x')}</button></div>`);
    }
  }
  setHTML($('#banners'), html`${out}`);
}

function renderConn() {
  const el = $('#conn');
  const state = S.serverDown ? 'down' : S.conn === 'polling' && S.polledAt ? 'live' : S.conn;
  el.dataset.state = state;
  const lp = toMs(S.status?.lastObjectsPoll);
  let txt;
  if (state === 'down') txt = 'Сервер холбогдоогүй';
  else if (S.conn === 'polling') txt = lp ? `Шинэчилсэн: ${fmtRel(lp, now())}` : state === 'live' ? 'Холбогдсон' : 'Холбогдож байна…';
  else if (state === 'live') txt = lp ? `Шууд · шинэчилсэн: ${fmtRel(lp, now())}` : 'Шууд';
  else if (state === 'connecting') txt = 'Холбогдож байна…';
  else txt = 'Дахин холбогдож байна…';
  $('#conn-text').textContent = txt;
  el.title = `Шууд шинэчлэлт: ${state === 'live' ? 'холбогдсон' : 'холбогдоогүй'}${lp ? `\nGPS-ээс сүүлд авсан: ${fmtFull(lp)}` : ''}`;
}

function renderCounts() {
  let c = 0, w = 0;
  for (const v of S.vehicles) { c += Number(v.activeAlerts.critical) || 0; w += Number(v.activeAlerts.warning) || 0; }
  const cc = $('#cnt-crit'), cw = $('#cnt-warn');
  cc.querySelector('b').textContent = fmtNum(c);
  cw.querySelector('b').textContent = fmtNum(w);
  cc.classList.toggle('zero', !c);
  cw.classList.toggle('zero', !w);
  cw.querySelector('.count-lab').textContent = 'сэрэмжлүүлэг';
  const tb = $('#tab-badge');
  tb.hidden = !(c + w);
  tb.textContent = c + w > 99 ? '99+' : String(c + w);
  tb.classList.toggle('crit', c > 0);
  document.title = (c ? `(${c}) ` : '') + 'GPS түлшний хяналт · Open Teever';
}

// ---------------------------------------------------------------- notifications & sound
const notifSupported = () => 'Notification' in window && window.isSecureContext;
let actx = null;
function unlockAudio() {
  try {
    if (!actx) { const AC = window.AudioContext || window.webkitAudioContext; if (AC) actx = new AC(); }
    if (actx && actx.state === 'suspended') actx.resume();
  } catch { /* audio not available */ }
}
function beep(kind = 'critical') {
  unlockAudio();
  if (!actx) return;
  const t0 = actx.currentTime + 0.02;
  const seq = kind === 'critical' ? [[880, 0], [660, 0.2], [880, 0.4]] : [[660, 0]];
  for (const [f, dt] of seq) {
    const o = actx.createOscillator(), g = actx.createGain();
    o.type = 'sine';
    o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, t0 + dt);
    g.gain.exponentialRampToValueAtTime(0.3, t0 + dt + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dt + 0.17);
    o.connect(g).connect(actx.destination);
    o.start(t0 + dt);
    o.stop(t0 + dt + 0.19);
  }
}
function renderNotifBtn() {
  const b = $('#btn-notif');
  const p = notifSupported() ? Notification.permission : 'unsupported';
  b.querySelector('use').setAttribute('href', p === 'granted' ? '#i-bell' : '#i-bell-off');
  b.classList.toggle('on', p === 'granted');
  b.title = {
    granted: 'Гарч ирэх мэдэгдэл асаалттай',
    default: 'Гарч ирэх мэдэгдэл асаах',
    denied: 'Гарч ирэх мэдэгдэл хориглогдсон — хөтчийн тохиргооноос энэ сайтад мэдэгдлийг зөвшөөрнө үү',
    unsupported: 'Энд гарч ирэх мэдэгдэл ажиллахгүй. Самбарыг сервер компьютер дээр http://localhost:8080 хаягаар нээнэ үү',
  }[p];
  b.setAttribute('aria-label', b.title);
  const sb = $('#btn-sound');
  sb.querySelector('use').setAttribute('href', S.prefs.sound ? '#i-volume' : '#i-volume-off');
  sb.classList.toggle('on', S.prefs.sound);
  sb.title = S.prefs.sound ? 'Ноцтой анхааруулгын дуут дохио асаалттай (дарж унтраана)' : 'Дуут дохио унтраалттай (дарж асаана)';
  sb.setAttribute('aria-label', sb.title);
  renderBrowserCard();
}
async function requestNotif() {
  if (!notifSupported()) {
    toast({ sev: 'warning', title: 'Гарч ирэх мэдэгдэл боломжгүй', body: 'Хөтөч зөвхөн аюулгүй хаяг дээр мэдэгдэл зөвшөөрдөг. Самбарыг сервер компьютер дээр http://localhost:8080 хаягаар нээнэ үү.' });
    return;
  }
  if (Notification.permission === 'denied') {
    toast({ sev: 'warning', title: 'Гарч ирэх мэдэгдэл хориглогдсон', body: 'Хаягийн мөрний хажууд байгаа цоожны дүрс дээр дарж энэ сайтад мэдэгдлийг зөвшөөрнө үү.' });
    return;
  }
  if (Notification.permission === 'granted') {
    toast({ sev: 'good', title: 'Гарч ирэх мэдэгдэл аль хэдийн асаалттай', body: '“Турших” товчоор шалгана уу.' });
    return;
  }
  try { await Notification.requestPermission(); } catch { /* ignore */ }
  renderNotifBtn();
  renderBanners();
  if (Notification.permission === 'granted') {
    try { new Notification('Гарч ирэх мэдэгдэл асаалттай', { body: 'Түлш алдагдал болон бусад асуудлын талаар мэдэгдэх болно.', tag: 'ftw-perm' }); } catch { /* ignore */ }
  }
}
/** Severities the server itself pops up on this computer (Windows toast). */
const serverPopupSevs = () => {
  const n = S.settings?.notify;
  if (!S.features.windowsToast || !n || n.windowsToast === false) return [];
  return Array.isArray(n.severities) ? n.severities : ['critical', 'warning'];
};
const lastNotified = new Map(); // imei:type -> time shown (same throttle as the server)
function notifyAlert(a) {
  const v = S.byImei.get(a.imei);
  if (v?.muted) return;
  if (!S.prefs.bsev.includes(a.severity)) return;
  const thrMs = Number(S.settings?.notify?.throttleMinutes ?? 10) * 60e3;
  const tk = `${a.imei}:${a.type}`;
  const tNow = Date.now();
  if (thrMs > 0 && tNow - (lastNotified.get(tk) ?? -Infinity) < thrMs) return;
  lastNotified.set(tk, tNow);
  if (lastNotified.size > 500) lastNotified.delete(lastNotified.keys().next().value);
  const name = aName(a);
  const title = a.title || typeLabel(a.type);
  toast({
    sev: a.severity,
    title: `${name}: ${title}`,
    body: `${typeLabel(a.type)} · ${fmtTime(a.t, now())}${a.detail ? ' — ' + String(a.detail).slice(0, 140) : ''}`,
    action: { label: 'Шинэчлээд харах', fn: () => { refreshNew(); openVehicle(a.imei, a.t); } },
  });
  if (a.severity === 'critical' && S.prefs.sound) beep('critical');
  // the dashboard is only allowed pop-ups on this computer, where the program already shows
  // Windows pop-ups for these severities: don't show the same alert twice
  if (!serverPopupSevs().includes(a.severity) && notifSupported() && Notification.permission === 'granted' && (document.hidden || !document.hasFocus())) {
    try {
      const n = new Notification(`${SEV_LABEL[a.severity]}: ${name} — ${title}`, {
        body: `${fmtTime(a.t, now())}${a.detail ? ' · ' + String(a.detail).slice(0, 180) : ''}`,
        tag: String(a.key || a.id),
        requireInteraction: a.severity === 'critical',
      });
      n.onclick = () => { window.focus(); refreshNew(); openVehicle(a.imei, a.t); n.close(); };
    } catch { /* ignore */ }
  }
}
async function testNotification() {
  let body = '';
  if (S.features.windowsToast) try {
    const r = await api('/api/test-notification', { method: 'POST', body: {} });
    const names = { windowsToast: 'Windows мэдэгдэл' };
    const parts = [];
    if (r && typeof r === 'object') {
      for (const [k, v] of Object.entries(r)) {
        if (!v || typeof v !== 'object' || !('ok' in v)) continue;
        parts.push(`${names[k] || k}: ${v.ok ? 'илгээсэн' : (v.skipped ? 'ашиглаагүй' : 'амжилтгүй') + (v.error ? ` (${v.error})` : '')}`);
      }
    }
    body = parts.length ? parts.join('. ') + '.' : 'Сервер туршилтын мэдэгдэл илгээлээ.';
  } catch (e) {
    body = `Серверийн туршилт амжилтгүй: ${e.message}.`;
  }
  if (S.prefs.sound) beep('critical');
  const p = notifSupported() ? Notification.permission : 'unsupported';
  if (p === 'granted') {
    try { new Notification('Туршилтын мэдэгдэл', { body: 'Хөтчийн гарч ирэх мэдэгдэл ажиллаж байна.', tag: 'ftw-test' }); } catch { /* ignore */ }
    body += body ? ' Хөтчийн мэдэгдэл бас гарч ирлээ.' : 'Хөтчийн мэдэгдэл гарч ирлээ.';
  } else body += p === 'denied' ? ' Хөтчийн мэдэгдэл хориглогдсон.' : ' Хөтчийн мэдэгдэл унтраалттай (хонхны товчоор асаана).';
  body = body.trim();
  toast({ sev: 'info', title: 'Туршилтын мэдэгдэл', body });
}

// ---------------------------------------------------------------- data loading
function markServer(ok, err) {
  const was = S.serverDown;
  S.serverDown = Boolean(!ok && err && err.status === 0);
  if (was !== S.serverDown) { renderBanners(); renderConn(); if (was && !S.serverDown) resync(); }
}
async function loadMeta() {
  try {
    const m = await api('/api/meta');
    if (m && m.alertTypes && typeof m.alertTypes === 'object') S.meta.alertTypes = { ...FALLBACK_TYPES, ...m.alertTypes };
    if (m && Array.isArray(m.groups)) S.meta.groups = m.groups;
    if (m && (m.mode === 'cloud' || m.mode === 'local')) S.mode = m.mode;
    if (m) S.auth = !!m.auth;
    if (m && m.features && typeof m.features === 'object') S.features = { ...S.features, ...m.features };
    if (m && isNum(m.serverTimeMs)) S.skew = Number(m.serverTimeMs) - Date.now();
    if (Math.abs(S.skew) < 5000) S.skew = 0;
    markServer(true);
  } catch (e) { markServer(false, e); }
}
async function loadVehicles() {
  try {
    const list = await api('/api/vehicles');
    setVehicles(Array.isArray(list) ? list : []);
    S.vehiclesError = null;
    markServer(true);
  } catch (e) {
    S.vehiclesError = e.message;
    markServer(false, e);
    if (!S.vehiclesLoaded) renderFleet();
  }
}
const refreshVehiclesSoon = debounce(loadVehicles, 1500);
async function loadSettings() {
  try {
    S.settings = await api('/api/settings');
    if (!S.settings || typeof S.settings !== 'object') S.settings = null;
    markServer(true);
  } catch (e) { markServer(false, e); }
}
async function loadStatus() {
  try {
    setStatus(await api('/api/status'));
    markServer(true);
  } catch (e) { markServer(false, e); }
}
function setStatus(st) {
  if (!st || typeof st !== 'object') return;
  S.status = st;
  renderBanners();
  renderConn();
  if (S.view === 'report') renderExcelBar();
}
async function loadRecentAlertIds() {
  // Remember recent alerts so that later SSE updates of them are not mistaken for new ones.
  try {
    const list = await api(`/api/alerts?since=${Math.round(now() - 6 * HOUR)}&limit=1000`);
    // (drops still being checked are left out: their confirmation must count as new)
    if (Array.isArray(list)) for (const a of list) { if (!a.pending) S.seen.add(a.id); alertSigs.set(a.id, JSON.stringify(a)); }
  } catch { /* not critical */ }
}

function setVehicles(list) {
  S.vehicles = list.map(normVehicle);
  S.byImei = new Map(S.vehicles.map((v) => [v.imei, v]));
  const first = !S.vehiclesLoaded;
  S.vehiclesLoaded = true;
  renderCounts();
  if (first) populateSelects();
  else refreshGroupCounts();
  if (S.view === 'fleet') renderFleet();
  if (S.view === 'map') renderMap();
  if (S.view === 'settings' && first && S.settings) renderCalTable();
  if (S.detail) {
    renderDetailHead();
    renderDetailStats();
    updateDetailMap();
    if (first) { renderDetailForm(); if (S.detail.data) drawDetailChart(true); }
    else if (S.detail.data && Date.now() - S.detail.loadedAt > 150e3) loadDetail(true);
  }
}

function resync() {
  loadVehicles();
  loadStatus();
  if (S.alerts.loaded) loadAlerts();
  if (S.detail) loadDetail(true);
}

// ---------------------------------------------------------------- live stream (SSE)
let sseRetry = null;
const probeServerSoon = debounce(loadStatus, 1500);
function connectSSE() {
  clearTimeout(sseRetry);
  if (S.es) { try { S.es.close(); } catch { /* ignore */ } }
  if (!('EventSource' in window)) { startPolling(); return; }
  const es = new EventSource('/api/stream');
  S.es = es;
  S.conn = S.conn === 'live' ? 'reconnecting' : S.conn;
  renderConn();
  es.onopen = () => {
    S.conn = 'live';
    renderConn();
    if (S.sseDropped) { S.sseDropped = false; resync(); }
  };
  es.onerror = () => {
    S.sseDropped = true;
    S.conn = 'reconnecting';
    renderConn();
    probeServerSoon(); // find out quickly whether the whole server is down (shows the banner)
    if (es.readyState === 2) sseRetry = setTimeout(connectSSE, 5000);
  };
  es.addEventListener('vehicles', (e) => {
    try { const list = JSON.parse(e.data); if (Array.isArray(list)) setVehicles(list); } catch (err) { console.warn('bad vehicles event', err); }
  });
  es.addEventListener('alert', (e) => {
    try { onAlert(JSON.parse(e.data)); } catch (err) { console.warn('bad alert event', err); }
  });
  es.addEventListener('acked', () => {
    if (S.alerts.loaded) loadAlerts();
    if (S.detail) loadDetail(true);
    refreshVehiclesSoon();
  });
  es.addEventListener('status', (e) => {
    try { setStatus(JSON.parse(e.data)); } catch (err) { console.warn('bad status event', err); }
  });
}

// ---------------------------------------------------------------- polling (cloud version: no SSE)
const POLL_MS = 20e3;
const alertSigs = new Map(); // alert id -> JSON last seen (only changed alerts are processed)
/** New and changed alerts of the last 2 h, handled like SSE "alert" events. */
async function pollAlerts() {
  try {
    const list = await api(`/api/alerts?since=${Math.round(now() - 2 * HOUR)}&limit=500`);
    if (!Array.isArray(list)) return;
    for (const a of list.slice().reverse()) { // oldest first, like live events
      if (!a || a.id === undefined || a.id === null) continue;
      const sig = JSON.stringify(a);
      if (alertSigs.get(a.id) === sig) continue;
      alertSigs.set(a.id, sig);
      onAlert(a);
    }
    if (alertSigs.size > 5000) alertSigs.delete(alertSigs.keys().next().value);
    markServer(true);
  } catch (e) { markServer(false, e); }
}
let pollTimer = null;
async function pollOnce() {
  if (S.needLogin) return;
  await Promise.all([loadStatus(), loadVehicles(), pollAlerts()]);
  S.polledAt = Date.now();
  renderConn();
}
function startPolling() {
  S.conn = 'polling';
  renderConn();
  clearInterval(pollTimer);
  pollTimer = setInterval(pollOnce, POLL_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - (S.polledAt || 0) > 5000) pollOnce(); });
  pollOnce();
}

// ---------------------------------------------------------------- sign-in (cloud version)
function showLogin() {
  if (S.needLogin) return;
  S.needLogin = true;
  clearInterval(pollTimer);
  const box = $('#login');
  box.hidden = false;
  $('#login-err').textContent = '';
  setTimeout(() => $('#login-pw').focus(), 0);
}
async function submitLogin(e) {
  e.preventDefault();
  const pw = $('#login-pw').value;
  const err = $('#login-err');
  if (!pw) { err.textContent = 'Нууц үгээ оруулна уу.'; return; }
  const btn = $('#login-btn');
  btn.disabled = true;
  err.textContent = '';
  try {
    const res = await fetch('/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: pw }), cache: 'no-store',
    });
    const j = await res.json().catch(() => null);
    if (res.ok && j && j.ok) { location.reload(); return; }
    err.textContent = res.status === 401 || res.status === 403 ? 'Нууц үг буруу байна.'
      : res.status === 429 ? 'Хэт олон оролдлого — хэсэг хүлээгээд дахин оролдоно уу.'
      : (j && j.error) || `Нэвтэрч чадсангүй (HTTP ${res.status}).`;
  } catch {
    err.textContent = 'Сервертэй холбогдож чадахгүй байна.';
  } finally {
    btn.disabled = false;
  }
}
// Opened from the admin web's menu (admin.opendevelopment.mn) as fuel…/#sso: the admin web
// hands over its session token by postMessage (never in an address, so not in history),
// this server checks it once with the API, and the tab forgets who opened it.
const ADMIN_WEB_ORIGINS = ['https://admin.opendevelopment.mn'];
async function signInFromAdminWeb() {
  if (!/^#sso(=|$)/.test(location.hash)) return;
  const old = location.hash !== '#sso'; // the first version put the token in the address: drop it unused
  history.replaceState(null, '', location.pathname + location.search);
  if (old) return;
  const opener = window.opener;
  if (!opener) return;
  const token = await new Promise((resolve) => {
    const done = (v) => { window.removeEventListener('message', onMsg); clearTimeout(timer); resolve(v); };
    const onMsg = (e) => {
      if (e.source !== opener || !ADMIN_WEB_ORIGINS.includes(e.origin)) return;
      if (e.data && e.data.type === 'ftw-sso-token' && typeof e.data.token === 'string') done(e.data.token);
    };
    const timer = setTimeout(() => done(null), 8000);
    window.addEventListener('message', onMsg);
    for (const origin of ADMIN_WEB_ORIGINS) { try { opener.postMessage({ type: 'ftw-sso-ready' }, origin); } catch { /* other origin */ } }
  });
  try { window.opener = null; } catch { /* read-only in some browsers */ }
  if (!token) return;
  try {
    await fetch('/api/sso', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }), cache: 'no-store',
    });
  } catch { /* the sign-in screen stays as the fallback */ }
}
async function logout() {
  try { await fetch('/api/logout', { method: 'POST', cache: 'no-store' }); } catch { /* signed out locally anyway */ }
  location.reload();
}

function alertMatches(a) {
  const f = S.alerts.f;
  if (!f.sev.includes(a.severity)) return false;
  if (f.type && a.type !== f.type) return false;
  if (f.imei && a.imei !== f.imei) return false;
  if (f.unacked && a.acked) return false;
  if (isNum(a.t) && a.t < now() - f.range * HOUR) return false;
  return true;
}
const renderAlertsSoon = debounce(() => renderAlerts(), 120);
const reloadReportSoon = debounce(() => { if (S.view === 'report') loadReport(); }, 2000);
// New live alerts are not slipped into the page on their own: they wait here, a banner asks
// the owner to refresh, and the lists update when they click it.
const pendingNew = new Map(); // alert id -> latest version
function refreshNew() {
  for (const id of pendingNew.keys()) {
    S.alerts.newIds.add(id); // highlighted for a minute once shown
    setTimeout(() => { S.alerts.newIds.delete(id); }, 60e3);
  }
  pendingNew.clear();
  renderBanners();
  S.report.loadedAt = 0;
  if (S.view === 'report' && S.report.rows) reloadReportSoon();
  resync();
}

function onAlert(rawA) {
  if (!rawA || rawA.id === undefined || rawA.id === null) return;
  const a = normAlert(rawA);
  if (pendingNew.has(a.id)) { pendingNew.set(a.id, a); return; } // still waiting for a refresh
  if (a.pending) {
    // a fuel drop the server is still checking (5 h): not news yet. When it is confirmed it
    // arrives again as a critical alert, which is then treated as new.
    const i = S.alerts.list.findIndex((x) => x.id === a.id);
    if (i >= 0) { S.alerts.list[i] = a; if (S.view === 'alerts') renderAlertsSoon(); }
    return;
  }
  const known = S.seen.has(a.id);
  S.seen.add(a.id);
  const fresh = isNum(a.t) && now() - a.t < HOUR;
  const quiet = a.type === 'fuel_drain' && a.severity === 'info'; // a drop that turned out to be a misreading
  if (!known && !a.historical && !a.acked && fresh && !quiet) {
    pendingNew.set(a.id, a);
    notifyAlert(a);
    renderBanners();
    return;
  }
  const st = S.alerts;
  const idx = st.list.findIndex((x) => x.id === a.id);
  if (idx >= 0) {
    // acknowledged elsewhere: gone from the "unacknowledged" list. Not when the owner just gave
    // it a verdict here (that acknowledges it too): the card stays, to add a note or undo.
    if (st.f.unacked && a.acked && !keepInList.has(String(a.id))) st.list.splice(idx, 1);
    else st.list[idx] = a;
    if (S.view === 'alerts') renderAlertsSoon();
  } else if (st.loaded && alertMatches(a)) {
    st.list.push(a);
    st.list.sort((x, y) => (y.t ?? 0) - (x.t ?? 0));
    if (S.view === 'alerts') renderAlertsSoon();
  }
  if (LEDGER_TYPES.includes(a.type)) {
    // refuel / theft totals (and verdicts) changed: the Report must not show old figures
    S.report.loadedAt = 0;
    if (S.view === 'report' && S.report.rows) reloadReportSoon();
  }
  const d = S.detail;
  if (d && d.imei === a.imei && d.data) {
    const i = d.data.alerts.findIndex((x) => x.id === a.id);
    if (i >= 0) d.data.alerts[i] = a;
    else if (isNum(a.t) && a.t >= d.data.from) d.data.alerts.unshift(a);
    if (d.oldAlert?.alert?.id === a.id) d.oldAlert.alert = a;
    d.chart?.setAlerts(d.data.alerts);
    renderDetailAlerts();
  }
  refreshVehiclesSoon();
}

// ---------------------------------------------------------------- routing
const VIEWS = ['fleet', 'map', 'alerts', 'evidence', 'report', 'settings'];
function parseHash() {
  // Canonical: #/<view>?v=<imei>&at=<ms>. Also accepts #/vehicle/<imei> as a deep-link alias.
  const h = location.hash.replace(/^#\/?/, '');
  let [p, qs = ''] = h.split('?');
  const params = new URLSearchParams(qs);
  const m = p.match(/^(?:vehicles?|v)\/([^/]+)/);
  if (m) {
    try { params.set('v', decodeURIComponent(m[1])); } catch { params.set('v', m[1]); }
    p = 'fleet';
  }
  return { view: VIEWS.includes(p) ? p : 'fleet', params };
}
function nav(view, params) {
  const target = `#/${view}${params ? '?' + params : ''}`;
  if (location.hash === target) route();
  else location.hash = target;
}
function openVehicle(imei, at) {
  const p = new URLSearchParams({ v: String(imei) });
  if (isNum(at)) p.set('at', String(Math.round(at)));
  nav(S.view || 'fleet', p.toString());
}
function closeVehicle() { nav(S.view || 'fleet'); }
function route() {
  const { view, params } = parseHash();
  if (view !== S.view) showView(view);
  const v = params.get('v');
  if (v) showDrawer(v, toMs(params.get('at')));
  else hideDrawer();
}
function showView(view) {
  S.view = view;
  for (const vw of VIEWS) $(`#view-${vw}`).hidden = vw !== view;
  $$('.tabs a').forEach((a) => {
    if (a.dataset.view === view) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  document.body.dataset.view = view;
  const tab = $(`.tabs a[data-view="${view}"] span`);
  if (tab) $('#page-title').textContent = tab.textContent;
  renderPageSub();
  if (view === 'fleet') renderFleet();
  if (view === 'map') { renderMap(); setTimeout(() => mapObj?.invalidateSize(), 50); }
  if (view === 'alerts') { syncAlertControls(); if (!S.alerts.loaded || Date.now() - (S.alerts.loadedAt || 0) > 60e3) loadAlerts(); else renderAlerts(); }
  if (view === 'evidence') {
    S.evidence.f ||= evDefaults();
    syncEvControls();
    if (!S.evidence.loaded || Date.now() - S.evidence.loadedAt > 60e3) loadEvidence(); else renderEvidence();
  }
  if (view === 'report') {
    if (!S.report.rows || Date.now() - S.report.loadedAt > 5 * 60e3) loadReport(); else renderReport();
    if (!S.receipts.data || Date.now() - S.receipts.loadedAt > 60e3) loadReceipts(); else renderReceipts();
  }
  if (view === 'settings') renderSettings();
}

// ---------------------------------------------------------------- selects
function populateSelects() {
  const groups = new Map();
  for (const g of S.meta.groups || []) groups.set(groupKey(g), groupLabel(g));
  for (const v of S.vehicles) groups.set(groupKey(v.group), groupLabel(v.group));
  const gOpts = [...groups.entries()].sort((a, b) => (a[0] === '__none') - (b[0] === '__none') || a[1].localeCompare(b[1]));
  const n = groupCounts();
  for (const id of ['#f-group', '#r-group', '#m-group']) {
    const sel = $(id);
    const cur = sel.value || (id === '#f-group' ? S.fleet.group : id === '#m-group' ? S.map.group : '');
    setHTML(sel, html`<option value="">${groupOptText('', n)}</option>${gOpts.map(([k]) => html`<option value="${k}">${groupOptText(k, n)}</option>`)}`);
    sel.value = gOpts.some(([k]) => k === cur) ? cur : '';
  }
  S.fleet.group = $('#f-group').value;
  S.map.group = $('#m-group').value;
  const typeSel = $('#a-type');
  const types = Object.entries(S.meta.alertTypes).sort((a, b) => SEVS.indexOf(a[1].severity) - SEVS.indexOf(b[1].severity) || a[1].label.localeCompare(b[1].label));
  setHTML(typeSel, html`<option value="">Бүх төрөл</option>${types.map(([k, t]) => html`<option value="${k}">${t.label}</option>`)}`);
  const vehSel = $('#a-veh');
  const counts = new Map();
  for (const v of S.vehicles) counts.set(v.shortName, (counts.get(v.shortName) || 0) + 1);
  const dupes = new Set([...counts].filter(([, n]) => n > 1).map(([k]) => k));
  const vs = [...S.vehicles].sort((a, b) => a.shortName.localeCompare(b.shortName, undefined, { numeric: true }));
  setHTML(vehSel, html`<option value="">Бүх машин</option>${vs.map((v) => html`<option value="${v.imei}">${vehicleOptionLabel(v, dupes)}</option>`)}`);
  syncAlertControls();
  if (S.evidence.f) syncEvControls();
}

/** How many trucks each group has (by groupKey), shown in every group select: "Hangi Urt (34)". */
function groupCounts() {
  const n = new Map();
  for (const v of S.vehicles) n.set(groupKey(v.group), (n.get(groupKey(v.group)) || 0) + 1);
  return n;
}
function groupOptText(k, n) {
  return k ? `${keyLabel(k)} (${fmtNum(n.get(k) || 0)})` : `Бүх бүлэг (${fmtNum(S.vehicles.length)})`;
}
/** Keep the counts in the group selects current when the truck list is refreshed. */
function refreshGroupCounts() {
  const n = groupCounts();
  for (const id of ['#f-group', '#r-group', '#m-group', '#e-group']) {
    for (const o of $(id).options) o.textContent = groupOptText(o.value, n);
  }
}
/** The line next to the page title: the chosen group and how many trucks it has. */
function renderPageSub() {
  const el = $('#page-sub');
  const key = S.view === 'fleet' ? S.fleet.group : S.view === 'map' ? S.map.group : S.view === 'report' ? $('#r-group').value : null;
  if (key === null || !S.vehiclesLoaded) { el.textContent = ''; return; }
  const n = S.vehicles.filter(inGroup(key)).length;
  setHTML(el, key ? html`<b>${keyLabel(key)}</b> бүлэг · ${fmtNum(n)} машин` : html`Бүх бүлэг · ${fmtNum(n)} машин`);
}

// ---------------------------------------------------------------- FLEET view
const SORTERS = {
  name: (a, b) => a.shortName.localeCompare(b.shortName, undefined, { numeric: true }),
  group: (a, b) => groupLabel(a.group).localeCompare(groupLabel(b.group)),
  status: (a, b) => STATUS[a.status].order - STATUS[b.status].order,
  gps: (a, b) => (gpsFault(a) ? 1 : 0) - (gpsFault(b) ? 1 : 0),
  fuel: (a, b) => fuelSortVal(a) - fuelSortVal(b),
  speed: (a, b) => (a.status === 'offline' ? -1 : a.speed ?? -1) - (b.status === 'offline' ? -1 : b.speed ?? -1),
  seen: (a, b) => (a.lastSeen ?? 0) - (b.lastSeen ?? 0),
  alerts: (a, b) => problemScore(a) - problemScore(b),
};
const SORT_DEFAULT_DIR = { name: 1, group: 1, status: 1, gps: -1, fuel: 1, speed: -1, seen: -1, alerts: -1 };
function fuelSortVal(v) {
  if (!v.hasFuel) return -300;
  if (v.fuel?.sensorOk === false) return -100;
  const p = fuelPct(v);
  return p === null ? -200 : p;
}
function fleetFiltered() {
  const f = S.fleet;
  const q = f.q.trim().toLowerCase();
  return S.vehicles.filter((v) => (!q || v._search.includes(q))
    && (!f.group || groupKey(v.group) === f.group)
    && (!f.status || v.status === f.status)
    && (!f.equip || !EQUIP_FILTER[f.equip] || EQUIP_FILTER[f.equip].pass(v))
    && (!f.problems || hasProblem(v)));
}
function renderFleetTiles() {
  const c = { moving: 0, idle: 0, parked: 0, offline: 0, problems: 0 };
  const base = S.vehicles.filter(inGroup(S.fleet.group)); // the numbers follow the chosen group
  for (const v of base) {
    c[v.status]++;
    if (hasProblem(v)) c.problems++;
  }
  const f = S.fleet;
  const tile = (key, label, n, cls, pressed, hint) => html`<button type="button" class="tile ${cls}" data-tile="${key}" aria-pressed="${pressed ? 'true' : 'false'}" title="${hint}">
      <span class="t-num">${fmtNum(n)}</span><span class="t-lab">${label}</span></button>`;
  setHTML($('#fleet-tiles'), html`
    ${tile('all', f.group ? keyLabel(f.group) : 'Бүх машин', base.length, 't-all', !f.status && !f.equip && !f.problems, f.group ? 'Энэ бүлгийн бүх машиныг харуулах' : 'Бүх машиныг харуулах')}
    ${tile('problems', 'Анхаарах', c.problems, c.problems ? 't-problems hot' : 't-problems', f.problems, 'Танилцаагүй ноцтой/сэрэмжлүүлэг анхааруулгатай эсвэл түлшний мэдрэгч нь гэмтэлтэй машин')}
    ${tile('moving', 'Явж байна', c.moving, 'st-moving', f.status === 'moving', 'Одоо явж байгаа')}
    ${tile('idle', 'Асаалттай зогссон', c.idle, 'st-idle', f.status === 'idle', 'Хөдөлгүүр ажиллаж байгаа ч хөдлөхгүй')}
    ${tile('parked', 'Зогсоолд', c.parked, 'st-parked', f.status === 'parked', 'Хөдөлгүүр унтраастай')}
    ${tile('offline', 'Холбогдоогүй', c.offline, 'st-offline', f.status === 'offline', 'Мэдээлэл ирэхгүй байна')}
  `);
  renderFleetEquip(base);
}
/** Equipment: how many GPS trackers and fuel sensors work, are broken (and why) or could not be
 *  checked. Each number filters the list below. */
function renderFleetEquip(base = S.vehicles) {
  const n = Object.fromEntries(Object.keys(EQUIP_FILTER).map((k) => [k, 0]));
  const gpsWhy = new Map();
  const fuelWhy = new Map();
  const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1);
  for (const v of base) {
    for (const [k, e] of Object.entries(EQUIP_FILTER)) if (e.pass(v)) n[k]++;
    if (v.gpsFault) bump(gpsWhy, GPS_WHY[v.gpsFault.code] || 'Ажиллахгүй');
    if (fuelEquip(v) === 'bad') bump(fuelWhy, v.fuel?.fault?.short || 'Дохиогүй');
  }
  const on = S.fleet.equip;
  const item = (key, tone, label, hint) => (n[key]
    ? html`<button type="button" class="eq-item ${tone}" data-equip="${key}" aria-pressed="${on === key ? 'true' : 'false'}" title="${hint}"><b>${fmtNum(n[key])}</b> ${label}</button>`
    : html`<span class="eq-item zero"><b>0</b> ${label}</span>`);
  const why = (m) => (m.size ? html`<span class="eq-why">${[...m].sort((a, b) => b[1] - a[1]).map(([k, c]) => html`<span>${k}: <b>${fmtNum(c)}</b></span>`)}</span>` : '');
  setHTML($('#fleet-equip-body'), html`<div class="eq-rows">
    <div class="eq-row"><span class="eq-name">GPS трекер</span>
      ${item('gps-ok', 'good', 'ажиллаж байна', 'GPS трекер нь ажиллаж байгаа машинууд')}
      ${item('gps-bad', 'bad', 'ажиллахгүй', 'GPS трекер ажиллахгүй: 6 цаг ба түүнээс удаан мэдээлэлгүй, байршилгүй мэдээлдэг, эсвэл машины тэжээлгүй явж байгаа')}
      ${why(gpsWhy)}</div>
    <div class="eq-row"><span class="eq-name">Түлшний мэдрэгч</span>
      ${item('fuel-ok', 'good', 'ажиллаж байна', 'Түлшний мэдрэгч нь түвшин зөв заадаг машинууд')}
      ${item('fuel-bad', 'bad', 'гэмтэлтэй', 'Түлшний мэдрэгч гэмтэлтэй: дохиогүй, заалт нь хөдлөхгүй, 10 В-д гацсан, эсвэл савнаас их заадаг')}
      ${item('fuel-unchecked', 'warn', 'шалгагдаагүй', 'Трекер мэдээлэл илгээхгүй, эсвэл тогтвортой заалт хараахан алга')}
      ${item('fuel-none', 'mute', 'суулгаагүй', 'Түлшний мэдрэгч суулгаагүй машинууд')}
      ${why(fuelWhy)}</div>
  </div>`);
}
function renderFleet() {
  renderFleetTiles();
  const body = $('#fleet-body');
  const empty = $('#fleet-empty');
  $$('.fleet-tbl th').forEach((th) => {
    const b = th.querySelector('button');
    const on = b && b.dataset.sort === S.fleet.sort;
    th.setAttribute('aria-sort', on ? (S.fleet.dir > 0 ? 'ascending' : 'descending') : 'none');
  });
  if (!S.vehiclesLoaded) {
    body.innerHTML = '';
    empty.hidden = false;
    setHTML(empty, S.vehiclesError
      ? emptyState('wifi-off', 'Машинуудыг ачаалж чадсангүй', S.vehiclesError, { id: 'retry-vehicles', label: 'Дахин оролдох' })
      : html`<div class="empty"><span class="spinner"></span><b>Машинуудыг ачаалж байна…</b></div>`);
    $('#f-count').textContent = '';
    return;
  }
  const f = S.fleet;
  const list = fleetFiltered();
  const cmp = SORTERS[f.sort] || SORTERS.alerts;
  list.sort((a, b) => cmp(a, b) * f.dir || SORTERS.name(a, b));
  const total = f.group ? S.vehicles.filter(inGroup(f.group)).length : S.vehicles.length;
  $('#f-count').textContent = list.length === total ? `${fmtNum(total)} машин` : `${fmtNum(total)}-аас ${fmtNum(list.length)}`;
  renderPageSub();
  if (!list.length) {
    body.innerHTML = '';
    empty.hidden = false;
    setHTML(empty, emptyState('search', S.vehicles.length ? 'Шүүлтүүрт тохирох машин алга' : 'Машин алга байна', S.vehicles.length ? 'Хайлт эсвэл шүүлтүүрээ цэвэрлээд үзнэ үү.' : 'Программ GPS серверээс машинуудын жагсаалтыг хараахан аваагүй байна.', S.vehicles.length ? { id: 'clear-fleet', label: 'Шүүлтүүр цэвэрлэх' } : null));
    return;
  }
  empty.hidden = true;
  const t = now();
  setHTML(body, html`${list.map((v) => {
    const sev = topSev(v);
    const gf = gpsFault(v);
    return html`<tr data-imei="${v.imei}" tabindex="0" class="${sev ? 'sev-' + sev : ''}${v.status === 'offline' ? ' is-off' : ''}">
      <td class="c-name"><div class="vname">${v.shortName}</div><div class="vsub"><span class="d-only">${[v.plate, v.device].filter(Boolean).join(' · ')}</span><span class="m-only"><span class="st-txt st-${v.status}">${STATUS[v.status].label}</span> · ${relSpan(v.lastSeen)}</span></div>${gf ? html`<div class="vsub gps-bad m-only">GPS: ${gf}</div>` : ''}</td>
      <td class="c-group">${groupLabel(v.group)}</td>
      <td class="c-status">${statusPill(v)}</td>
      <td class="c-gps">${gf ? html`<span class="eq-txt bad">Ажиллахгүй</span><div class="vsub">${gf}</div>` : html`<span class="eq-txt ok">Ажиллаж байна</span>`}</td>
      <td class="c-fuel">${fuelCell(v)}</td>
      <td class="c-speed num">${v.status === 'offline' || v.speed === null ? html`<span class="muted">—</span>` : `${fmtNum(v.speed)} км/ц`}</td>
      <td class="c-seen">${relSpan(v.lastSeen)}${v.lastSeen && t - v.lastSeen > 30 * 864e5 ? html`<div class="vsub">${fmtTime(v.lastSeen, t)}</div>` : ''}</td>
      <td class="c-alerts"><span class="badges">${alertBadges(v.activeAlerts, v.muted)}</span></td>
    </tr>`;
  })}`);
}

// ---------------------------------------------------------------- MAP view
let mapObj = null;
const markers = new Map();
let mapFitted = false;
const TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const TILE_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>';
// Street map (OpenStreetMap) or satellite photo (Esri World Imagery, free, no key) with Esri
// roads and place names on top. The choice is remembered in this browser.
const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services';
const BASE_KEY = 'fuel_map_base';
function addBaseLayers(map, position = 'topright') {
  let cur = 'map';
  try { if (localStorage.getItem(BASE_KEY) === 'satellite') cur = 'satellite'; } catch { /* private window */ }
  // Esri has photos down to about zoom 16 over the Gobi; past that it serves grey "Map data not yet
  // available" tiles, so zoom 17+ enlarges the zoom-16 photo instead.
  const nat = { maxZoom: 19, maxNativeZoom: 16 };
  const layers = {
    map: L.tileLayer(TILE_URL, { maxZoom: 19, attribution: TILE_ATTR, keepBuffer: 4 }),
    satellite: L.layerGroup([
      L.tileLayer(`${ESRI}/World_Imagery/MapServer/tile/{z}/{y}/{x}`, { ...nat, attribution: 'Esri, Maxar, Earthstar Geographics' }),
      L.tileLayer(`${ESRI}/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}`, { ...nat, opacity: 0.7 }),
      L.tileLayer(`${ESRI}/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}`, nat),
    ]),
  };
  layers[cur].addTo(map);
  const Switch = L.Control.extend({
    onAdd() {
      const box = L.DomUtil.create('div', 'leaflet-bar base-switch');
      const btns = [['map', 'Газрын зураг'], ['satellite', 'Хиймэл дагуул']].map(([key, label]) => {
        const b = L.DomUtil.create('button', '', box);
        b.type = 'button';
        b.textContent = label;
        b.dataset.key = key;
        return b;
      });
      const paint = () => btns.forEach((b) => b.setAttribute('aria-pressed', b.dataset.key === cur ? 'true' : 'false'));
      btns.forEach((b) => L.DomEvent.on(b, 'click', (e) => {
        L.DomEvent.stop(e);
        if (b.dataset.key === cur) return;
        map.removeLayer(layers[cur]);
        cur = b.dataset.key;
        layers[cur].addTo(map);
        try { localStorage.setItem(BASE_KEY, cur); } catch { /* private window */ }
        paint();
      }));
      L.DomEvent.disableClickPropagation(box);
      paint();
      return box;
    },
  });
  new Switch({ position }).addTo(map);
}
function ensureMap() {
  if (mapObj) return true;
  if (!window.L) {
    const err = $('#map-error');
    err.hidden = false;
    setHTML(err, emptyState('map', 'Газрын зургийг ачаалж чадсангүй', 'Газрын зургийг ачаалахад интернэт холболт шаардлагатай. Бусад бүх зүйл интернэтгүй ажиллана.'));
    return false;
  }
  // canvas draws hundreds of trail lines and dots far faster than one SVG element each
  mapObj = L.map('map', { zoomControl: true, worldCopyJump: false, preferCanvas: true }).setView([46.8, 103.8], 5);
  addBaseLayers(mapObj, 'topleft');
  S.trailLayer = L.layerGroup().addTo(mapObj);
  if (S.map.trail) setTimeout(() => loadTrails(), 0);
  S.placesLayer = L.layerGroup().addTo(mapObj);
  drawPlaces(S.placesLayer);
  followPlaces(mapObj);
  return true;
}
// ---- named places (admin web: Газрууд) -----------------------------------------------------
// Our НАБТ, fuel stations, terminals, border ports, mines and parking, drawn under the trucks on
// both maps: a small square in the kind's colour and the name beside it. Names show from zoom 8
// in; where two overlap only the more important one stays.
const PLACE_KIND = {
  base: 'Манай бааз / НАБТ', fuel: 'ШТС', terminal: 'Терминал / НАБТ', border: 'Боомт', mine: 'Уурхай', parking: 'Зогсоол', other: 'Газар',
};
const PLACE_RANK = { base: 0, fuel: 1, border: 2, terminal: 3, mine: 4, parking: 5, other: 6 };
const PLACE_GLYPH = {
  fuel: '<path d="M3 13V3.5A1.5 1.5 0 0 1 4.5 2h4A1.5 1.5 0 0 1 10 3.5V13M2 13h9M10 6h1.2a1 1 0 0 1 1 1v3.3a.9.9 0 0 0 1.8 0V5.5L12.2 3.7M4.5 5.5h4"/>',
  border: '<path d="M3.5 14V2.5M3.5 3h7.5l-1.8 2.8L11 8.5H3.5"/>',
  mine: '<path d="M3 13 9.5 6.5M4.5 4.2C6.8 2.3 10 2.2 12.5 3.5c1.3 2.5 1.2 5.7-.7 8M8.2 3.3l4.5 4.5"/>',
  parking: '<path d="M5.5 13V3h3a2.7 2.7 0 0 1 0 5.4h-3"/>',
  base: '<path d="M2 13V5.5L8 2.5l6 3V13M4.5 13V8.5h7V13M4.5 10.7h7"/>',
  terminal: '<path d="M2 13V5.5L8 2.5l6 3V13M4.5 13V8.5h7V13M4.5 10.7h7"/>',
  other: '<circle cx="8" cy="8" r="2.5"/>',
};
const PLACE_LABEL_ZOOM = 8;
function placeIcon(p) {
  const kind = PLACE_KIND[p.kind] ? p.kind : 'other';
  return L.divIcon({
    className: 'pl-wrap',
    html: `<div class="pl pl-${kind}" data-rank="${PLACE_RANK[kind]}"><span class="pl-sq"><svg viewBox="0 0 16 16">${PLACE_GLYPH[kind]}</svg></span><span class="pl-name">${esc(p.name)}</span></div>`,
    iconSize: [18, 18],
    iconAnchor: [9, 9],
  });
}
function drawPlaces(layer) {
  if (!layer) return;
  layer.clearLayers();
  for (const p of S.places) {
    if (!validLatLng(p)) continue;
    L.marker([p.lat, p.lng], { icon: placeIcon(p), title: `${p.name} · ${PLACE_KIND[p.kind] || PLACE_KIND.other}`, keyboard: false, zIndexOffset: -1000 }).addTo(layer);
  }
}
// hides the names when zoomed far out, and a name that would cover a more important one
function declutterPlaces(map) {
  const box = map.getContainer();
  box.classList.toggle('pl-far', map.getZoom() < PLACE_LABEL_ZOOM);
  const names = $$('.pl-name', box);
  names.forEach((n) => (n.style.visibility = ''));
  const kept = [];
  names
    .map((n) => ({ n, rank: Number(n.parentElement.dataset.rank), r: n.getBoundingClientRect() }))
    .filter((x) => x.r.width > 0)
    .sort((a, b) => a.rank - b.rank)
    .forEach(({ n, r }) => {
      if (kept.some((k) => r.left < k.right + 4 && r.right + 4 > k.left && r.top < k.bottom + 2 && r.bottom + 2 > k.top)) n.style.visibility = 'hidden';
      else kept.push(r);
    });
}
function followPlaces(map) {
  let frame = 0;
  const sync = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => declutterPlaces(map)); };
  map.on('zoomend moveend layeradd', sync);
  sync();
}
async function loadPlaces() {
  try {
    const r = await api('/api/places');
    S.places = Array.isArray(r?.places) ? r.places : [];
  } catch { return; } // the map works without them
  drawPlaces(S.placesLayer);
  drawPlaces(S.detail?.placesLayer);
}
function mapFilterPass(v) {
  const f = S.map.filter;
  if (f === 'all') return true;
  if (f === 'problems') return hasProblem(v);
  return v.status === f;
}
const mapGroupPass = (v) => inGroup(S.map.group)(v);
const sevZ = (v) => (topSev(v) === 'critical' ? 2000 : topSev(v) === 'warning' ? 1000 : v.status === 'offline' ? -500 : 0);
const isSel = (v) => S.map.sel === v.imei;
function markerKey(v) { return [v.status, topSev(v) || '', Math.round((v.angle || 0) / 10), isSel(v) ? 's' : ''].join('|'); }
function markerIcon(v) {
  const sev = topSev(v);
  const arrow = v.status === 'moving' ? `<svg class="mk-arrow" viewBox="0 0 24 24" style="transform:rotate(${Math.round(v.angle || 0)}deg)"><path d="M12 2.5l5.5 13-5.5-3.2-5.5 3.2z"/></svg>` : '';
  const sz = isSel(v) ? 30 : 20;
  return L.divIcon({ className: 'mk-wrap', html: `<div class="mk st-${v.status}${sev ? ' ring-' + sev : ''}${isSel(v) ? ' sel' : ''}">${arrow}</div>`, iconSize: [sz, sz], iconAnchor: [sz / 2, sz / 2], popupAnchor: [0, -sz / 2], tooltipAnchor: [sz / 2, 0] });
}
function popupHtml(v) {
  if (!v) return '';
  return html`<div class="pop">
    <div class="pop-title">${v.shortName}</div>
    <div class="pop-sub">${groupLabel(v.group)}${v.device ? ' · ' + v.device : ''}</div>
    <div class="pop-row">${statusPill(v)}${v.status === 'moving' && v.speed !== null ? html`<b>${fmtNum(v.speed)} км/ц</b>` : ''}</div>
    <div class="pop-row">${fuelCell(v)}</div>
    <div class="pop-row muted">Сүүлийн мэдээ: ${fmtRel(v.lastSeen, now())}</div>
    <div class="pop-row"><span class="badges">${alertBadges(v.activeAlerts, v.muted)}</span><button type="button" class="btn small primary" data-open="${v.imei}">Дэлгэрэнгүй${icon('chevron')}</button></div>
  </div>`.s;
}
function renderMap() {
  renderMapList();
  renderPageSub();
  if (!ensureMap()) return;
  const shown = new Set();
  for (const v of S.vehicles) {
    if (!validLatLng(v) || ((!mapFilterPass(v) || !mapGroupPass(v)) && !isSel(v))) continue;
    shown.add(v.imei);
    let m = markers.get(v.imei);
    const key = markerKey(v);
    const z = isSel(v) ? 5000 : sevZ(v);
    if (!m) {
      const imei = v.imei;
      m = L.marker([v.lat, v.lng], { icon: markerIcon(v), title: v.shortName, alt: v.shortName, riseOnHover: true, zIndexOffset: z });
      m.bindPopup(() => popupHtml(S.byImei.get(imei)), { maxWidth: 300, minWidth: 230 });
      m.on('click', () => { if (S.map.sel !== imei) selectOnMap(imei, false); });
      m._key = key;
      m.addTo(mapObj);
      markers.set(v.imei, m);
    } else {
      m.setLatLng([v.lat, v.lng]);
      if (m._key !== key) { m.setIcon(markerIcon(v)); m._key = key; }
      m.setZIndexOffset(z);
      if (m.isPopupOpen()) m.getPopup().update();
    }
    const label = S.map.names || isSel(v);
    if (label && !m.getTooltip()) m.bindTooltip(esc(v.shortName), { permanent: true, direction: 'right', className: 'mk-label' });
    else if (!label && m.getTooltip()) m.unbindTooltip();
  }
  for (const [imei, m] of markers) if (!shown.has(imei)) { m.remove(); markers.delete(imei); }
  drawTrails(shown);
  if (!mapFitted && S.vehiclesLoaded) { fitMap(); mapFitted = true; }
  $$('#map-filter button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.f === S.map.filter)));
  $('#map-names').checked = !!S.map.names;
}
// ---- trails: where each truck went in the last 6 h / 24 h / 3 days ----------------------------
// One colour per truck (the colour has no other meaning), a ring where it started and a square
// where it stood 20 min or more. The selected truck's trail is drawn bold, the rest faded.
const TRAIL_COLORS = ['#1f6fd1', '#d1361f', '#1f9e55', '#8a3ffc', '#e07800', '#0f8b8d', '#c0267a', '#5b6b00', '#6f4e37', '#2a2f8f'];
function trailColor(imei) {
  const k = S.map.trailPick.indexOf(String(imei));
  if (k >= 0) return TRAIL_COLORS[k % TRAIL_COLORS.length];
  let h = 0;
  for (const ch of String(imei)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return TRAIL_COLORS[h % TRAIL_COLORS.length];
}
let trailReq = 0;
async function loadTrails(force = false) {
  const h = S.map.trail === 'day' ? `day:${trailDayValue()}` : Number(S.map.trail) || 0;
  if (!h) { S.trails = null; drawTrails(); renderMapList(); return; }
  if (!force && S.trails?.hours === h && Date.now() - S.trails.loadedAt < 5 * 60e3) { drawTrails(); return; }
  const q = S.map.trail === 'day' ? `dayFrom=${new Date(`${trailDayValue()}T00:00:00`).getTime()}` : `hours=${h}`;
  const req = ++trailReq;
  const sel = $('#map-trail');
  sel?.classList.add('loading');
  try {
    const data = await api(`/api/tracks?${q}`, { timeout: 90000 });
    if (req !== trailReq) return;
    const first = !S.trails || S.trails.hours !== h;
    S.trails = { hours: h, loadedAt: Date.now(), byImei: new Map((data?.tracks || []).map((t) => [String(t.imei), t])) };
    if (first) { drawTrails(); fitMap(); }
  } catch (e) {
    if (req === trailReq) toast({ sev: 'warning', title: 'Явсан замыг ачаалж чадсангүй', body: e?.message || '' });
  } finally {
    if (req === trailReq) sel?.classList.remove('loading');
  }
  drawTrails();
  renderMapList();
}
/** The chosen day for 'Өдөр': today unless another day was picked. */
function trailDayValue() {
  if (S.map.trailDay) return S.map.trailDay;
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function drawTrails(shown = null) {
  if (!S.trailLayer) return;
  S.trailLayer.clearLayers();
  if (!S.map.trail || !S.trails) return;
  const show = shown || new Set(markers.keys());
  const sel = S.map.sel;
  // trucks picked with "Зам" in the list: only those (and the selected one); none picked: all shown
  const pick = S.map.trailPick;
  for (const [imei, t] of S.trails.byImei) {
    if (!show.has(imei)) continue;
    if (pick.length && !pick.includes(imei) && sel !== imei) continue;
    const v = S.byImei.get(imei);
    const name = v?.shortName || imei;
    const c = trailColor(imei);
    const on = !sel || sel === imei;
    const pts = (t.pts || []).map((p) => [p[1], p[2]]);
    if (pts.length > 1) {
      // road stretches solid; a stretch after a GPS silence (p[3] = 1) dashed and thin: the truck
      // went from A to B but the path between is unknown
      const roads = [[]];
      const gaps = [];
      (t.pts || []).forEach((p, i) => {
        if (p[3] && i > 0) { gaps.push([pts[i - 1], pts[i]]); roads.push([]); }
        roads[roads.length - 1].push(pts[i]);
      });
      const tip = esc(`${name} · ${fmtNum(t.km)} км · ${fmtTime(t.pts[0][0], now())}-с хойш`);
      L.polyline(roads.filter((r) => r.length > 1), { color: c, weight: sel === imei ? 5 : 3, opacity: on ? 0.85 : 0.18 })
        .bindTooltip(tip, { sticky: true })
        .on('click', () => selectOnMap(imei, false))
        .addTo(S.trailLayer);
      if (gaps.length) L.polyline(gaps, { color: c, weight: 2, dashArray: '4 8', opacity: on ? 0.7 : 0.15 })
        .bindTooltip(esc(`${name}: GPS мэдээгүй хэсэг`), { sticky: true })
        .addTo(S.trailLayer);
      L.circleMarker(pts[0], { radius: 5, color: c, weight: 2, fillColor: cssVar('--surface'), opacity: on ? 1 : 0.25, fillOpacity: on ? 1 : 0.25 })
        .bindTooltip(esc(`${name}: эхэлсэн ${fmtFull(t.pts[0][0])}`))
        .addTo(S.trailLayer);
    }
    if (on) for (const [t0, t1, lat, lng] of t.stops || []) {
      L.marker([lat, lng], { icon: L.divIcon({ className: '', html: `<i class="trail-stop" style="border-color:${c}"></i>`, iconSize: [10, 10], iconAnchor: [5, 5] }), keyboard: false, zIndexOffset: -1000 })
        .bindTooltip(esc(`${name}: зогссон ${fmtFull(t0)} – ${fmtFull(t1)} (${fmtDur(t1 - t0)})`))
        .addTo(S.trailLayer);
    }
  }
}

function fitMap() {
  if (!mapObj) return;
  const pts = [...markers.values()].map((m) => m.getLatLng());
  // with trails on, the whole of every shown trail fits too
  if (S.map.trail && S.trailLayer) S.trailLayer.eachLayer((l) => { if (l.getBounds) { const b = l.getBounds(); if (b.isValid()) pts.push(b.getNorthEast(), b.getSouthWest()); } });
  if (!pts.length) return;
  if (pts.length === 1) mapObj.setView(pts[0], 12);
  else mapObj.fitBounds(L.latLngBounds(pts), { padding: [40, 40], maxZoom: 12 });
}
/** Search text and a truck's searchable text, both without spaces or dashes, so "3214 уеу",
 *  "3214УЕУ" and "3214-УЕУ" find the same truck. */
const squash = (t) => String(t || '').toLowerCase().replace(/[\s\-_.]+/g, '');
/** The trucks listed beside the map: the chosen group and status, narrowed by the search text.
 *  While searching, plates that start with the text come first. */
function mapListed() {
  const q = squash(S.map.q);
  let list = S.vehicles.filter((v) => mapGroupPass(v) && mapFilterPass(v));
  if (q) {
    list = list.filter((v) => squash(v._search).includes(q));
    const starts = (v) => (squash(v.shortName).startsWith(q) || squash(v.plate).startsWith(q) ? 0 : 1);
    list.sort((a, b) => starts(a) - starts(b) || SORTERS.name(a, b));
  } else {
    list.sort((a, b) => problemScore(b) - problemScore(a) || STATUS[a.status].order - STATUS[b.status].order || SORTERS.name(a, b));
  }
  return list;
}
const MAP_LIST_MAX = 300;
function renderMapList() {
  const box = $('#map-list');
  const all = mapListed();
  const list = all.slice(0, MAP_LIST_MAX);
  S.map.active = clamp(S.map.active, 0, Math.max(0, list.length - 1));
  const q = S.map.q.trim();
  $('#map-count').textContent = S.vehiclesLoaded ? (q ? `“${q}”: ${fmtNum(all.length)} машин олдлоо` : `${fmtNum(all.length)} машин`) : 'Ачаалж байна…';
  if (S.vehiclesLoaded && !all.length) {
    setHTML(box, html`<div class="ml-empty">${q ? html`<b>“${q}” олдсонгүй</b><span>Улсын дугаарын тоог бичээд үзнэ үү. Бүлэг, төлөвийн шүүлтүүрийг “Бүгд” болгоно уу.</span>` : html`<b>Энэ шүүлтүүрт машин алга</b>`}</div>`);
    return;
  }
  setHTML(box, html`${list.map((v, i) => {
    const sev = topSev(v);
    const pct = v.hasFuel ? fuelPct(v) : null;
    const where = validLatLng(v);
    const sub = v.status === 'moving' && v.speed !== null ? `${fmtNum(v.speed)} км/ц` : STATUS[v.status].label;
    const picked = S.map.trailPick.includes(v.imei);
    const pickBtn = S.map.trail ? html`<button type="button" class="ml-pick" data-pick="${v.imei}" aria-pressed="${picked ? 'true' : 'false'}" title="Зөвхөн сонгосон машинуудын замыг зурах" ${picked ? raw(`style="background:${trailColor(v.imei)};border-color:${trailColor(v.imei)};color:#fff"`) : ''}>Зам</button>` : '';
    return html`<div class="ml-item"><button type="button" class="ml-row${isSel(v) ? ' sel' : ''}${q && i === S.map.active ? ' active' : ''}${where ? '' : ' nopos'}" role="option" aria-selected="${isSel(v) ? 'true' : 'false'}" data-locate="${v.imei}" title="${where ? 'Газрын зураг дээр харуулах' : 'Байршил ирээгүй'}">
      <i class="ml-dot st-${v.status}${sev ? ' ring-' + sev : ''}" aria-hidden="true"></i>
      <span class="ml-main"><b>${v.shortName}</b><small>${groupLabel(v.group)} · ${where ? sub : 'байршилгүй'}</small></span>
      <span class="ml-side">${pct !== null ? html`<span class="ml-fuel${pct < 15 ? ' low' : ''}">${fmtNum(clamp(pct, 0, 100))}%</span>` : ''}${sev ? html`<span class="badges">${alertBadges(v.activeAlerts, v.muted)}</span>` : ''}</span>
    </button>${pickBtn}</div>`;
  })}${all.length > list.length ? html`<div class="ml-more muted small">Эхний ${fmtNum(MAP_LIST_MAX)}-г харуулж байна. Хайлтаа нарийсгана уу.</div>` : ''}`);
}
/** Show one truck on the map: fly to it, ring it and open its card. A filter that hides it is
 *  cleared first so the truck the user asked for is always on the map. */
function selectOnMap(imei, fly = true) {
  const v = S.byImei.get(String(imei));
  if (!v) return;
  if (!validLatLng(v)) {
    toast({ sev: 'warning', title: `${v.shortName}: байршил алга`, body: 'Энэ машины GPS трекер байршил илгээгээгүй байна.' });
    return;
  }
  if (!mapFilterPass(v) || !mapGroupPass(v)) {
    S.map.filter = 'all';
    if (!mapGroupPass(v)) { S.map.group = ''; $('#m-group').value = ''; saveView('mapGroup', ''); }
    saveView('mapFilter', 'all');
    renderPageSub();
  }
  S.map.sel = v.imei;
  renderMap();
  const m = markers.get(v.imei);
  if (m && fly) {
    mapObj.flyTo(m.getLatLng(), Math.max(mapObj.getZoom(), 13), { duration: 0.6 });
    mapObj.once('moveend', () => { if (S.map.sel === v.imei) m.openPopup(); });
  }
  const row = $(`#map-list [data-locate="${v.imei}"]`);
  if (row) row.scrollIntoView({ block: 'nearest' });
}

// ---------------------------------------------------------------- ALERTS view
let alertsReq = 0;
function syncAlertControls() {
  const f = S.alerts.f;
  $$('#a-sev button').forEach((b) => b.setAttribute('aria-pressed', String(f.sev.includes(b.dataset.sev))));
  const typeSel = $('#a-type');
  typeSel.value = f.type;
  if (typeSel.value !== f.type) f.type = '';
  const vehSel = $('#a-veh');
  if (f.imei && !vehSel.querySelector(`option[value="${CSS.escape(f.imei)}"]`)) {
    const o = document.createElement('option');
    o.value = f.imei;
    o.textContent = vName(f.imei);
    vehSel.append(o);
  }
  vehSel.value = f.imei;
  const rangeSel = $('#a-range');
  rangeSel.value = String(f.range);
  if (rangeSel.value !== String(f.range)) { f.range = 72; rangeSel.value = '72'; }
  $('#a-unacked').checked = !!f.unacked;
  const who = f.imei ? vName(f.imei) : null;
  $('#a-ackall').title = who ? `${who} машины бүх нээлттэй анхааруулгатай танилцсан гэж тэмдэглэх` : 'Бүх машины бүх нээлттэй анхааруулгатай танилцсан гэж тэмдэглэх';
}
function saveAlertFilters() { S.alerts.temp = null; saveView('alertFilters', S.alerts.f); }
/** Show the Alerts view with a shortcut's filter, without replacing the saved filters. */
function showTempAlerts(f, label) {
  S.alerts.f = { ...S.alerts.f, ...f };
  S.alerts.temp = { label };
  S.alerts.loaded = false;
  S.alerts.list = [];
  const already = S.view === 'alerts';
  nav('alerts');
  if (already) { syncAlertControls(); loadAlerts(); }
}
function restoreAlertFilters(reload = true) {
  S.alerts.temp = null;
  S.alerts.f = savedAlertFilters();
  S.alerts.loaded = false;
  S.alerts.list = [];
  if (reload && S.view === 'alerts') { syncAlertControls(); loadAlerts(); }
}
function renderTempChip() {
  const el = $('#a-temp');
  if (!el) return;
  const t = S.alerts.temp;
  el.hidden = !t;
  if (t) setHTML(el, html`<span>Харуулж байна: <b>${t.label}</b></span><button type="button" class="link" data-action="alerts-show-saved">Өөрийн шүүлтүүрийг харуулах</button>`);
}
/** Query parameters for the Alerts view's filter: the list and its Excel download use the same. */
function alertFilterParams(f) {
  const p = new URLSearchParams();
  if (f.sev.length < SEVS.length) p.set('severity', f.sev.join(','));
  if (f.type) p.set('type', f.type);
  if (f.imei) p.set('imei', f.imei);
  if (f.unacked) p.set('unacked', '1');
  p.set('since', String(Math.round(now() - f.range * HOUR)));
  return p;
}
/** Excel of every alert the filter matches, not only the ones loaded on screen. */
function downloadAlertsExcel(link) {
  if (!S.alerts.f.sev.length) {
    toast({ sev: 'warning', title: 'Дор хаяж нэг зэрэглэл сонгоно уу', body: 'Дээрх Ноцтой / Сэрэмжлүүлэг / Мэдээлэл товчийг ашиглана уу.' });
    return;
  }
  link.setAttribute('href', '/api/export/alerts.xlsx?' + alertFilterParams(S.alerts.f).toString());
  downloadExcel(link);
}
async function loadAlerts(append = false) {
  const st = S.alerts;
  const f = st.f;
  if (!f.sev.length) { st.list = []; st.hasMore = false; st.loaded = true; renderAlerts(); return; }
  const p = alertFilterParams(f);
  p.set('limit', '200');
  if (append && st.list.length) p.set('until', String(st.list[st.list.length - 1].t));
  if (!append) keepInList.clear(); // a fresh list: reviewed cards follow the filter again
  const req = ++alertsReq;
  st.loading = true;
  $('#alert-list').classList.add('is-loading');
  if (!st.list.length) renderAlerts();
  try {
    const data = await api('/api/alerts?' + p.toString());
    if (req !== alertsReq) return;
    const list = (Array.isArray(data) ? data : []).map(normAlert);
    for (const a of list) S.seen.add(a.id);
    if (append) {
      const ids = new Set(st.list.map((a) => a.id));
      const add = list.filter((a) => !ids.has(a.id));
      st.list = st.list.concat(add);
      st.hasMore = list.length >= 200 && add.length > 0;
    } else {
      st.list = list;
      st.hasMore = list.length >= 200;
    }
    st.error = null;
    st.loaded = true;
    st.loadedAt = Date.now();
    markServer(true);
  } catch (e) {
    if (req !== alertsReq) return;
    st.error = e.message;
    markServer(false, e);
    if (st.list.length) toast({ sev: 'warning', title: 'Анхааруулгыг ачаалж чадсангүй', body: e.message });
  } finally {
    if (req === alertsReq) {
      st.loading = false;
      $('#alert-list').classList.remove('is-loading');
      renderAlerts();
    }
  }
}
function alertItem(a, { compact = false } = {}) {
  const ti = typeInfo(a.type);
  const sev = a.severity;
  const amt = fuelAmount(a.amountMv, calFor(a.imei), a.amountL);
  const isNew = S.alerts.newIds.has(a.id);
  const sign = a.type === 'refuel' ? '+' : a.type === 'fuel_drain' ? '−' : '';
  const span = isNum(a.fromT) && isNum(a.t) && a.fromT < a.t - 60e3 ? a.t - a.fromT : null;
  return html`<article class="al sev-${sev} t-${a.type}${a.acked ? ' acked' : ''}${isNew ? ' is-new' : ''}" data-id="${a.id}" data-imei="${a.imei}" data-t="${a.t ?? ''}" tabindex="0" aria-label="${SEV_LABEL[sev]}: ${a.title || ti.label}, ${aName(a)}">
    <div class="al-ico" title="${SEV_LABEL[sev]}">${icon(TYPE_ICON[a.type] || SEV_ICON[sev])}</div>
    <div class="al-main">
      <div class="al-top">
        ${compact ? '' : html`<b class="al-veh">${aName(a)}</b>`}
        <span class="al-title">${a.title || ti.label}</span>
        ${a.ongoing ? html`<span class="tag ongoing">Үргэлжилж байна</span>` : ''}
        ${(a.type === 'fuel_drain' || a.type === 'auto_check') && a.verdict !== 'unchecked' ? html`<span class="tag verdict v-${a.verdict}">${VERDICTS[a.verdict]}</span>` : ''}
        ${officerMark(a)}
        ${a.historical ? html`<span class="tag hist" title="Өмнөх мэдээллийг нөхөх үед олдсон — мэдэгдэл илгээгээгүй.">Түүх</span>` : ''}
        ${isNew ? html`<span class="tag new">Шинэ</span>` : ''}
      </div>
      <div class="al-meta">
        <span class="sev-label sev-${sev}">${SEV_LABEL[sev]}</span><span class="sep">·</span><span>${ti.label}</span><span class="sep">·</span>
        <time datetime="${isNum(a.t) ? new Date(a.t).toISOString() : ''}" title="${fmtFull(a.t)}">${fmtTime(a.t, now())}</time>
        <span class="muted">(${isNum(a.t) ? relSpan(a.t) : ''})</span>
        ${span ? html`<span class="muted">· ${fmtDur(span)} хугацаанд</span>` : ''}
      </div>
      ${a.detail ? html`<div class="al-detail">${a.detail}</div>` : ''}
      ${REVIEW_TYPES.includes(a.type) ? reviewControls(a) : ''}
    </div>
    ${amt ? html`<div class="al-amt t-${a.type}"><b>${sign}${amt.main}</b><small>${amt.sub}</small></div>` : html`<div class="al-amt"></div>`}
    <div class="al-act">${a.acked
      ? html`<span class="acked-mark" title="Танилцсан">${icon('check')}<span>Танилцсан</span></span>`
      : html`<button type="button" class="btn small js-ack" data-id="${a.id}" title="Танилцсан гэж тэмдэглэх">${icon('check')}<span class="hide-sm">Танилцлаа</span></button>`}
      ${S.mode !== 'cloud' && isTheft(a) ? html`<a class="btn small al-ev" href="${evidenceUrl([a.id])}" target="_blank" rel="noopener" title="Энэ тохиолдлын нотлох баримтын хуудсыг хэвлэхээр нээх">${icon('evidence')}<span class="hide-sm">Нотлох баримт</span></a>` : ''}</div>
  </article>`;
}
/** "Автомат шалгалт" next to a verdict the officer gave (a person's click replaces it). */
function officerMark(a) {
  return a.reviewedBy === 'officer' && a.verdict !== 'unchecked'
    ? html`<span class="tag hist" title="Автомат шалгалт шийдсэн. Та өөр товч дарвал таны дүгнэлтээр солигдоно.">Автомат шалгалт</span>`
    : '';
}
/** Verdict buttons (fuel drains) and a note field on refuel / fuel drain alerts; both are saved
 *  on the server and written to the Excel fuel ledger. */
function reviewControls(a) {
  const drain = a.type === 'fuel_drain' || a.type === 'auto_check';
  const vb = (v, label, title) => html`<button type="button" class="js-verdict v-${v}" data-id="${a.id}" data-v="${v}" aria-pressed="${String(a.verdict === v)}" title="${title}">${label}</button>`;
  return html`<div class="al-review" data-id="${a.id}">
    ${drain ? html`<div class="seg small verdict-seg" role="group" aria-label="Таны дүгнэлт">
      ${vb('confirmed', 'Хулгай батлагдсан', 'Та шалгасан: түлш үнэхээр хулгайлагдсан эсвэл алдагдсан')}
      ${vb('moved', 'Шилжүүлсэн', 'Түлшийг өөр машин, халаагуурын сав, канистр руу өгсөн: хулгай биш ч литр нь нийлбэрт үлдэнэ')}
      ${vb('false_alarm', 'Худал дохио', 'Та шалгасан: түлш алдагдаагүй (шалтгаан сонгоно; 30 л-ээс их бол өөр хүн дахин батална)')}
      ${a.verdict !== 'unchecked' ? vb('unchecked', 'Буцаах', 'Шалгаагүй болгох') : ''}
    </div>
    <div class="seg small verdict-seg fa-reasons" role="group" aria-label="Худал дохио: шалтгаан" hidden>
      ${Object.entries(FA_REASONS).map(([k, label]) => html`<button type="button" class="js-fareason" data-id="${a.id}" data-r="${k}">${label}</button>`)}
    </div>
    ${a.faPending ? html`<span class="tag hist" title="Нэг хүн Худал дохио гэж тэмдэглэсэн. 30 л-ээс их тул өөр хүн дахин дарж батална; тэр хүртэл нийлбэрт тооцно.">Худал дохио: 2 дахь хүн батлах (${a.faPending.reason || ''})</span>` : ''}
    ${a.verdict === 'false_alarm' && a.faReason ? html`<span class="muted small">${a.faReason}</span>` : ''}
    ${a.reopened && a.verdict === 'unchecked' ? html`<span class="tag hist" title="Өмнө нь шалтгаангүй Худал дохио гэж тэмдэглэсэн байсныг дахин нээсэн">Дахин шалгах</span>` : ''}` : ''}
    <label class="al-note-wrap"><span class="sr-only">Тэмдэглэл</span>
      <input type="text" class="al-note js-note" data-id="${a.id}" data-saved="${a.note}" value="${a.note}" maxlength="${NOTE_MAX}" placeholder="${drain ? 'Тэмдэглэл нэмэх (хэн, юу олдсон…)' : 'Тэмдэглэл нэмэх (станц, баримт…)'}" autocomplete="off" spellcheck="false" title="Enter дарах эсвэл нүднээс гарахад хадгалагдана; Excel файлд орно">
    </label>
    ${(recentSaves.get(String(a.id)) || 0) > Date.now() - 2500 ? html`<span class="note-state ok" aria-live="polite">Хадгалсан</span>` : html`<span class="note-state" aria-live="polite"></span>`}
  </div>`;
}
const recentSaves = new Map(); // alert id -> time its review was saved (the "Saved" hint survives re-renders)
const keepInList = new Set(); // alert ids reviewed in this tab: kept in the alert list until it is reloaded
/** Re-render a list of alert cards without losing (or half-saving) a note being typed. */
let rerendering = false;
function keepNoteDrafts(container, render) {
  const drafts = new Map();
  let focus = null;
  for (const inp of $$('.js-note', container)) {
    if (inp.value !== inp.dataset.saved) drafts.set(inp.dataset.id, inp.value);
    if (inp === document.activeElement) focus = { id: inp.dataset.id, a: inp.selectionStart, b: inp.selectionEnd };
  }
  // removing the focused field fires focusout: that is not the user leaving the box
  rerendering = true;
  try { render(); } finally { rerendering = false; }
  if (!drafts.size && !focus) return;
  for (const inp of $$('.js-note', container)) {
    const id = inp.dataset.id;
    if (drafts.has(id)) inp.value = drafts.get(id);
    if (focus && focus.id === id) {
      inp.focus({ preventScroll: true });
      try { inp.setSelectionRange(focus.a, focus.b); } catch { /* not a text field */ }
      focus = null;
    }
  }
}
async function saveReview(id, body, stateEl) {
  if (stateEl) { stateEl.textContent = 'Хадгалж байна…'; stateEl.className = 'note-state'; }
  keepInList.add(String(id)); // before the request: the SSE update can arrive before its answer
  try {
    const a = await api(`/api/alerts/${encodeURIComponent(id)}/review`, { method: 'PUT', body });
    recentSaves.set(String(id), Date.now());
    if (a && a.id !== undefined) onAlert(a);
    for (const st of $$(`.al-review[data-id="${CSS.escape(String(id))}"] .note-state`)) { st.textContent = 'Хадгалсан'; st.className = 'note-state ok'; }
    setTimeout(() => {
      recentSaves.delete(String(id));
      for (const st of $$(`.al-review[data-id="${CSS.escape(String(id))}"] .note-state.ok`)) st.textContent = '';
    }, 2600);
    return true;
  } catch (e) {
    if (stateEl?.isConnected) { stateEl.textContent = 'Хадгалагдаагүй'; stateEl.className = 'note-state err'; }
    toast({ sev: 'warning', title: 'Хадгалж чадсангүй', body: e.message });
    return false;
  }
}
async function setVerdict(btn, reason) {
  const id = btn.dataset.id;
  const pressed = btn.getAttribute('aria-pressed') === 'true';
  const v = reason ? 'false_alarm' : pressed ? 'unchecked' : btn.dataset.v; // clicking the chosen verdict again resets it
  const box = btn.closest('.al-review');
  if (v === 'false_alarm' && !reason) {
    // a false alarm needs its reason: show the reason buttons first
    const r = box?.querySelector('.fa-reasons');
    if (r) { r.hidden = !r.hidden; return; }
  }
  $$('.js-verdict', box).forEach((b) => { b.disabled = true; });
  const ok = await saveReview(id, reason ? { verdict: v, reason } : { verdict: v }, box?.querySelector('.note-state'));
  if (!ok) $$('.js-verdict', box).forEach((b) => { b.disabled = false; });
}
function saveNote(inp) {
  if (rerendering || !inp.isConnected) return; // re-rendered: the draft was carried over to the new field
  const text = inp.value.trim();
  if (text === (inp.dataset.saved || '').trim()) return;
  inp.dataset.saved = inp.value; // not saved twice (blur after Enter)
  saveReview(inp.dataset.id, { note: text }, inp.closest('.al-review')?.querySelector('.note-state')).then((ok) => {
    if (!ok && inp.isConnected) inp.dataset.saved = '\u0000'; // keep it "unsaved" so leaving the box tries again
  });
}
function renderAlerts() {
  keepNoteDrafts($('#alert-list'), renderAlertsNow);
}
function renderAlertsNow() {
  const el = $('#alert-list');
  const st = S.alerts;
  renderTempChip();
  $('#a-more').hidden = !st.hasMore;
  if (!st.f.sev.length) { setHTML(el, emptyState('info', 'Дор хаяж нэг зэрэглэл сонгоно уу', 'Дээрх Ноцтой / Сэрэмжлүүлэг / Мэдээлэл товчийг ашиглана уу.')); return; }
  if (!st.list.length) {
    if (st.loading || !st.loaded) setHTML(el, html`<div class="empty"><span class="spinner"></span><b>Анхааруулгыг ачаалж байна…</b></div>`);
    else if (st.error) setHTML(el, emptyState('wifi-off', 'Анхааруулгыг ачаалж чадсангүй', st.error, { id: 'retry-alerts', label: 'Дахин оролдох' }));
    else setHTML(el, emptyState('check', 'Бүх зүйл хэвийн', st.f.unacked ? 'Шүүлтүүрт тохирох танилцаагүй анхааруулга алга.' : 'Энэ хугацаанд шүүлтүүрт тохирох анхааруулга алга.'));
    return;
  }
  const groups = [];
  let cur = null;
  const t = now();
  for (const a of st.list) {
    const k = isNum(a.t) ? dayKey(a.t) : 'none';
    if (!cur || cur.k !== k) { cur = { k, t: a.t, items: [] }; groups.push(cur); }
    cur.items.push(a);
  }
  setHTML(el, html`${groups.map((g) => html`<section class="day">
      <h3 class="day-h">${isNum(g.t) ? fmtDayHeading(g.t, t) : 'Огноо тодорхойгүй'} <span class="muted">${g.items.length} анхааруулга</span></h3>
      <div class="day-items">${g.items.map((a) => alertItem(a))}</div>
    </section>`)}`);
}
async function ackAlert(id, btn) {
  if (btn) btn.disabled = true;
  try {
    await api(`/api/alerts/${encodeURIComponent(id)}/ack`, { method: 'POST', body: {} });
  } catch (e) {
    if (btn) btn.disabled = false;
    toast({ sev: 'warning', title: 'Танилцсан гэж тэмдэглэж чадсангүй', body: e.message });
    return;
  }
  const mark = (list) => { const a = list?.find((x) => String(x.id) === String(id)); if (a) a.acked = true; };
  mark(S.alerts.list);
  if (S.alerts.f.unacked) S.alerts.list = S.alerts.list.filter((a) => String(a.id) !== String(id));
  if (S.view === 'alerts') renderAlerts();
  if (S.detail?.data) { mark(S.detail.data.alerts); renderDetailAlerts(); }
  refreshVehiclesSoon();
}
async function ackAll() {
  const f = S.alerts.f;
  const who = f.imei ? vName(f.imei) : 'бүх машин';
  if (!window.confirm(`${who}: танилцаагүй бүх анхааруулгатай танилцсан гэж тэмдэглэх үү?\n\nЖагсаалтад харагдаж байгаа нь бус, бүх төрөл, бүх огноог хамарна.`)) return;
  try {
    await api('/api/alerts/ack-all', { method: 'POST', body: f.imei ? { imei: f.imei } : {} });
    toast({ sev: 'good', title: 'Бүх анхааруулгатай танилцлаа', body: f.imei ? who : '' });
  } catch (e) {
    toast({ sev: 'warning', title: 'Танилцсан гэж тэмдэглэж чадсангүй', body: e.message });
    return;
  }
  loadAlerts();
  loadVehicles();
  if (S.detail) loadDetail(true);
}

// ---------------------------------------------------------------- EVIDENCE view
// Theft alerts (fuel drains, receipts the tank does not account for) picked by truck, group,
// dates and tick boxes, then printed as one evidence pack: evidence.html opens in a new tab
// with a summary page and one A4 page per alert. Everything shown is ticked; S.evidence.off
// holds the ones unticked. Each alert carries the fuel meter's own check (a.meter): only those
// the meter confirms are listed and counted; refuels, dips that came back and sensor faults are
// hidden behind a toggle and never ticked by default.
const EV_TYPES = ['fuel_drain', 'receipt_mismatch'];
const EV_DEFAULT_TYPES = ['fuel_drain']; // receipt gaps are refuel shortfalls, not drains: opt in
const EV_PRINT_MAX = 300; // pages one pack may hold (each loads its own chart and map)
const EV_XLSX_MAX = 2000; // = ALERT_IDS_MAX on the server
const isTheft = (a) => (a.type === 'receipt_mismatch' && a.severity !== 'info') || (a.type === 'fuel_drain' && !a.pending && a.severity !== 'info');
const lostLitres = (a) => {
  if (a.meter) return meterConfirms(a.meter) && isNum(a.meter.lost) ? Number(a.meter.lost) : null;
  return a.type === 'receipt_mismatch' ? (isNum(a.receipt?.missing) ? Number(a.receipt.missing) : null) : isNum(a.amountL) ? Number(a.amountL) : null;
};
const meterText = (m) => {
  if (!m) return '';
  const lv = isNum(m.before) && isNum(m.after) && m.unit === 'L' ? ` · ${fmtNum(m.before, 0)} → ${fmtNum(m.after, 0)} л` : '';
  return `${METER_LABEL[m.verdict] || m.verdict}${lv}`;
};
const p2d = (n) => String(n).padStart(2, '0');
const isoDay = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${p2d(d.getMonth() + 1)}-${p2d(d.getDate())}`; };
const dayStartMs = (day) => new Date(`${day}T00:00:00`).getTime();
const evidenceUrl = (ids) => `evidence.html#ids=${ids.join(',')}`;
function evDefaults() {
  const saved = pick(loadView('evidenceFilters.v2', {}), ['imei', 'group', 'types', 'verdict', 'minL', 'days']);
  const days = [7, 30, 90].includes(saved.days) ? saved.days : 30;
  const to = isoDay(now());
  return { imei: '', group: '', types: [...EV_DEFAULT_TYPES], verdict: 'nofalse', minL: 0, ...saved, days, from: isoDay(now() - (days - 1) * 24 * HOUR), to, unconfirmed: false };
}
function saveEvFilters() {
  const { imei, group, types, verdict, minL, days } = S.evidence.f;
  saveView('evidenceFilters.v2', { imei, group, types, verdict, minL, days });
}
function syncEvControls() {
  const f = S.evidence.f;
  const vehSel = $('#e-veh');
  setHTML(vehSel, html`<option value="">Бүх машин</option>${[...$('#a-veh').options].slice(1).map((o) => html`<option value="${o.value}">${o.textContent}</option>`)}`);
  vehSel.value = f.imei;
  if (vehSel.value !== f.imei) f.imei = '';
  const gSel = $('#e-group');
  setHTML(gSel, html`${[...$('#f-group').options].map((o) => html`<option value="${o.value}">${o.value ? o.textContent : 'Бүх бүлэг'}</option>`)}`);
  gSel.value = f.group;
  if (gSel.value !== f.group) f.group = '';
  $('#e-from').value = f.from;
  $('#e-to').value = f.to;
  $('#e-from').max = f.to;
  $('#e-to').min = f.from;
  $$('#e-days button').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.days) === f.days)));
  $$('#e-types button').forEach((b) => b.setAttribute('aria-pressed', String(f.types.includes(b.dataset.type))));
  $('#e-verdict').value = f.verdict;
  $('#e-min').value = String(f.minL || 0);
}
let evReq = 0;
async function loadEvidence() {
  const st = S.evidence;
  const f = st.f;
  st.off.clear();
  if (!f.types.length || !f.from || !f.to) { st.list = []; st.loaded = true; renderEvidence(); return; }
  const p = new URLSearchParams({ type: f.types.join(','), limit: '5000', meter: '1' });
  if (f.imei) p.set('imei', f.imei);
  p.set('since', String(dayStartMs(f.from)));
  p.set('until', String(dayStartMs(f.to) + 24 * HOUR - 1));
  const req = ++evReq;
  st.loading = true;
  $('#e-list').classList.add('is-loading');
  if (!st.list.length) renderEvidence();
  try {
    const data = await api('/api/alerts?' + p.toString());
    if (req !== evReq) return;
    st.list = (Array.isArray(data) ? data : []).map(normAlert).filter(isTheft);
    // what the meter does not confirm stays unticked, even when shown
    st.off = new Set(st.list.filter((a) => !meterConfirms(a.meter)).map((a) => a.id));
    st.limited = Array.isArray(data) && data.length >= 5000;
    st.error = null;
    st.loaded = true;
    st.loadedAt = Date.now();
  } catch (e) {
    if (req !== evReq) return;
    st.error = e.message;
  } finally {
    if (req === evReq) {
      st.loading = false;
      $('#e-list').classList.remove('is-loading');
      renderEvidence();
    }
  }
}
/** The loaded alerts the group / verdict / litres filters let through, by truck, oldest first;
 *  without `all`, only those the fuel meter confirms (unless "show the rest" is on). */
function evShown(all = false) {
  const f = S.evidence.f;
  const min = Number(f.minL) || 0;
  return S.evidence.list.filter((a) => {
    if (!all && !f.unconfirmed && !meterConfirms(a.meter)) return false;
    if (f.group && groupKey(a.group ?? S.byImei.get(a.imei)?.group) !== f.group) return false;
    if (f.verdict === 'nofalse' && a.verdict === 'false_alarm') return false;
    if (f.verdict === 'confirmed' && a.verdict !== 'confirmed') return false;
    if (min > 0 && meterConfirms(a.meter) && !((lostLitres(a) ?? 0) >= min)) return false;
    return true;
  }).sort((a, b) => aName(a).localeCompare(aName(b), undefined, { numeric: true }) || (a.t ?? 0) - (b.t ?? 0));
}
const evPicked = () => evShown().filter((a) => !S.evidence.off.has(a.id));
function litresText(L) { return isNum(L) ? `${fmtNum(L, 0)} л` : '—'; }
function renderEvidence() {
  const st = S.evidence;
  const el = $('#e-list');
  const shown = evShown();
  const trucks = new Map();
  for (const a of shown) {
    const k = a.imei;
    if (!trucks.has(k)) trucks.set(k, { imei: k, name: aName(a), items: [], litres: 0, on: 0, onLitres: 0 });
    const g = trucks.get(k);
    g.items.push(a);
    g.litres += lostLitres(a) ?? 0;
    if (!st.off.has(a.id)) { g.on++; g.onLitres += lostLitres(a) ?? 0; }
  }
  // per-truck chips: how much each lost; a click ticks only that truck
  setHTML($('#e-trucks'), trucks.size > 1 ? html`${[...trucks.values()].sort((a, b) => b.litres - a.litres).map((g) => html`<button type="button" class="e-truck${g.on === g.items.length ? ' all' : g.on ? ' some' : ''}" data-only="${g.imei}" title="Зөвхөн энэ машиныг сонгох">
      <b>${g.name}</b><span>${g.items.length} удаа · ${litresText(g.litres)}</span></button>`)}` : '');
  // what the meter does not confirm (refuels, dips that came back, sensor faults): a count and a toggle
  const hidden = st.f.unconfirmed ? [] : evShown(true).filter((a) => !meterConfirms(a.meter));
  const why = {};
  for (const a of hidden) { const k = a.meter?.verdict || 'nodata'; why[k] = (why[k] || 0) + 1; }
  const unconf = evShown().filter((a) => !meterConfirms(a.meter)).length;
  const hiddenNote = hidden.length
    ? html`<p class="help e-help e-hidden">${icon('info')} Тоолуур батлаагүй <b>${hidden.length}</b> тохиолдлыг харуулаагүй: ${Object.entries(why).map(([k, n]) => `${METER_LABEL[k] || k} ${n}`).join(', ')}. <button type="button" class="btn small" id="e-show-unconf">Харуулах</button></p>`
    : st.f.unconfirmed && unconf ? html`<p class="help e-help e-hidden">${icon('info')} Тоолуур батлаагүй ${unconf} тохиолдлыг саарлаар харуулж байна; тэд сонгогдоогүй, нийтэд орохгүй. <button type="button" class="btn small" id="e-show-unconf">Нуух</button></p>` : '';
  if (!st.f.types.length) setHTML(el, emptyState('info', 'Дор хаяж нэг төрөл сонгоно уу', 'Дээрх “Түлш алдагдал” / “Баримтаас дутуу цэнэглэлт” товчийг ашиглана уу.'));
  else if (!shown.length) {
    if (st.loading || !st.loaded) setHTML(el, html`<div class="empty"><span class="spinner"></span><b>Ачаалж байна…</b></div>`);
    else if (st.error) setHTML(el, emptyState('wifi-off', 'Ачаалж чадсангүй', st.error, { id: 'retry-evidence', label: 'Дахин оролдох' }));
    else setHTML(el, html`${emptyState('check', 'Тоолуураар батлагдсан хулгай алга', 'Энэ хугацаанд түлшний тоолуур буурсан тохиолдол шүүлтүүрт тохирсонгүй.')}${hiddenNote}`);
  } else {
    const allOn = shown.every((a) => !st.off.has(a.id));
    const someOn = shown.some((a) => !st.off.has(a.id));
    setHTML(el, html`<table class="tbl e-tbl">
      <thead><tr>
        <th class="e-chk"><label class="e-chk-lab"><input type="checkbox" class="js-ev-all"${raw(allOn ? ' checked' : '')}${raw(!allOn && someOn ? ' data-mixed="1"' : '')} aria-label="Бүгдийг сонгох"></label></th>
        <th>Машин</th><th>Огноо, цаг</th><th>Юу болсон</th><th>Түлшний тоолуур</th><th class="num">Алдсан</th><th>Дүгнэлт</th><th class="hide-sm">Тэмдэглэл</th><th></th>
      </tr></thead>
      <tbody>${[...trucks.values()].map((g) => html`${trucks.size > 1 ? html`<tr class="e-group-row"><td class="e-chk"><label class="e-chk-lab"><input type="checkbox" class="js-ev-truck" data-imei="${g.imei}"${raw(g.on === g.items.length ? ' checked' : '')}${raw(g.on && g.on < g.items.length ? ' data-mixed="1"' : '')} aria-label="${g.name}: бүгдийг сонгох"></label></td>
          <td colspan="4"><b>${g.name}</b> <span class="muted">${g.on < g.items.length ? `${g.items.length}-аас ${g.on} сонгосон` : `${g.items.length} тохиолдол`}</span></td><td class="num"><b>${litresText(g.onLitres)}</b></td><td colspan="3"></td></tr>` : ''}
        ${g.items.map((a) => {
    const on = !st.off.has(a.id);
    const L = lostLitres(a);
    const ok = meterConfirms(a.meter);
    return html`<tr class="sev-${a.severity}${on ? '' : ' is-off'}${ok ? '' : ' e-unconf'}" data-id="${a.id}">
            <td class="e-chk"><label class="e-chk-lab"><input type="checkbox" class="js-ev" data-id="${a.id}"${raw(on ? ' checked' : '')} aria-label="Сонгох"></label></td>
            <td class="nowrap"><b>${aName(a)}</b></td>
            <td class="nowrap" title="${fmtFull(a.t)}">${fmtTime(a.t, now())}${isNum(a.fromT) && a.fromT < a.t - 60e3 ? html`<small class="muted"> · ${fmtDur(a.t - a.fromT)}</small>` : ''}</td>
            <td>${a.title || typeLabel(a.type)}</td>
            <td class="e-meter ${ok ? 'm-ok' : 'm-no'}">${meterText(a.meter) || html`<span class="muted">—</span>`}</td>
            <td class="num nowrap rc-bad"><b>${litresText(L)}</b></td>
            <td>${a.type === 'fuel_drain' && a.verdict !== 'unchecked' ? html`<span class="tag verdict v-${a.verdict}">${VERDICTS[a.verdict]}</span> ${officerMark(a)}` : html`<span class="muted">${a.type === 'fuel_drain' ? 'Шалгаагүй' : '—'}</span>`}</td>
            <td class="hide-sm e-note">${a.note}</td>
            <td class="nowrap"><a class="btn small" href="${evidenceUrl([a.id])}" target="_blank" rel="noopener" title="Зөвхөн энэ тохиолдлын хуудсыг нээх">${icon('evidence')}<span class="hide-sm">Хуудас</span></a></td>
          </tr>`;
  })}`)}</tbody></table>
      ${hiddenNote}
      ${st.limited ? html`<p class="help e-help">Хамгийн сүүлийн 5000 анхааруулгыг л ачааллаа — хугацааг богиносгоно уу.</p>` : ''}`);
    for (const c of $$('input[data-mixed]', el)) c.indeterminate = true;
  }
  renderEvBar();
}
function renderEvBar() {
  const picked = evPicked();
  const bar = $('#e-bar');
  bar.hidden = !S.evidence.list.length;
  const L = picked.reduce((s, a) => s + (lostLitres(a) ?? 0), 0);
  const trucks = new Set(picked.map((a) => a.imei)).size;
  setHTML($('#e-count'), picked.length
    ? html`<b>${picked.length}</b> тохиолдол сонгосон · ${trucks} машин · нийт <b class="rc-bad">${litresText(L)}</b>`
    : html`<span class="muted">Нэг ч тохиолдол сонгоогүй байна</span>`);
  $('#e-print').disabled = !picked.length;
  $('#e-xlsx').toggleAttribute('aria-disabled', !picked.length);
}
function evToggle(ids, on) {
  for (const id of ids) {
    if (on) S.evidence.off.delete(id);
    else S.evidence.off.add(id);
  }
  renderEvidence();
}
function openEvidencePack() {
  const ids = evPicked().map((a) => a.id);
  if (!ids.length) return;
  if (ids.length > EV_PRINT_MAX) {
    toast({ sev: 'warning', title: `Нэг удаад ${EV_PRINT_MAX} хүртэл хуудас`, body: `${ids.length} тохиолдол сонгосон байна. Машин эсвэл хугацаагаар хувааж бэлтгэнэ үү.` });
    return;
  }
  window.open(evidenceUrl(ids), '_blank', 'noopener');
}
function downloadEvidenceExcel(link) {
  const ids = evPicked().map((a) => a.id);
  if (!ids.length) return;
  if (ids.length > EV_XLSX_MAX) {
    toast({ sev: 'warning', title: `Excel-д нэг удаад ${EV_XLSX_MAX} хүртэл`, body: 'Хугацааг богиносгоно уу.' });
    return;
  }
  link.setAttribute('href', `/api/export/alerts.xlsx?ids=${ids.join(',')}`);
  downloadExcel(link);
}
function evFilterChanged(reload) {
  saveEvFilters();
  syncEvControls();
  if (reload) loadEvidence();
  else renderEvidence();
}

// ---------------------------------------------------------------- REPORT view
const STUCK_L_PER_100 = 15;
const PERIOD_LABEL = { 24: 'Сүүлийн 24 цаг', 168: 'Сүүлийн 7 хоног', 720: 'Сүүлийн 30 хоног', 1440: 'Сүүлийн 60 хоног' };
function normSummary(x) {
  const imei = String(x.imei);
  const v = S.byImei.get(imei);
  const cal = calFor(imei);
  const n = (k) => (isNum(x[k]) ? Number(x[k]) : null);
  const usedMv = n('fuelUsedMv');
  const usedL = isNum(x.fuelUsedL) ? Number(x.fuelUsedL) : dMvToL(usedMv, cal);
  const dist = n('distanceKm');
  const fuelKm = n('fuelKm');
  const hasFuel = x.hasFuel ?? v?.hasFuel ?? false;
  // "fuel used" only covers the driving between the first and last steady parked reading
  const partial = hasFuel && usedMv !== null && (dist ?? 0) > 20 && (fuelKm ?? 0) < 0.8 * dist;
  const noUse = partial && (fuelKm ?? 0) < 10;
  // a loaded truck cannot drive 100 km on less than STUCK_L_PER_100: the sensor is stuck (flat
  // or zero reading) or a refuel was under-measured, so the figure is not counted
  const stuck = hasFuel && !partial && isNum(usedL) && (fuelKm ?? 0) >= 100 && (usedL / fuelKm) * 100 < STUCK_L_PER_100;
  // % of tank on the same basis as the litres shown (tank table), else linear
  const pctOf = (L, mv) => (isNum(L) && cal.tankLiters ? (Number(L) / cal.tankLiters) * 100 : dMvToPct(mv, cal));
  const refuelL = n('refuelL') ?? dMvToL(n('refuelMv'), cal);
  const drainL = n('drainL') ?? dMvToL(n('drainMv'), cal);
  const counts = x.alerts && typeof x.alerts === 'object' ? x.alerts : {};
  let crit = 0, warn = 0, total = 0;
  for (const [t, c] of Object.entries(counts)) {
    const s = typeInfo(t).severity;
    total += Number(c) || 0;
    if (s === 'critical') crit += Number(c) || 0;
    if (s === 'warning') warn += Number(c) || 0;
  }
  return {
    imei, name: x.name ?? v?.name ?? '', shortName: x.shortName || v?.shortName || shortName(x.name) || imei,
    group: x.group !== undefined ? x.group : v?.group, hasFuel, cal,
    distanceKm: dist, engineHours: n('engineHours'), fuelKm, partial, noUse, stuck,
    usedMv, usedL, usedPct: pctOf(usedL, usedMv),
    refuelMv: n('refuelMv'), refuelL, refuelPct: pctOf(refuelL, n('refuelMv')),
    drainMv: n('drainMv'), drainL, drainPct: pctOf(drainL, n('drainMv')),
    // litres per 100 km over the distance the fuel figure actually covers (between the first
    // and last steady parked reading), not the whole period
    rate: (() => { const km = fuelKm ?? dist; return usedL !== null && km >= 10 && !stuck ? (usedL / km) * 100 : null; })(),
    counts, crit, warn, total,
    _search: [x.shortName, x.name, imei, x.group].filter(Boolean).join(' ').toLowerCase(),
  };
}
async function loadReport(fresh = false) {
  const r = S.report;
  const hours = r.hours;
  r.loading = true;
  renderReport();
  try {
    const data = await api(`/api/summary?hours=${hours}${fresh ? '&fresh=1' : ''}`, { timeout: 90000 });
    if (hours !== r.hours) return; // another period was picked meanwhile; its own load renders
    r.rows = (Array.isArray(data) ? data : []).map(normSummary);
    r.rowsHours = hours;
    r.error = null;
    r.loadedAt = Date.now();
    markServer(true);
  } catch (e) {
    r.error = e.message;
    markServer(false, e);
  } finally {
    r.loading = false;
    renderReport();
  }
}
function reportFiltered() {
  const q = $('#r-q').value.trim().toLowerCase();
  const g = $('#r-group').value;
  const fuel = $('#r-fuel').checked;
  return (S.report.rows || []).filter((x) => (!q || x._search.includes(q)) && (!g || groupKey(x.group) === g) && (!fuel || x.hasFuel));
}
/** Sort on the litres shown when both rows have them, else on % of tank. */
const byAmount = (L, pct, skip = () => false) => (a, b) => {
  const sa = skip(a), sb = skip(b);
  if (sa || sb) return sa && sb ? 0 : sa ? -1 : 1;
  if (isNum(a[L]) && isNum(b[L])) return a[L] - b[L];
  return (a[pct] ?? -1) - (b[pct] ?? -1);
};
const R_SORT = {
  name: (a, b) => a.shortName.localeCompare(b.shortName, undefined, { numeric: true }),
  group: (a, b) => groupLabel(a.group).localeCompare(groupLabel(b.group)),
  distance: (a, b) => (a.distanceKm ?? -1) - (b.distanceKm ?? -1),
  engine: (a, b) => (a.engineHours ?? -1) - (b.engineHours ?? -1),
  used: byAmount('usedL', 'usedPct', (x) => x.noUse),
  rate: (a, b) => (a.rate ?? -1) - (b.rate ?? -1),
  refuel: byAmount('refuelL', 'refuelPct'),
  drain: byAmount('drainL', 'drainPct'),
  alerts: (a, b) => (a.crit * 1e6 + a.warn * 1e3 + a.total) - (b.crit * 1e6 + b.warn * 1e3 + b.total),
};
function amountCell(mv, L, pct, cls = '', prefix = '') {
  if (!isNum(mv) && !isNum(L)) return html`<span class="muted">—</span>`;
  if (isNum(L)) return html`<b class="${cls}">${prefix}${fmtNum(L)} л</b><small>${isNum(pct) ? `${fmtNum(pct, 1)}%` : ''}</small>`;
  return html`<b class="${cls}">${prefix}${fmtNum(pct, 1)}%</b><small>${fmtNum(mv)} мВ</small>`;
}
/** Fuel used: incomplete when the steady parked readings cover only part of the distance. */
function usedCell(x) {
  if (!x.hasFuel) return html`<span class="muted">мэдрэгчгүй</span>`;
  if (x.noUse) return html`<span class="muted" title="Энэ зайд зарцуулсан түлшийг хэмжих хангалттай тогтвортой зогсоолын заалт алга">—</span>`;
  if (x.stuck) return html`<span class="stuck" title="${fmtNum(x.fuelKm)} км-т ${fmtNum(x.usedL)} л — 100 км-т ${STUCK_L_PER_100} л-ээс бага гарах боломжгүй. Түлшний мэдрэгч нэг заалт дээр гацсан эсвэл цэнэглэлт дутуу хэмжигдсэн байж магадгүй. Нийт дүнд тооцоогүй."><b>шалгах</b><small>${fmtNum(x.usedL)} л</small></span>`;
  const cell = amountCell(x.usedMv, x.usedL, x.usedPct, '', x.partial ? '≥ ' : '');
  return x.partial ? html`<span title="${fmtNum(x.distanceKm)} км-ээс ${fmtNum(x.fuelKm ?? 0)} км-ийг хамарна (эхний ба сүүлийн тогтвортой зогсоолын заалтын хооронд)">${cell}</span>` : cell;
}
/** Report view: where the Excel fuel ledger is saved and whether it is up to date. */
function renderExcelBar() {
  const el = $('#r-excel-status');
  if (!el) return;
  const x = S.status?.excel;
  $('#r-excel-folder').hidden = !(S.features.openFolder && x && x.enabled && x.file);
  if (!S.features.excelFile) { setHTML(el, html`<b>Excel татах</b> дарахад хамгийн сүүлийн мэдээллээр бэлтгэнэ.`); return; }
  if (!x) { setHTML(el, html`<span class="muted">Төлөв тодорхойгүй.</span>`); return; }
  const ev = x.events;
  const counts = ev ? html` · ${fmtNum(ev.refuels)} цэнэглэлт, ${fmtNum(ev.thefts)} хулгайн сэжиг` : '';
  if (!x.enabled) {
    setHTML(el, html`Файлд автоматаар хадгалахгүй (config.json-д <code>excelFile</code> хоосон) — <b>Excel татах</b> ашиглана уу.`);
    return;
  }
  const where = html`<span class="excel-path" title="${x.file}">${x.file}</span>`;
  const written = isNum(x.lastWrittenAt) ? html`шинэчилсэн: ${relSpan(toMs(x.lastWrittenAt))}` : html`хараахан бичээгүй`;
  let warn = '';
  if (x.locked) warn = html`<div class="excel-warn">${icon('triangle')} Файл Excel-д нээлттэй байна — хаасны дараа шинэчлэгдэнэ${isNum(x.nextRetryAt) ? ' (минут тутам дахин оролдоно)' : ''}.</div>`;
  else if (x.lastError) warn = html`<div class="excel-warn">${icon('triangle')} Хадгалагдаагүй: ${x.lastError} — ${x.blocked ? 'өөрчлөлт гарахад дахин оролдоно' : 'минут тутам дахин оролдож байна'}.</div>`;
  else if (x.pending) warn = html`<div class="muted">${S.status?.backfill?.running ? 'Түүх ачаалагдсаны дараа шинэ өөрчлөлтийг бичнэ.' : 'Шинэ өөрчлөлтийг хадгалж байна…'}</div>`;
  setHTML(el, html`${isNum(x.lastWrittenAt) ? 'Автоматаар хадгалдаг:' : 'Автоматаар хадгалах газар:'} ${where} · ${written}${counts}${warn}`);
}
/** Download the workbook (built on the fly); errors show as a message instead of a broken file. */
async function downloadExcel(link) {
  if (link.classList.contains('busy')) return;
  link.classList.add('busy');
  link.setAttribute('aria-busy', 'true');
  try {
    let res;
    try {
      res = await fetch(link.getAttribute('href'), { cache: 'no-store' });
    } catch {
      throw new Error('Сервертэй холбогдож чадахгүй байна');
    }
    if (res.status === 401 && (S.mode === 'cloud' || S.auth)) { showLogin(); throw new Error('Дахин нэвтэрнэ үү.'); }
    if (!res.ok) {
      let msg = `Серверийн алдаа (HTTP ${res.status})`;
      try { const j = await res.json(); if (j && j.error) msg = j.error; } catch { /* not JSON */ }
      throw new Error(msg);
    }
    const blob = await res.blob();
    const cd = res.headers.get('content-disposition') || '';
    let name = 'Түлшний бүртгэл.xlsx';
    const m = /filename\*=UTF-8''([^;]+)/i.exec(cd) || /filename="([^"]+)"/i.exec(cd);
    if (m) { try { name = decodeURIComponent(m[1]); } catch { name = m[1]; } }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } catch (e) {
    toast({ sev: 'warning', title: 'Excel файл үүсгэж чадсангүй', body: e.message });
  } finally {
    link.classList.remove('busy');
    link.removeAttribute('aria-busy');
  }
}
// ---------------------------------------------------------------- fuel receipts check (Report)
const RC_STATUS = {
  short: { label: 'Түлш дутуу', cls: 'sev-critical' },
  norefuel: { label: 'Цэнэглэлт бүртгэгдээгүй', cls: 'sev-warning' },
  ok: { label: 'Таарсан', cls: 'rc-ok' },
  waiting: { label: 'Мэдээлэл хүлээж байна', cls: '' },
  nodata: { label: 'Тэр үед мэдээлэлгүй', cls: '' },
  nosensor: { label: 'Түлшний мэдрэгчгүй', cls: '' },
};
// the Report page shows the newest few receipts until "show all" (the truck table is below)
const RC_SHORT = 8;
const rcProblem = (r) => r.status === 'short' || r.status === 'norefuel';
const rcLocalMs = (r) => Date.parse(`${r.date}T${r.time || '12:00'}:00Z`) - (S.meta.tzOffsetMinutes ?? 480) * 60e3;
async function loadReceipts() {
  const rc = S.receipts;
  rc.loading = true;
  renderReceipts();
  try {
    rc.data = await api('/api/receipts');
    rc.error = null;
    rc.loadedAt = Date.now();
  } catch (e) {
    rc.error = e.message;
  } finally {
    rc.loading = false;
    renderReceipts();
  }
}
function renderReceipts() {
  const rc = S.receipts;
  const d = rc.data;
  $$('#r-rc-filter button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.f === rc.filter)));
  const status = $('#r-rc-status');
  const listEl = $('#r-rc-list');
  if (!d) {
    status.textContent = rc.error ? `Баримтуудыг ачаалж чадсангүй: ${rc.error}` : 'Ачаалж байна…';
    listEl.innerHTML = '';
    return;
  }
  const t = d.totals;
  if (!t.receipts) {
    setHTML(status, html`Баримт алга байна. <b>Баримт нэмэх</b> товчоор Excel-ээс хуулж оруулна уу — савд орсноос их литрийн баримт (дор хаяж ${d.missingMinL} л эсвэл ${d.missingMinPct}% дутуу) “Баримт зөрсөн” анхааруулга үүсгэнэ.`);
    listEl.innerHTML = '';
    return;
  }
  const bad = t.short + t.norefuel;
  setHTML(status, html`${fmtNum(t.receipts)} баримт, ${fmtNum(t.litres)} л ·
    ${bad ? html`<b class="rc-bad">${fmtNum(bad)} баримтад түлш дутуу — ${fmtNum(t.missing)} л</b>` : html`<span class="rc-good">бүгд цэнэглэлттэй таарч байна</span>`}
    ${t.nofit ? html` · ${fmtNum(t.nofit)} нь савны сул зайнаас их` : ''}${t.waiting ? ` · ${t.waiting} мэдээлэл хүлээж байна` : ''}${t.nodata ? ` · ${t.nodata} нь программын мэдээллээс өмнөх` : ''}`);
  const rows = rc.filter === 'all' ? d.receipts : d.receipts.filter(rcProblem);
  if (!rows.length) {
    setHTML(listEl, html`<p class="help rc-empty">Асуудалтай баримт алга. ${icon('check')}</p>`);
    return;
  }
  const L = (x) => (isNum(x) ? `${fmtNum(x)} л` : '—');
  setHTML(listEl, html`<div class="table-scroll"><table class="tbl rc-tbl"><thead><tr>
      <th>Огноо</th><th>Машин</th><th class="num">Баримт</th><th class="num">Савд орсон</th><th class="num">Дутуу</th><th>Үр дүн</th><th class="rc-x"><span class="sr-only">Устгах</span></th>
    </tr></thead><tbody>${rows.slice(0, rc.showAll ? 300 : RC_SHORT).map((r) => {
      const st = RC_STATUS[r.status] || { label: r.status, cls: '' };
      const miss = r.status === 'short' ? r.missing : r.status === 'norefuel' ? r.litres : null;
      const at = r.refuel ? r.refuel.fromT : rcLocalMs(r);
      const why = r.refuel ? `Цэнэглэлт ${fmtFull(r.refuel.fromT)}: ${L(r.refuel.before)} → ${L(r.refuel.after)}${isNum(r.room) ? `; савны сул зай ${L(r.room)}` : ''}` : '';
      return html`<tr data-imei="${r.imei}" data-at="${Math.round(at)}" tabindex="0" title="${why || 'Машиныг нээх'}">
        <td>${r.date}${r.dateTo ? '…' + r.dateTo.slice(5) : ''}${r.time ? html` <span class="muted">${r.time}</span>` : ''}</td>
        <td><b>${r.vehicle}</b></td>
        <td class="num">${L(r.litres)}</td>
        <td class="num">${r.refuel ? L(r.refuel.wentIn) : html`<span class="muted">—</span>`}</td>
        <td class="num">${miss !== null ? html`<b class="rc-bad">${L(miss)}</b>` : html`<span class="muted">—</span>`}</td>
        <td><span class="chip ${st.cls}">${st.label}</span>${r.nofit ? html` <span class="chip sev-critical" title="Баримт нь цэнэглэхийн өмнөх савны сул зайнаас их">савд багтахгүй</span>` : ''}</td>
        <td class="rc-x"><button type="button" class="btn small js-rc-del" data-id="${r.id}" title="Энэ баримтыг устгах" aria-label="Энэ баримтыг устгах">${icon('x')}</button></td>
      </tr>`;
    })}</tbody></table></div>${!rc.showAll && rows.length > RC_SHORT
      ? html`<div class="rc-more"><button type="button" class="btn small js-rc-more">Бүгдийг харуулах (${fmtNum(rows.length)})</button></div>`
      : rc.showAll && rows.length > RC_SHORT
        ? html`<div class="rc-more">${rows.length > 300 ? html`<span class="help">${rows.length}-аас 300-г харуулж байна. Excel түлшний бүртгэлийн “Баримт” хуудсанд бүгд бий.</span>` : ''}<button type="button" class="btn small js-rc-more">Хураах</button></div>`
        : ''}`);
}
async function importReceipts(btn) {
  const text = $('#r-rc-text').value;
  const msg = $('#r-rc-msg');
  if (!text.trim()) { msg.textContent = 'Эхлээд Excel-ээс мөрүүдийг хуулж оруулна уу.'; return; }
  btn.disabled = true;
  msg.textContent = 'Шалгаж байна…';
  try {
    const r = await api('/api/receipts', { method: 'POST', body: { text }, timeout: 60000 });
    S.receipts.data = r;
    S.receipts.loadedAt = Date.now();
    const skipped = r.skipped || [];
    const unknown = skipped.filter((s) => s.reason === 'unknown vehicle').length;
    const old = skipped.filter((s) => /^older than/.test(s.reason)).length;
    const why = [unknown ? `${unknown} мөрийн машин олдсонгүй` : '', old ? `${old} баримт 90 хоногоос хуучин` : '',
      skipped.length > unknown + old ? `${skipped.length - unknown - old} мөрөнд огноо эсвэл литр алга` : ''].filter(Boolean).join(', ');
    setHTML(msg, html`<b>${r.added} нэмэгдсэн</b>${r.duplicates ? `, ${r.duplicates} аль хэдийн байсан` : ''}${skipped.length ? html`, <span class="rc-bad">${skipped.length} уншигдаагүй</span> <span class="muted">(${why}; жишээ нь ${skipped[0].line}-р мөр: “${skipped[0].text.replace(/\t/g, '  ')}”)</span>` : ''}.`);
    if (r.added) $('#r-rc-text').value = '';
    renderReceipts();
    if (r.added) { loadVehicles(); S.alerts.loadedAt = 0; }
  } catch (e) {
    msg.textContent = `Баримтуудыг шалгаж чадсангүй: ${e.message}`;
  } finally {
    btn.disabled = false;
  }
}
async function deleteReceipt(id) {
  if (!confirm('Энэ баримтыг устгах уу?')) return;
  try {
    S.receipts.data = await api(`/api/receipts/${encodeURIComponent(id)}`, { method: 'DELETE' });
    S.receipts.loadedAt = Date.now();
    renderReceipts();
  } catch (e) {
    toast({ sev: 'warning', title: 'Баримтыг устгаж чадсангүй', body: e.message });
  }
}
async function openExcelFolder(btn) {
  btn.disabled = true;
  try {
    await api('/api/excel/open-folder', { method: 'POST', body: {} });
    toast({ sev: 'good', title: 'Хавтас нээгдлээ', body: 'Энэ компьютер дээрх Explorer цонхыг харна уу.', timeout: 4000 });
  } catch (e) {
    toast({ sev: 'warning', title: 'Хавтсыг нээж чадсангүй', body: e.message });
  } finally {
    btn.disabled = false;
  }
}
function renderReport() {
  renderExcelBar();
  renderPageSub();
  const r = S.report;
  $$('#r-period button').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.h) === r.hours)));
  $$('.report-tbl th').forEach((th) => {
    const b = th.querySelector('button');
    th.setAttribute('aria-sort', b && b.dataset.sort === r.sort ? (r.dir > 0 ? 'ascending' : 'descending') : 'none');
  });
  const body = $('#r-body'), foot = $('#r-foot'), empty = $('#r-empty'), tiles = $('#r-tiles');
  document.querySelector('.report-tbl').classList.toggle('is-loading', r.loading && !!r.rows);
  tiles.classList.toggle('is-loading', r.loading && !!r.rows);
  // a month of tracker messages takes several seconds: say so instead of showing the old period
  const busy = $('#r-loading');
  busy.hidden = !(r.loading && r.rows);
  if (!busy.hidden) setHTML(busy, html`<span class="spinner"></span>Тайлан бэлтгэж байна (${(PERIOD_LABEL[r.hours] || `сүүлийн ${r.hours} цаг`).toLowerCase()})…${r.hours > 24 ? ' Урт хугацааг тооцоход хэдэн секунд болно.' : ''}`);
  if (!r.rows) {
    body.innerHTML = '';
    foot.innerHTML = '';
    tiles.innerHTML = '';
    empty.hidden = false;
    setHTML(empty, r.error ? emptyState('wifi-off', 'Тайланг ачаалж чадсангүй', r.error, { id: 'retry-report', label: 'Дахин оролдох' }) : html`<div class="empty"><span class="spinner"></span><b>Тайлан бэлтгэж байна…</b></div>`);
    return;
  }
  const rows = reportFiltered();
  const cmp = R_SORT[r.sort] || R_SORT.used;
  rows.sort((a, b) => cmp(a, b) * r.dir || R_SORT.name(a, b));
  // Totals for the tiles (same slice as the table)
  let dist = 0, eng = 0, usedL = 0, usedLn = 0, usedPartial = 0, refuelL = 0, refuelN = 0, refuelLn = 0, drainL = 0, drainN = 0, drainLn = 0, crit = 0, active = 0;
  let rateL = 0, rateKm = 0, alertsN = 0; // for the totals row under the table
  for (const x of rows) {
    dist += x.distanceKm || 0;
    eng += x.engineHours || 0;
    if (x.partial || x.stuck) usedPartial++; // incomplete or impossible figures are left out of the total
    else if (x.usedL !== null) { usedL += x.usedL; usedLn++; }
    if (x.rate !== null && !x.partial) { rateL += x.usedL; rateKm += x.fuelKm ?? x.distanceKm ?? 0; }
    alertsN += x.total;
    if (x.refuelMv > 0) { refuelN++; if (x.refuelL !== null) { refuelL += x.refuelL; refuelLn++; } }
    if (x.drainMv > 0) { drainN++; if (x.drainL !== null) { drainL += x.drainL; drainLn++; } }
    crit += x.crit;
    if ((x.distanceKm || 0) > 1) active++;
  }
  const veh = (n) => `${n} машин`;
  const tile = (label, value, sub, cls = '') => html`<div class="tile static ${cls}"><span class="t-num">${value}</span><span class="t-lab">${label}</span>${sub ? html`<span class="t-sub">${sub}</span>` : ''}</div>`;
  setHTML(tiles, html`
    ${tile('Туулсан зам', `${fmtNum(dist)} км`, `${active} машин хөдөлсөн`)}
    ${tile('Хөдөлгүүрийн цаг', `${fmtNum(eng, 1)} ц`, '')}
    ${tile('Зарцуулсан түлш', usedLn ? `${fmtNum(usedL)} л` : '—', usedLn || usedPartial
      ? `${veh(usedLn)}${usedPartial ? ` — дутуу эсвэл шалгах дүнтэй өөр ${usedPartial} машиныг тооцоогүй` : ''}`
      : 'Литрээр харахын тулд Тохиргоонд савны хэмжээг оруулна уу')}
    ${tile('Цэнэглэлт', !refuelN ? '0' : refuelLn === refuelN ? `${fmtNum(refuelL)} л` : veh(refuelN), !refuelN ? '' : refuelLn === refuelN ? veh(refuelN) : refuelLn ? `${fmtNum(refuelL)} л мэдэгдэж байна (${refuelN - refuelLn} машины савны хэмжээ алга)` : 'литрээр харахын тулд савны хэмжээг оруулна уу')}
    ${tile('Сэжигтэй түлшний алдагдал', !drainN ? 'Алга' : drainLn === drainN ? `${fmtNum(drainL)} л` : veh(drainN), !drainN ? 'алдагдлын анхааруулга алга (худал дохио, цуцлагдсан алдагдлыг тооцохгүй)' : drainLn === drainN ? `${veh(drainN)} — худал дохио, цуцлагдсан алдагдлыг тооцохгүй` : drainLn ? `${fmtNum(drainL)} л мэдэгдэж байна — анхааруулгыг шалгана уу` : 'анхааруулгыг шалгана уу', drainN ? 'hot' : 'calm')}
    ${tile('Ноцтой анхааруулга', fmtNum(crit), '', crit ? 'hot' : 'calm')}
  `);
  if (!rows.length) {
    body.innerHTML = '';
    foot.innerHTML = '';
    empty.hidden = false;
    setHTML(empty, emptyState('search', 'Тохирох машин алга', 'Хайлт эсвэл бүлгийн шүүлтүүрээ цэвэрлээд үзнэ үү.'));
    return;
  }
  empty.hidden = true;
  const typeOrder = Object.keys(S.meta.alertTypes);
  setHTML(body, html`${rows.map((x) => {
    const chips = Object.entries(x.counts).filter(([, c]) => Number(c) > 0)
      .sort((a, b) => SEVS.indexOf(typeInfo(a[0]).severity) - SEVS.indexOf(typeInfo(b[0]).severity) || typeOrder.indexOf(a[0]) - typeOrder.indexOf(b[0]));
    return html`<tr data-imei="${x.imei}" tabindex="0">
      <td class="c-name"><div class="vname">${x.shortName}</div><div class="vsub m-only">${groupLabel(x.group)}</div></td>
      <td class="c-group">${groupLabel(x.group)}</td>
      <td class="num">${isNum(x.distanceKm) ? `${fmtNum(x.distanceKm)} км` : '—'}</td>
      <td class="num c-eng">${isNum(x.engineHours) ? `${fmtNum(x.engineHours, 1)} ц` : '—'}</td>
      <td class="num amt">${usedCell(x)}</td>
      <td class="num c-rate">${x.rate !== null ? `${fmtNum(x.rate, 1)} л` : html`<span class="muted">—</span>`}</td>
      <td class="num amt c-refuel">${x.refuelMv > 0 ? amountCell(x.refuelMv, x.refuelL, x.refuelPct, 'good') : html`<span class="muted">—</span>`}</td>
      <td class="num amt">${x.drainMv > 0 ? amountCell(x.drainMv, x.drainL, x.drainPct, 'bad') : html`<span class="muted">—</span>`}</td>
      <td class="c-ralerts">${chips.length ? chips.slice(0, 4).map(([t, c]) => html`<span class="chip sev-${typeInfo(t).severity}" title="${typeLabel(t)}">${icon(TYPE_ICON[t] || SEV_ICON[typeInfo(t).severity])}${c}</span>`) : html`<span class="muted">—</span>`}${chips.length > 4 ? html`<span class="chip">+${chips.length - 4}</span>` : ''}</td>
    </tr>`;
  })}`);
  // Totals row: the same sums as the tiles; fuel figures that are incomplete or need checking stay out
  const dash = html`<span class="muted">—</span>`;
  setHTML(foot, html`<tr>
    <td class="c-name">Нийт · ${veh(rows.length)}</td>
    <td class="c-group"></td>
    <td class="num">${fmtNum(dist)} км</td>
    <td class="num c-eng">${fmtNum(eng, 1)} ц</td>
    <td class="num">${usedLn ? `${fmtNum(usedL)} л` : dash}</td>
    <td class="num c-rate">${rateKm >= 10 ? `${fmtNum((rateL / rateKm) * 100, 1)} л` : dash}</td>
    <td class="num c-refuel">${!refuelN ? dash : refuelLn === refuelN ? `${fmtNum(refuelL)} л` : veh(refuelN)}</td>
    <td class="num">${!drainN ? dash : html`<span class="rc-bad">${drainLn === drainN ? `${fmtNum(drainL)} л` : veh(drainN)}</span>`}</td>
    <td class="c-ralerts">${alertsN ? fmtNum(alertsN) : dash}</td>
  </tr>`);
}
function exportCsv() {
  const r = S.report;
  if (!r.rows) return;
  const rows = reportFiltered();
  const cmp = R_SORT[r.sort] || R_SORT.used;
  rows.sort((a, b) => cmp(a, b) * r.dir || R_SORT.name(a, b));
  const types = Object.keys(S.meta.alertTypes);
  const f = (v, d = 1) => (isNum(v) ? Number(v).toFixed(d) : '');
  const head = ['Машин', 'Бүтэн нэр', 'IMEI', 'Бүлэг', 'Түлшний мэдрэгч', 'Туулсан зам (км)', 'Хөдөлгүүрийн цаг', 'Зарцуулсан түлш (л)', 'Зарцуулсан түлш (савны %)', 'Зарцуулсан түлш (мВ)',
    '100 км-т литр', 'Түлшний дүн хамарсан зам (км)', 'Түлшний дүн бүрэн эсэх', 'Цэнэглэсэн (л)', 'Цэнэглэсэн (мВ)', 'Сэжигтэй алдагдал (л)', 'Сэжигтэй алдагдал (мВ)', ...types.map((t) => `${typeLabel(t)} (тоо)`)];
  const lines = [head.map(csvCell).join(',')];
  for (const x of rows) {
    lines.push([x.shortName, x.name, x.imei, groupLabel(x.group), x.hasFuel ? 'тийм' : 'үгүй', f(x.distanceKm), f(x.engineHours, 2), f(x.usedL), f(x.usedPct), f(x.usedMv, 0),
      f(x.rate), f(x.fuelKm), x.usedMv === null ? '' : x.noUse ? 'үгүй' : x.partial ? 'хэсэгчлэн' : x.stuck ? 'шалгах' : 'тийм',
      f(x.refuelL), f(x.refuelMv, 0), f(x.drainL), f(x.drainMv, 0), ...types.map((t) => x.counts[t] || 0)].map(csvCell).join(','));
  }
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  downloadText(`түлшний-тайлан-${r.hours === 24 ? '24ц' : `${Math.round(r.hours / 24)}хоног`}-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.csv`, '﻿' + lines.join('\r\n'));
}

// ---------------------------------------------------------------- SETTINGS view
function renderSettings() {
  if (!S.settings) {
    setHTML($('#s-rules-fields'), html`<div class="empty"><span class="spinner"></span><b>Тохиргоог ачаалж байна…</b></div>`);
    loadSettings().then(() => { if (S.settings && S.view === 'settings') renderSettings(); else if (!S.settings) setHTML($('#s-rules-fields'), emptyState('wifi-off', 'Тохиргоог ачаалж чадсангүй', 'Программ ажиллаж байгаа эсэхийг шалгана уу.', { id: 'retry-settings', label: 'Дахин оролдох' })); });
    renderBrowserCard();
    return;
  }
  renderRulesForm();
  renderNotifyForm();
  renderBrowserCard();
  renderCalTable();
}
/** What an mV threshold means in litres: for one calibration (a vehicle), or for each tank
 *  type in the fleet ("≈ 16 L on 480 L tanks, 21 L on 590 L tanks"). */
function ruleEq(k, val, cal) {
  const r = RULE_BY_KEY[k];
  if (!r || !r.eq || !isNum(val)) return '';
  const per = r.per || '';
  const litres = (c) => (Number(val) / Math.abs(c.fullMv - c.emptyMv)) * c.tankLiters;
  if (cal) {
    const c = normCal(cal);
    if (c.tankLiters) return `≈ ${fmtNum(litres(c))} л${per} (энэ ${fmtNum(c.tankLiters)} л-ийн савд)`;
    return `≈ савны ${fmtNum(dMvToPct(Number(val), c), 1)}%${per}`;
  }
  const types = new Map();
  for (const v of S.vehicles) {
    if (!v.hasFuel || !v.cal?.tankLiters) continue;
    const key = `${v.cal.tankLiters}|${Math.abs(v.cal.fullMv - v.cal.emptyMv)}`;
    const t = types.get(key) || { cal: v.cal, n: 0 };
    t.n++;
    types.set(key, t);
  }
  const list = [...types.values()].sort((a, b) => b.n - a.n).slice(0, 3).sort((a, b) => a.cal.tankLiters - b.cal.tankLiters);
  if (!list.length) return `≈ мэдрэгчийн хүрээний ${fmtNum(Number(val) / 100, 1)}%${per}`;
  return `≈ ${list.map((t) => `${fmtNum(litres(t.cal))} л${per} (${fmtNum(t.cal.tankLiters)} л-ийн савд)`).join(', ')}`;
}
function renderRulesForm() {
  const th = S.settings.thresholds || {};
  setHTML($('#s-rules-fields'), html`${RULES.map((g) => html`<fieldset class="rule-group"><legend>${g.group}</legend>${g.items.map((r) => {
    const id = `rule-${r.k}`;
    if (r.type === 'bool') {
      return html`<div class="rule"><label class="switch"><input type="checkbox" id="${id}" name="${r.k}" ${th[r.k] ? raw('checked') : ''}><span>${r.label}</span></label><p class="help">${r.help}</p></div>`;
    }
    if (r.type === 'time') {
      return html`<div class="rule rule-inline"><label for="${id}" class="rule-label">${r.label}</label><div class="rule-input"><input type="time" id="${id}" name="${r.k}" value="${th[r.k] ?? ''}"></div><p class="help">${r.help}</p></div>`;
    }
    return html`<div class="rule"><label for="${id}" class="rule-label">${r.label}</label>
      <div class="rule-input"><input type="number" id="${id}" name="${r.k}" inputmode="decimal" min="${r.min}" max="${r.max}" step="${r.step}" value="${th[r.k] ?? ''}" required><span class="unit">${r.unit}</span><output class="eq" data-eq="${r.k}">${ruleEq(r.k, th[r.k])}</output></div>
      <p class="help">${r.help}</p></div>`;
  })}</fieldset>`)}`);
  $('#s-rules-state').textContent = '';
}
function renderNotifyForm() {
  const n = S.settings.notify || {};
  const form = $('#s-notify');
  form.elements.windowsToast.checked = n.windowsToast !== false;
  const sev = Array.isArray(n.severities) ? n.severities : ['critical', 'warning'];
  $$('input[name="sev"]', form).forEach((c) => { c.checked = sev.includes(c.value); });
}
function renderBrowserCard() {
  const perm = $('#s-perm');
  if (!perm) return;
  const p = notifSupported() ? Notification.permission : 'unsupported';
  perm.textContent = {
    granted: 'Асаалттай — энэ цонх ард байхад анхааруулга ирвэл гарч ирэх мэдэгдэл авна.',
    default: 'Унтраалттай — Асаах дараад хөтөч асуухад мэдэгдлийг зөвшөөрнө үү.',
    denied: 'Хориглогдсон — хөтчийн тохиргооноос (хаягийн мөрөн дэх цоожны дүрс) энэ сайтад мэдэгдлийг зөвшөөрнө үү.',
    unsupported: 'Энэ хаяг дээр боломжгүй. Самбарыг сервер компьютер дээр http://localhost:8080 хаягаар нээнэ үү.',
  }[p];
  const btn = $('#s-perm-btn');
  btn.hidden = p === 'granted' || p === 'unsupported';
  $('#s-sound').checked = !!S.prefs.sound;
  $$('input[name="bsev"]').forEach((c) => { c.checked = S.prefs.bsev.includes(c.value); });
  $('#s-theme').value = S.prefs.theme;
  const note = $('#s-perm-note');
  if (note) {
    const sevs = serverPopupSevs();
    note.hidden = !sevs.length;
    note.textContent = sevs.length
      ? `Программын Windows мэдэгдэл ${sevs.map((x) => SEV_LABEL[x].toLowerCase()).join(' ба ')} анхааруулгад асаалттай тул хөтөч тэдгээрийг дахин гаргахгүй (энэ хуудас дотор харуулсаар байна).`
      : '';
  }
}
function calRowDirty(tr) { tr.querySelector('.js-save').disabled = false; tr.classList.add('dirty'); }
function renderCalTable() {
  const tbody = $('#sv-body');
  if (tbody.querySelector('tr.dirty')) return; // do not clobber unsaved edits
  const q = $('#sv-q').value.trim().toLowerCase();
  const all = $('#sv-all').checked;
  const list = S.vehicles.filter((v) => (all || v.hasFuel) && (!q || v._search.includes(q)))
    .sort((a, b) => (b.hasFuel - a.hasFuel) || a.shortName.localeCompare(b.shortName, undefined, { numeric: true }));
  if (!list.length) {
    setHTML(tbody, html`<tr><td colspan="8">${S.vehiclesLoaded ? emptyState('search', 'Тохирох машин алга', '') : html`<div class="empty"><span class="spinner"></span><b>Ачаалж байна…</b></div>`}</td></tr>`);
    return;
  }
  setHTML(tbody, html`${list.map((v) => {
    const vs = S.settings?.vehicles?.[v.imei] || {};
    const cal = normCal(v.cal || vs.cal);
    const nOver = Object.values(vs.th || {}).filter((x) => x !== null && x !== undefined && x !== '').length;
    const dis = v.hasFuel ? '' : raw('disabled');
    return html`<tr data-imei="${v.imei}">
      <td><div class="vname">${v.shortName}</div><div class="vsub">${groupLabel(v.group)}${v.hasFuel && v.cal.source === 'gps-server' ? html` · <span title="Литрийг GPS сервер дээр тохируулсан савны хүснэгтээс авч байна. Өөрчлөхийг хүсвэл өөрийн утгаа оруулна уу.">савны хүснэгт</span>` : ''}</div></td>
      <td class="num">${v.hasFuel ? (v.fuel && isNum(v.fuel.mv) ? `${fmtNum(v.fuel.mv)} мВ` : html`<span class="muted">—</span>`) : html`<span class="muted">мэдрэгчгүй</span>`}</td>
      <td class="num"><input type="number" name="emptyMv" min="0" max="20000" step="1" value="${cal.emptyMv}" ${dis} aria-label="Хоосон үеийн заалт, ${v.shortName}"></td>
      <td class="num"><input type="number" name="fullMv" min="0" max="20000" step="1" value="${cal.fullMv}" ${dis} aria-label="Дүүрэн үеийн заалт, ${v.shortName}"></td>
      <td class="num"><input type="number" name="tankLiters" min="1" max="10000" step="1" value="${cal.tankLiters ?? ''}" placeholder="—" ${dis} aria-label="Савны хэмжээ литрээр, ${v.shortName}"></td>
      <td><label class="switch sm"><input type="checkbox" name="muted" ${v.muted ? raw('checked') : ''}><span class="sr-only">${v.shortName} мэдэгдэл хаах</span></label></td>
      <td>${nOver ? html`<button type="button" class="link js-open" data-imei="${v.imei}">${nOver} өөрийн</button>` : html`<button type="button" class="link subtle js-open" data-imei="${v.imei}">алга</button>`}</td>
      <td><button type="button" class="btn small primary js-save" disabled>Хадгалах</button></td>
    </tr>`;
  })}`);
}
function readCal(get) {
  const e = get('emptyMv'), f = get('fullMv'), t = get('tankLiters');
  const cal = { emptyMv: Number(e), fullMv: Number(f), tankLiters: t === '' || t === null || t === undefined ? null : Number(t) };
  if (!isNum(e) || !isNum(f)) return { error: 'Хоосон ба дүүрэн үеийн заалтад тоо оруулна уу.' };
  if (Math.abs(cal.fullMv - cal.emptyMv) < 100) return { error: 'Дүүрэн ба хоосон заалт дор хаяж 100 мВ-оор ялгаатай байх ёстой.' };
  if (cal.emptyMv < 0 || cal.fullMv < 0 || cal.emptyMv > 20000 || cal.fullMv > 20000) return { error: 'Заалт 0-ээс 20 000 мВ-ийн хооронд байх ёстой.' };
  if (cal.tankLiters !== null && !(cal.tankLiters > 0 && cal.tankLiters <= 10000)) return { error: 'Савны хэмжээ 1-ээс 10 000 литрийн хооронд байх ёстой (эсвэл хоосон).' };
  return { cal };
}
async function saveVehicleSettings(imei, body) {
  const res = await api(`/api/vehicles/${encodeURIComponent(imei)}/settings`, { method: 'PUT', body });
  if (S.settings) {
    S.settings.vehicles = S.settings.vehicles || {};
    const cur = S.settings.vehicles[imei] || {};
    if (res && res.settings && typeof res.settings === 'object') S.settings.vehicles[imei] = res.settings;
    else {
      const th = { ...(cur.th || {}) };
      for (const [k, val] of Object.entries(body.th || {})) { if (val === null) delete th[k]; else th[k] = val; }
      S.settings.vehicles[imei] = { ...cur, ...body, th };
    }
  }
  const v = S.byImei.get(imei);
  if (res && res.vehicle && String(res.vehicle.imei) === imei && v) {
    const nv = normVehicle(res.vehicle);
    const i = S.vehicles.indexOf(v);
    if (i >= 0) S.vehicles[i] = nv;
    S.byImei.set(imei, nv);
  } else if (v) {
    if (body.cal) v.cal = normCal(body.cal);
    if (body.muted !== undefined) v.muted = !!body.muted;
  }
  if (S.view === 'fleet') renderFleet();
  if (S.detail && S.detail.imei === imei) { renderDetailHead(); renderDetailStats(); if (S.detail.data) drawDetailChart(true); renderDetailAlerts(); }
  refreshVehiclesSoon();
}

// ---------------------------------------------------------------- VEHICLE DETAIL drawer
function hoursFor(at) {
  if (!isNum(at)) return 24;
  const age = now() - at;
  if (age <= 20 * HOUR) return 24;
  if (age <= 44 * HOUR) return 48;
  if (age <= 6.5 * 24 * HOUR) return 168;
  if (age <= 29 * 24 * HOUR) return 720;
  return 1440;
}
const focusSpan = (hours) => (hours <= 24 ? 6 * HOUR : hours <= 48 ? 10 * HOUR : hours <= 168 ? 36 * HOUR : 72 * HOUR);
const HISTORY_KEPT_H = 1464; // the server keeps detailed samples this long (61 days, keepHours)
const beyondHistory = (at) => isNum(at) && at < now() - HISTORY_KEPT_H * HOUR;
/** Opened from an alert older than the detailed history: show that alert's card and a note
 *  instead of zooming the chart into an empty window. */
async function showOldAlert(d, at) {
  d.oldAlert = { t: at, alert: null };
  renderDetailAlerts();
  let a = S.alerts.list.find((x) => x.imei === d.imei && x.t === at) || null;
  if (!a) {
    try {
      const r = await api(`/api/alerts?imei=${encodeURIComponent(d.imei)}&since=${Math.round(at) - 1000}&until=${Math.round(at) + 1000}&limit=5`);
      a = (Array.isArray(r) ? r.map(normAlert) : []).find((x) => x.t === at) || (Array.isArray(r) && r[0] ? normAlert(r[0]) : null);
    } catch { a = null; }
  }
  if (S.detail !== d || !d.oldAlert || d.oldAlert.t !== at) return;
  d.oldAlert.alert = a;
  renderDetailAlerts();
}
function showDrawer(imei, at) {
  const dr = $('#drawer');
  if (S.detail && S.detail.imei === imei) {
    if (isNum(at) && at !== S.detail.at) {
      S.detail.at = at;
      const need = hoursFor(at);
      if (need > S.detail.hours) { S.detail.hours = need; setRangeButtons(); loadDetail(); }
      else if (beyondHistory(at)) showOldAlert(S.detail, at);
      else if (S.detail.data) focusChartOn(at);
    }
    return;
  }
  teardownDetail();
  if (dr.hidden) S.lastFocus = document.activeElement;
  S.detail = { imei, at, hours: hoursFor(at), data: null, chart: null, map: null, marker: null, alertLayer: null, req: 0, loadedAt: 0 };
  dr.hidden = false;
  document.body.classList.add('drawer-open');
  requestAnimationFrame(() => dr.classList.add('open'));
  $('#d-body').scrollTop = 0;
  setRangeButtons();
  renderDetailHead();
  renderDetailStats();
  renderDetailForm();
  setHTML($('#d-alerts'), html`<div class="empty small"><span class="spinner"></span>Ачаалж байна…</div>`);
  $('#d-levels').innerHTML = '';
  $('#d-zoomreset').hidden = true;
  S.detail.chart = new FuelChart($('#d-chart'), {
    onAlertClick: (a) => highlightDetailAlert(a.t, a.id),
    onZoomChange: (z) => { $('#d-zoomreset').hidden = !z; },
  });
  initDetailMap();
  loadDetail();
  setTimeout(() => $('#d-close')?.focus({ preventScroll: true }), 60);
}
function hideDrawer() {
  const dr = $('#drawer');
  if (!S.detail && dr.hidden) return;
  teardownDetail();
  dr.classList.remove('open');
  document.body.classList.remove('drawer-open');
  setTimeout(() => { if (!S.detail) dr.hidden = true; }, 230);
  if (S.lastFocus && document.contains(S.lastFocus)) { try { S.lastFocus.focus({ preventScroll: true }); } catch { /* ignore */ } }
  S.lastFocus = null;
}
function teardownDetail() {
  const d = S.detail;
  if (!d) return;
  try { d.chart?.destroy(); } catch { /* ignore */ }
  try { d.map?.remove(); } catch { /* ignore */ }
  const m = $('#d-map');
  m.className = 'd-map';
  m.textContent = '';
  S.detail = null;
}
function setRangeButtons() {
  const h = S.detail?.hours ?? 24;
  $$('#d-range button').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.h) === h)));
}
function renderDetailHead() {
  const d = S.detail;
  if (!d) return;
  const v = S.byImei.get(d.imei);
  $('#d-title').textContent = v ? v.shortName : S.vehiclesLoaded ? 'Тодорхойгүй машин' : 'Ачаалж байна…';
  setHTML($('#d-sub'), v
    ? html`${statusPill(v)}<span>${groupLabel(v.group)}</span>${v.device ? html`<span class="sep">·</span><span>${v.device}</span>` : ''}<span class="sep">·</span><span class="mono">IMEI ${v.imei}</span>${v.muted ? html`<span class="tag">${icon('mute')}Мэдэгдэл хаасан</span>` : ''}${v.name && v.name.trim() !== v.shortName ? html`<div class="d-fullname">${v.name}</div>` : ''}`
    : html`<span class="mono">IMEI ${d.imei}</span>`);
}
function renderDetailStats() {
  const d = S.detail;
  if (!d) return;
  const v = S.byImei.get(d.imei);
  const el = $('#d-stats');
  if (!v) { setHTML(el, S.vehiclesLoaded ? emptyState('search', 'Машин олдсонгүй', 'GPS бүртгэлээс хасагдсан байж болзошгүй.') : html`<div class="empty small"><span class="spinner"></span>Ачаалж байна…</div>`); return; }
  const f = v.fuel;
  const th = thFor(v.imei);
  let fuelBlock;
  const fs = v.hasFuel ? fuelState(v) : null;
  if (!v.hasFuel) fuelBlock = html`<div class="big-fuel none"><span class="bf-num">—</span><span class="bf-sub">Энэ машин түлшний мэдрэгчгүй.</span></div>`;
  else if (fs === 'fault') fuelBlock = html`<div class="big-fuel nosig"><span class="bf-num">Гэмтэлтэй</span><span class="bf-sub">${f?.fault?.text || 'Түлшний мэдрэгч хүчинтэй заалт өгөхгүй байна (салсан, гацсан эсвэл эвдэрсэн)'}. Түвшинг харуулахгүй: заалт нь найдваргүй.</span></div>`;
  else if (fs === 'offline') fuelBlock = html`<div class="big-fuel wait"><span class="bf-num">Мэдээлэл алга</span><span class="bf-sub">${v.lastSeen ? `${fmtFull(v.lastSeen)}-с хойш холбогдоогүй.` : 'Энэ машин мэдээлэл илгээгээгүй.'} Зогсоолд байхдаа дахин мэдээлэхэд түвшинг хэмжинэ.</span></div>`;
  else if (fs === 'wait') fuelBlock = html`<div class="big-fuel wait"><span class="bf-num">Хүлээж байна…</span><span class="bf-sub">Түвшинг машин зогсож байхад хэмждэг. Тогтвортой заалт хараахан алга.</span></div>`;
  else {
    const p = clamp(fuelPct(v), 0, 100);
    const L = fuelLitres(v);
    const low = Number(th.lowFuelPct ?? 10);
    fuelBlock = html`<div class="big-fuel ${p <= low ? 'low' : p <= 25 ? 'mid' : ''}">
      <div class="bf-top"><span class="bf-num">${fmtNum(p)}%</span>${L !== null ? html`<span class="bf-l">${fmtNum(L)} л${v.cal.tankLiters ? ` / ${fmtNum(v.cal.tankLiters)}` : ''}</span>` : ''}</div>
      <span class="gbar big"><i style="width:${p.toFixed(1)}%"></i></span>
      <span class="bf-sub">${fmtNum(f.mv)} мВ · зогсоолд хэмжсэн: ${f.trustedAt ? relSpan(f.trustedAt) : 'саяхан'}</span></div>`;
  }
  const pwr = v.pwrMv;
  const pcut = Number(th.powerCutMv ?? 5000);
  const off = v.status === 'offline';
  // engine state follows the status (charging voltage / movement); the ignition wire alone
  // reads "on" permanently on many trackers
  const engine = off ? '—' : v.status === 'moving' || v.status === 'idle' ? 'Асаалттай' : 'Унтраастай';
  const engineNote = off ? (v.ign === 1 ? 'сүүлд: гал асаалттай' : v.ign === 0 ? 'сүүлд: унтраастай' : '')
    : engine === 'Унтраастай' && v.ign === 1 ? 'галын утас асаалттай заана' : '';
  const pwrTxt = isNum(pwr) ? `${fmtNum(pwr / 1000, 1)} В` : '—';
  setHTML(el, html`
    <div class="stat fuel-stat"><span class="k">${icon('fuel')}Саван дахь түлш</span>${fuelBlock}</div>
    <div class="stat"><span class="k">Төлөв</span><span class="v">${statusPill(v)}</span><small>${v.status === 'offline' ? STATUS.offline.long : statusLong(v)}</small></div>
    <div class="stat"><span class="k">Хурд</span><span class="v">${v.status === 'offline' || v.speed === null ? '—' : `${fmtNum(v.speed)} км/ц`}</span></div>
    <div class="stat"><span class="k">Хөдөлгүүр</span><span class="v">${engine}</span><small>${engineNote}</small></div>
    <div class="stat"><span class="k">Трекерийн тэжээл</span><span class="v">${off ? '—' : pwrTxt}</span><small>${off ? (isNum(pwr) ? `сүүлд ${pwrTxt}` : '') : isNum(pwr) && pwr < pcut ? 'унтраастай — масс таслуур?' : ''}</small></div>
    <div class="stat"><span class="k">Сүүлийн мэдээ</span><span class="v">${relSpan(v.lastSeen)}</span><small>${v.lastSeen ? fmtFull(v.lastSeen) : ''}</small></div>
    <div class="stat"><span class="k">Нээлттэй анхааруулга</span><span class="v badges">${alertBadges(v.activeAlerts, v.muted)}${!v.activeAlerts.critical && !v.activeAlerts.warning ? html`<span class="none-txt">Алга</span>` : ''}</span>${(v.activeAlerts.critical || v.activeAlerts.warning) ? html`<button type="button" class="link small" data-action="ack-vehicle">Бүгдтэй танилцах</button>` : ''}</div>
  `);
}
async function loadDetail(keepView = false) {
  const d = S.detail;
  if (!d) return;
  const req = ++d.req;
  const hours = d.hours;
  const host = $('#d-chart');
  host.classList.add('loading');
  try {
    const data = await api(`/api/vehicles/${encodeURIComponent(d.imei)}/history?hours=${hours}`);
    if (S.detail !== d || req !== d.req) return;
    const to = now();
    d.data = {
      track: Array.isArray(data?.track) ? data.track : [],
      stops: Array.isArray(data?.stops) ? data.stops : [],
      samples: Array.isArray(data?.samples) ? data.samples : [],
      levels: Array.isArray(data?.levels) ? data.levels : [],
      alerts: (Array.isArray(data?.alerts) ? data.alerts : []).map(normAlert).sort((a, b) => (b.t ?? 0) - (a.t ?? 0)),
      from: to - hours * HOUR,
      to,
    };
    for (const a of d.data.alerts) S.seen.add(a.id);
    d.loadedAt = Date.now();
    d.error = null;
    drawDetailChart(keepView);
    renderDetailAlerts();
    renderLevelsTable();
    updateDetailMap();
    if (isNum(d.at) && !keepView) {
      if (beyondHistory(d.at)) showOldAlert(d, d.at);
      else focusChartOn(d.at);
    }
  } catch (e) {
    if (S.detail !== d || req !== d.req) return;
    d.error = e.message;
    if (!d.data) setHTML($('#d-alerts'), emptyState('wifi-off', 'Түүхийг ачаалж чадсангүй', e.message, { id: 'retry-detail', label: 'Дахин оролдох' }));
    toast({ sev: 'warning', title: 'Машины түүхийг ачаалж чадсангүй', body: e.message });
  } finally {
    if (S.detail === d && req === d.req) host.classList.remove('loading');
  }
}
function drawDetailChart(keepView) {
  const d = S.detail;
  if (!d || !d.data || !d.chart) return;
  const v = S.byImei.get(d.imei);
  d.chart.setData({ ...d.data, cal: calFor(d.imei), th: thFor(d.imei), hasFuel: v ? v.hasFuel : true, sensorOk: v?.fuel?.sensorOk !== false, typeLabel }, { keepView });
  $('#d-zoomreset').hidden = !d.chart.isZoomed();
}
function renderDetailAlerts() {
  const d = S.detail;
  if (!d || !d.data) return;
  const list = d.data.alerts;
  const el = $('#d-alerts');
  const old = d.oldAlert;
  const oldBlock = old ? html`<div class="old-alert"><p class="help">${icon('info')} Дэлгэрэнгүй түүхийг 61 хоног хадгалдаг; энэ анхааруулга ${fmtFull(old.t)}-нийх тул график сүүлийн 60 хоногийг харуулж байна.</p>${old.alert ? alertItem(old.alert, { compact: true }) : ''}</div>` : '';
  if (!list.length) { keepNoteDrafts(el, () => setHTML(el, html`${oldBlock}${emptyState('check', 'Анхааруулга алга', `Сүүлийн ${d.hours === 1440 ? '60 хоногт' : d.hours === 720 ? '30 хоногт' : d.hours === 168 ? '7 хоногт' : d.hours + ' цагт'} онцгой зүйл гараагүй.`)}`)); return; }
  keepNoteDrafts(el, () => setHTML(el, html`${oldBlock}${list.slice(0, 100).map((a) => alertItem(a, { compact: true }))}${list.length > 100 ? html`<p class="muted small">${list.length}-аас сүүлийн 100-г харуулж байна.</p>` : ''}`));
}
/** Zoom the detail chart around an alert moment (covering the whole anomaly when it has a start). */
function focusChartOn(t, id) {
  const d = S.detail;
  if (!d || !d.chart || !isNum(t)) return;
  const a = d.data?.alerts.find((x) => (id !== undefined && String(x.id) === String(id)) || x.t === t);
  let center = t, span = focusSpan(d.hours);
  if (a && isNum(a.fromT) && a.fromT < a.t) {
    center = (a.fromT + a.t) / 2;
    span = Math.max(span, (a.t - a.fromT) * 1.6);
  }
  d.chart.focus(center, span);
  highlightDetailAlert(t, a ? a.id : id);
}
function highlightDetailAlert(t, id) {
  const el = $('#d-alerts');
  $$('.al.focus', el).forEach((x) => x.classList.remove('focus'));
  let target = null;
  if (id !== undefined) target = el.querySelector(`.al[data-id="${CSS.escape(String(id))}"]`);
  if (!target && isNum(t)) target = $$('.al', el).find((x) => Number(x.dataset.t) === t);
  if (target) {
    target.classList.add('focus');
    target.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
}
function renderLevelsTable() {
  const d = S.detail;
  if (!d || !d.data) return;
  const cal = calFor(d.imei);
  const lv = d.data.levels.filter((l) => Array.isArray(l) && isNum(l[0]) && isNum(l[1])).slice().sort((a, b) => b[0] - a[0]);
  if (!lv.length) { setHTML($('#d-levels'), html`<p class="muted small">Энэ хугацаанд найдвартай заалт алга.</p>`); return; }
  const fault = S.byImei.get(d.imei)?.fuel?.sensorOk === false;
  setHTML($('#d-levels'), html`${fault ? html`<p class="help warn-text">Түлшний мэдрэгч гэмтэлтэй — эдгээр заалт найдваргүй.</p>` : ''}<table class="tbl mini${fault ? ' fault' : ''}"><thead><tr><th>Цаг</th><th class="num">Түвшин</th>${cal.tankLiters ? html`<th class="num">Литр</th>` : ''}<th class="num">Мэдрэгч (мВ)</th></tr></thead><tbody>
    ${lv.slice(0, 400).map(([t, mv]) => html`<tr><td>${fmtFull(t)}</td><td class="num">${fmtNum(mvToPct(mv, cal), 1)}%</td>${cal.tankLiters ? html`<td class="num">${fmtNum((mvToPct(mv, cal) / 100) * cal.tankLiters)} л</td>` : ''}<td class="num">${fmtNum(mv)}</td></tr>`)}
  </tbody></table>`);
}
function initDetailMap() {
  const d = S.detail;
  const el = $('#d-map');
  if (!d) return;
  if (!window.L) { el.classList.add('no-map'); el.textContent = 'Газрын зураг байхгүй (газрын зургийг ачаалах интернэт холболт алга).'; return; }
  d.map = L.map(el, { zoomControl: true, scrollWheelZoom: false, attributionControl: true, preferCanvas: true }).setView([46.8, 103.8], 5);
  addBaseLayers(d.map);
  d.placesLayer = L.layerGroup().addTo(d.map);
  drawPlaces(d.placesLayer);
  followPlaces(d.map);
  d.alertLayer = L.layerGroup().addTo(d.map);
  d.centered = false;
  updateDetailMap();
  setTimeout(() => { if (S.detail === d) d.map?.invalidateSize(); }, 260);
}
function cssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#888'; }
function updateDetailMap() {
  const d = S.detail;
  if (!d) return;
  const v = S.byImei.get(d.imei);
  const foot = $('#d-map-foot');
  if (v && validLatLng(v)) {
    setHTML(foot, html`${icon('pin')}<span class="mono">${v.lat.toFixed(5)}, ${v.lng.toFixed(5)}</span><a class="link" href="https://www.openstreetmap.org/?mlat=${v.lat}&mlon=${v.lng}#map=14/${v.lat}/${v.lng}" target="_blank" rel="noopener noreferrer">Том газрын зураг нээх</a>`);
  } else setHTML(foot, html`<span class="muted">Байршил хараахан ирээгүй.</span>`);
  if (!d.map || !v || !validLatLng(v)) return;
  if (!d.marker) d.marker = L.marker([v.lat, v.lng], { icon: markerIcon(v), keyboard: false, zIndexOffset: 1000 }).addTo(d.map);
  else { d.marker.setLatLng([v.lat, v.lng]); d.marker.setIcon(markerIcon(v)); }
  d.alertLayer.clearLayers();
  // Route driven in the chart period (history.track = [[t, lat, lng, speed], ...])
  const pts = (d.data?.track || []).filter((p) => Array.isArray(p) && isNum(p[1]) && isNum(p[2]) && !(Number(p[1]) === 0 && Number(p[2]) === 0)).map((p) => [Number(p[1]), Number(p[2])]);
  if (pts.length > 1) L.polyline(pts, { color: cssVar('--accent'), weight: 3, opacity: 0.7, interactive: false }).addTo(d.alertLayer);
  if (pts.length > 1) L.circleMarker(pts[0], { radius: 5, color: cssVar('--accent'), weight: 2, fillColor: cssVar('--surface'), fillOpacity: 1 })
    .bindTooltip(esc(`Энэ хугацааны эхэнд энд байсан`)).addTo(d.alertLayer);
  for (const [t0, t1, lat, lng] of d.data?.stops || []) {
    L.marker([lat, lng], { icon: L.divIcon({ className: '', html: `<i class="trail-stop" style="border-color:${cssVar('--accent')}"></i>`, iconSize: [10, 10], iconAnchor: [5, 5] }), keyboard: false })
      .bindTooltip(esc(`Зогссон ${fmtFull(t0)} – ${fmtFull(t1)} (${fmtDur(t1 - t0)})`))
      .on('click', () => focusChartOn(t0))
      .addTo(d.alertLayer);
  }
  if (!d.centered || (pts.length > 1 && !d.trackFitted)) {
    if (pts.length > 1) { d.map.fitBounds(L.latLngBounds([...pts, [v.lat, v.lng]]), { padding: [18, 18], maxZoom: 13 }); d.trackFitted = true; }
    else d.map.setView([v.lat, v.lng], 12);
    d.centered = true;
  }
  const colors = { critical: cssVar('--crit'), warning: cssVar('--warn'), info: cssVar('--info') };
  for (const a of d.data?.alerts || []) {
    if (!isNum(a.lat) || !isNum(a.lng) || (Number(a.lat) === 0 && Number(a.lng) === 0)) continue;
    const c = a.type === 'refuel' ? cssVar('--good') : colors[a.severity];
    L.circleMarker([Number(a.lat), Number(a.lng)], { radius: 6, color: cssVar('--surface'), weight: 2, fillColor: c, fillOpacity: 0.95 })
      .bindTooltip(esc(`${a.title || typeLabel(a.type)} — ${fmtTime(a.t, now())}`))
      .on('click', () => focusChartOn(a.t, a.id))
      .addTo(d.alertLayer);
  }
}
function renderDetailForm() {
  const d = S.detail;
  if (!d) return;
  const form = $('#d-form');
  const v = S.byImei.get(d.imei);
  const vs = S.settings?.vehicles?.[d.imei] || {};
  const cal = normCal(v?.cal || vs.cal);
  const th = vs.th || {};
  const g = S.settings?.thresholds || {};
  const nOver = OVERRIDE_KEYS.filter((k) => isNum(th[k])).length;
  const muted = v ? v.muted : !!vs.muted;
  setHTML(form, html`
    <h3>Энэ машины тохиргоо</h3>
    <div class="form-grid3">
      <label class="field"><span>Хоосон үеийн заалт (мВ)</span><input type="number" name="emptyMv" min="0" max="20000" step="1" value="${cal.emptyMv}"></label>
      <label class="field"><span>Дүүрэн үеийн заалт (мВ)</span><input type="number" name="fullMv" min="0" max="20000" step="1" value="${cal.fullMv}"></label>
      <label class="field"><span>Савны хэмжээ (литр)</span><input type="number" name="tankLiters" min="1" max="10000" step="1" value="${cal.tankLiters ?? ''}" placeholder="тодорхойгүй"></label>
    </div>
    <p class="help">${v?.fuel && isNum(v.fuel.mv) ? `Сүүлийн тогтворжсон заалт: ${fmtNum(v.fuel.mv)} мВ. ` : ''}${v?.fuel && isNum(v.fuel.rawMv) ? `Мэдрэгч яг одоо: ${fmtNum(v.fuel.rawMv)} мВ${v.status === 'moving' ? ' (явж байгаа, найдваргүй)' : ''}. ` : ''}${cal.source === 'gps-server' ? 'Литрийг одоо GPS сервер дээр тохируулсан савны хүснэгтээс авч байна; үүнийг өөрчлөх бол л эдгээр нүдийг засна уу. ' : ''}Тохируулахдаа сав бараг хоосон үеийн тогтворжсон заалтыг, дараа нь дүүргэсний дараах заалтыг тэмдэглэнэ. Савны хэмжээг оруулбал хэмжээг литрээр харуулна.${cal.source === 'user' ? html` <button type="button" class="link" data-action="reset-cal">Анхны тохируулгыг ашиглах</button>` : ''}</p>
    <label class="switch"><input type="checkbox" name="muted" ${muted ? raw('checked') : ''}><span>Энэ машины мэдэгдлийг хаах</span></label>
    <p class="help">Анхааруулга бүртгэгдэж жагсаалтад харагдсаар байх боловч гарч ирэх мэдэгдэл, дуу, Windows мэдэгдэл илгээхгүй.</p>
    <details class="overrides" ${nOver ? raw('open') : ''}>
      <summary>Энэ машины өөрийн анхааруулгын дүрэм ${nOver ? html`<span class="tag">${nOver} тохируулсан</span>` : html`<span class="muted">(нийтийн дүрмийг ашиглаж байна)</span>`}</summary>
      <p class="help">Саарал өнгөөр харагдах нийтийн утгыг ашиглах бол нүдийг хоосон үлдээнэ үү.</p>
      <div class="form-grid3">${OVERRIDE_KEYS.map((k) => html`<label class="field"><span>${RULE_BY_KEY[k].label} <small>${RULE_BY_KEY[k].unit}</small></span><input type="number" name="th_${k}" inputmode="decimal" min="0" step="any" value="${isNum(th[k]) ? th[k] : ''}" placeholder="${isNum(g[k]) ? String(g[k]) : ''}">${RULE_BY_KEY[k].eq ? html`<output class="eq small" data-veq="${k}">${ruleEq(k, isNum(th[k]) ? th[k] : g[k], cal)}</output>` : ''}</label>`)}</div>
    </details>
    <div class="form-actions"><button type="submit" class="btn primary">Машины тохиргоог хадгалах</button><span class="save-state" role="status"></span></div>
  `);
}
async function saveDetailForm(e) {
  e.preventDefault();
  const d = S.detail;
  if (!d) return;
  const form = $('#d-form');
  const fd = new FormData(form);
  const state = form.querySelector('.save-state');
  const { cal, error } = readCal((k) => fd.get(k));
  if (error) { state.textContent = error; state.className = 'save-state err'; return; }
  const th = {};
  for (const k of OVERRIDE_KEYS) {
    const val = fd.get('th_' + k);
    if (val !== null && val !== '') {
      if (!isNum(val) || Number(val) < 0) { state.textContent = `“${RULE_BY_KEY[k].label}” эерэг тоо байх ёстой.`; state.className = 'save-state err'; return; }
      th[k] = Number(val);
    } else th[k] = null; // null = remove this vehicle's own value, use the fleet-wide rule
  }
  const body = { cal, th, muted: fd.get('muted') === 'on' };
  const btn = form.querySelector('button[type=submit]');
  btn.disabled = true;
  state.textContent = 'Хадгалж байна…';
  state.className = 'save-state';
  try {
    await saveVehicleSettings(d.imei, body);
    if (S.detail !== d) return;
    state.textContent = 'Хадгалсан';
    state.className = 'save-state ok';
    const n = Object.values(th).filter((x) => x !== null).length;
    const sum = form.querySelector('.overrides summary');
    if (sum) setHTML(sum, html`Энэ машины өөрийн анхааруулгын дүрэм ${n ? html`<span class="tag">${n} тохируулсан</span>` : html`<span class="muted">(нийтийн дүрмийг ашиглаж байна)</span>`}`);
  } catch (err) {
    state.textContent = `Хадгалагдаагүй: ${err.message}`;
    state.className = 'save-state err';
  } finally {
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------- event wiring
function bindStatic() {
  window.addEventListener('hashchange', route);
  document.addEventListener('pointerdown', unlockAudio, { passive: true });
  document.addEventListener('keydown', (e) => {
    // alert notes: Enter saves, Escape puts back the saved text
    const note = e.target.closest?.('.js-note');
    if (note) {
      if (e.key === 'Enter') { e.preventDefault(); saveNote(note); note.blur(); }
      else if (e.key === 'Escape') { e.preventDefault(); note.value = note.dataset.saved === '\u0000' ? note.value : (note.dataset.saved || ''); note.blur(); }
      return;
    }
    if (e.key === 'Escape' && S.detail) {
      if (document.activeElement && document.activeElement.closest('.leaflet-container')) return;
      closeVehicle();
    }
  });
  document.addEventListener('focusout', (e) => {
    if (e.target.matches?.('.js-note')) saveNote(e.target);
  });

  // Top bar
  $('#btn-notif').addEventListener('click', requestNotif);
  $('#btn-sound').addEventListener('click', () => {
    S.prefs.sound = !S.prefs.sound;
    savePref('sound', S.prefs.sound);
    if (S.prefs.sound) beep('warning');
    renderNotifBtn();
  });
  $('#btn-test').addEventListener('click', testNotification);
  // Counter badges show a temporary view; the Alerts tab's own (saved) filters are kept.
  const showOpen = (sev) => {
    showTempAlerts({ sev: [sev], unacked: true, range: 2160, type: '', imei: '' }, `танилцаагүй ${sev === 'critical' ? 'ноцтой анхааруулга' : 'сэрэмжлүүлэг'}, сүүлийн 90 хоног`);
  };
  $('#cnt-crit').addEventListener('click', () => showOpen('critical'));
  $('#cnt-warn').addEventListener('click', () => showOpen('warning'));

  // Generic actions (buttons rendered inside empty states, banners, etc.)
  document.addEventListener('click', (e) => {
    const act = e.target.closest('[data-action]');
    if (act) {
      const a = act.dataset.action;
      if (a === 'retry-vehicles') { S.vehiclesError = null; renderFleet(); loadVehicles(); }
      else if (a === 'retry-alerts') loadAlerts();
      else if (a === 'retry-evidence') loadEvidence();
      else if (a === 'retry-report') loadReport();
      else if (a === 'retry-settings') renderSettings();
      else if (a === 'retry-detail') loadDetail();
      else if (a === 'clear-fleet') {
        Object.assign(S.fleet, { q: '', group: '', status: '', equip: '', problems: false });
        syncFleetControls();
        renderFleet();
      } else if (a === 'enable-notif') requestNotif();
      else if (a === 'refresh-new') refreshNew();
      else if (a === 'dismiss-notif-hint') { savePref('notifHintDismissed', true); renderBanners(); }
      else if (a === 'alerts-show-saved') restoreAlertFilters();
      else if (a === 'ack-vehicle' && S.detail) ackVehicle(S.detail.imei);
      else if (a === 'reset-cal' && S.detail) resetCalibration(S.detail.imei);
      return;
    }
    const ack = e.target.closest('.js-ack');
    if (ack) { e.stopPropagation(); ackAlert(ack.dataset.id, ack); return; }
    const verdict = e.target.closest('.js-verdict');
    if (verdict) { e.stopPropagation(); setVerdict(verdict); return; }
    const reason = e.target.closest('.js-fareason');
    if (reason) { e.stopPropagation(); setVerdict(reason, reason.dataset.r); return; }
    const open = e.target.closest('[data-open]');
    if (open) { openVehicle(open.dataset.open); return; }
    const closeBtn = e.target.closest('[data-close]');
    if (closeBtn) { closeVehicle(); }
  });

  // Fleet
  $('#f-q').addEventListener('input', debounce((e) => { S.fleet.q = e.target.value; renderFleet(); }, 120));
  $('#f-group').addEventListener('change', (e) => { S.fleet.group = e.target.value; saveFleet(); renderFleet(); });
  $('#f-status').addEventListener('change', (e) => { S.fleet.status = e.target.value; saveFleet(); renderFleet(); });
  $('#f-equip').addEventListener('change', (e) => { S.fleet.equip = e.target.value; saveFleet(); renderFleet(); });
  $('#f-problems').addEventListener('change', (e) => { S.fleet.problems = e.target.checked; saveFleet(); renderFleet(); });
  $('#fleet-equip-body').addEventListener('click', (e) => {
    const b = e.target.closest('[data-equip]');
    if (!b) return;
    S.fleet.equip = S.fleet.equip === b.dataset.equip ? '' : b.dataset.equip;
    syncFleetControls();
    saveFleet();
    renderFleet();
  });
  $('#fleet-tiles').addEventListener('click', (e) => {
    const t = e.target.closest('[data-tile]');
    if (!t) return;
    const k = t.dataset.tile;
    const f = S.fleet;
    if (k === 'all') Object.assign(f, { status: '', equip: '', problems: false });
    else if (k === 'problems') f.problems = !f.problems;
    else f.status = f.status === k ? '' : k;
    syncFleetControls();
    saveFleet();
    renderFleet();
  });
  $('.fleet-tbl thead').addEventListener('click', (e) => {
    const b = e.target.closest('[data-sort]');
    if (!b) return;
    const k = b.dataset.sort;
    if (S.fleet.sort === k) S.fleet.dir = -S.fleet.dir;
    else { S.fleet.sort = k; S.fleet.dir = SORT_DEFAULT_DIR[k] ?? 1; }
    saveFleet();
    renderFleet();
  });
  const rowOpen = (tbodySel) => {
    const tb = $(tbodySel);
    tb.addEventListener('click', (e) => {
      if (e.target.closest('a, button, input, label')) return;
      const tr = e.target.closest('tr[data-imei]');
      if (tr) openVehicle(tr.dataset.imei);
    });
    tb.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const tr = e.target.closest('tr[data-imei]');
      if (tr && e.target === tr) { e.preventDefault(); openVehicle(tr.dataset.imei); }
    });
  };
  rowOpen('#fleet-body');
  rowOpen('#r-body');

  // Map
  $('#map-filter').addEventListener('click', (e) => {
    const b = e.target.closest('[data-f]');
    if (!b) return;
    S.map.filter = b.dataset.f;
    saveView('mapFilter', S.map.filter);
    renderMap();
  });
  $('#m-group').addEventListener('change', (e) => {
    S.map.group = e.target.value;
    saveView('mapGroup', S.map.group);
    mapFitted = false; // show the whole chosen group
    renderMap();
    renderPageSub();
  });
  const mapQ = $('#map-q');
  const side = $('.map-side');
  const searching = () => side.classList.toggle('searching', document.activeElement === mapQ); // phones: the list opens over the map only while typing
  mapQ.addEventListener('input', debounce(() => { S.map.q = mapQ.value; S.map.active = 0; renderMapList(); searching(); }, 100));
  mapQ.addEventListener('focus', searching);
  mapQ.addEventListener('blur', () => setTimeout(searching, 150));
  mapQ.addEventListener('keydown', (e) => {
    const rows = $$('#map-list [data-locate]');
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!rows.length) return;
      S.map.active = clamp(S.map.active + (e.key === 'ArrowDown' ? 1 : -1), 0, rows.length - 1);
      rows.forEach((r, i) => r.classList.toggle('active', i === S.map.active));
      rows[S.map.active].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      S.map.q = mapQ.value; // the debounced input may not have run yet
      renderMapList();
      const r = $$('#map-list [data-locate]')[S.map.active];
      if (r) { selectOnMap(r.dataset.locate); if (matchMedia('(max-width: 720px)').matches) mapQ.blur(); }
    } else if (e.key === 'Escape' && mapQ.value) {
      e.preventDefault();
      mapQ.value = ''; S.map.q = ''; renderMapList(); searching();
    }
  });
  $('#map-list').addEventListener('click', (e) => {
    const pb = e.target.closest('[data-pick]');
    if (pb) {
      const id = pb.dataset.pick;
      const list = S.map.trailPick;
      S.map.trailPick = list.includes(id) ? list.filter((x) => x !== id) : list.length >= TRAIL_COLORS.length ? list : [...list, id];
      renderMapList();
      drawTrails();
      return;
    }
    const r = e.target.closest('[data-locate]');
    if (!r) return;
    selectOnMap(r.dataset.locate);
    if (matchMedia('(max-width: 720px)').matches) mapQ.blur();
  });
  $('#map-names').addEventListener('change', (e) => {
    S.map.names = e.target.checked;
    savePref('mapNames', S.map.names);
    renderMap();
  });
  $('#map-fit').addEventListener('click', fitMap);
  $('#map-trail').value = String(S.map.trail || 0);
  $('#map-trail-day').hidden = S.map.trail !== 'day';
  $('#map-trail-day').value = trailDayValue();
  $('#map-trail-day').max = trailDayValue();
  $('#map-trail').addEventListener('change', (e) => {
    S.map.trail = e.target.value === 'day' ? 'day' : Number(e.target.value) || 0;
    savePref('mapTrail', S.map.trail);
    $('#map-trail-day').hidden = S.map.trail !== 'day';
    loadTrails();
  });
  $('#map-trail-day').addEventListener('change', (e) => {
    if (!e.target.value) return;
    S.map.trailDay = e.target.value;
    loadTrails();
  });
  setInterval(() => { if (S.map.trail && S.view === 'map' && !document.hidden) loadTrails(true); }, 5 * 60e3);

  // Alerts
  $('#a-sev').addEventListener('click', (e) => {
    const b = e.target.closest('[data-sev]');
    if (!b) return;
    const f = S.alerts.f;
    const s = b.dataset.sev;
    f.sev = f.sev.includes(s) ? f.sev.filter((x) => x !== s) : SEVS.filter((x) => x === s || f.sev.includes(x));
    alertFilterChanged();
  });
  $('#a-type').addEventListener('change', (e) => { S.alerts.f.type = e.target.value; alertFilterChanged(); });
  $('#a-veh').addEventListener('change', (e) => { S.alerts.f.imei = e.target.value; alertFilterChanged(); });
  $('#a-range').addEventListener('change', (e) => { S.alerts.f.range = Number(e.target.value); alertFilterChanged(); });
  $('#a-unacked').addEventListener('change', (e) => { S.alerts.f.unacked = e.target.checked; alertFilterChanged(); });
  $('#a-refresh').addEventListener('click', () => loadAlerts());
  $('#a-more').addEventListener('click', () => loadAlerts(true));
  $('#a-xlsx').addEventListener('click', (e) => { e.preventDefault(); downloadAlertsExcel(e.currentTarget); });
  $('#a-ackall').addEventListener('click', ackAll);

  // Evidence
  const evF = () => S.evidence.f;
  $('#e-veh').addEventListener('change', (e) => { evF().imei = e.target.value; evFilterChanged(true); });
  $('#e-group').addEventListener('change', (e) => { evF().group = e.target.value; evFilterChanged(false); });
  const evDates = () => {
    const f = evF();
    const a = $('#e-from').value, b = $('#e-to').value;
    if (!a || !b) return;
    [f.from, f.to] = a <= b ? [a, b] : [b, a];
    f.days = null;
    evFilterChanged(true);
  };
  $('#e-from').addEventListener('change', evDates);
  $('#e-to').addEventListener('change', evDates);
  $('#e-days').addEventListener('click', (e) => {
    const b = e.target.closest('[data-days]');
    if (!b) return;
    const f = evF();
    f.days = Number(b.dataset.days);
    f.to = isoDay(now());
    f.from = isoDay(now() - (f.days - 1) * 24 * HOUR);
    evFilterChanged(true);
  });
  $('#e-types').addEventListener('click', (e) => {
    const b = e.target.closest('[data-type]');
    if (!b) return;
    const f = evF();
    const t = b.dataset.type;
    f.types = f.types.includes(t) ? f.types.filter((x) => x !== t) : EV_TYPES.filter((x) => x === t || f.types.includes(x));
    evFilterChanged(true);
  });
  $('#e-verdict').addEventListener('change', (e) => { evF().verdict = e.target.value; evFilterChanged(false); });
  $('#e-min').addEventListener('input', debounce((e) => { evF().minL = Math.max(0, Number(e.target.value) || 0); saveEvFilters(); renderEvidence(); }, 250));
  $('#e-refresh').addEventListener('click', () => loadEvidence());
  $('#e-trucks').addEventListener('click', (e) => {
    const b = e.target.closest('[data-only]');
    if (!b) return;
    const shown = evShown();
    const mine = shown.filter((a) => a.imei === b.dataset.only);
    const onlyMine = shown.every((a) => (a.imei === b.dataset.only) !== S.evidence.off.has(a.id));
    // a second click on the truck that is already the only one ticked brings back all of them
    S.evidence.off = new Set(onlyMine ? [] : shown.filter((a) => !mine.includes(a)).map((a) => a.id));
    renderEvidence();
  });
  $('#e-list').addEventListener('change', (e) => {
    const c = e.target;
    if (c.matches('.js-ev')) evToggle([Number(c.dataset.id)], c.checked);
    else if (c.matches('.js-ev-truck')) evToggle(evShown().filter((a) => a.imei === c.dataset.imei).map((a) => a.id), c.checked);
    else if (c.matches('.js-ev-all')) evToggle(evShown().map((a) => a.id), c.checked);
  });
  $('#e-list').addEventListener('click', (e) => {
    if (e.target.closest('#e-show-unconf')) { evF().unconfirmed = !evF().unconfirmed; renderEvidence(); return; }
    if (e.target.closest('a, button, input, label')) return;
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
    const id = Number(tr.dataset.id);
    evToggle([id], S.evidence.off.has(id));
  });
  $('#e-print').addEventListener('click', openEvidencePack);
  $('#e-xlsx').addEventListener('click', (e) => { e.preventDefault(); downloadEvidenceExcel(e.currentTarget); });
  const alertOpen = (container, inDrawer) => {
    container.addEventListener('click', (e) => {
      if (e.target.closest('button, a, input, label, .al-review')) return;
      const art = e.target.closest('.al');
      if (!art) return;
      const t = toMs(art.dataset.t);
      if (inDrawer) { focusChartOn(t, art.dataset.id); $('#d-chart').scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
      else openVehicle(art.dataset.imei, t);
    });
    container.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const art = e.target.closest('.al');
      if (art && e.target === art) art.click();
    });
  };
  alertOpen($('#alert-list'), false);
  alertOpen($('#d-alerts'), true);

  // Report
  $('#r-period').addEventListener('click', (e) => {
    const b = e.target.closest('[data-h]');
    if (!b) return;
    const h = Number(b.dataset.h);
    if (h === S.report.hours && S.report.rows) return;
    S.report.hours = h;
    loadReport();
  });
  $('#r-group').addEventListener('change', renderReport);
  $('#r-q').addEventListener('input', debounce(renderReport, 120));
  $('#r-fuel').addEventListener('change', renderReport);
  $('#r-refresh').addEventListener('click', () => loadReport(true));
  $('#r-csv').addEventListener('click', exportCsv);
  $('#r-excel-folder').addEventListener('click', (e) => openExcelFolder(e.currentTarget));
  $('#r-xlsx').addEventListener('click', (e) => { e.preventDefault(); downloadExcel(e.currentTarget); });
  $('#f-xlsx').addEventListener('click', (e) => { e.preventDefault(); downloadExcel(e.currentTarget); });
  // fuel receipts check
  $('#r-rc-toggle').addEventListener('click', (e) => {
    const box = $('#r-rc-add');
    box.hidden = !box.hidden;
    e.currentTarget.setAttribute('aria-expanded', String(!box.hidden));
    if (!box.hidden) $('#r-rc-text').focus();
  });
  $('#r-rc-import').addEventListener('click', (e) => importReceipts(e.currentTarget));
  $('#r-rc-filter').addEventListener('click', (e) => {
    const b = e.target.closest('[data-f]');
    if (!b) return;
    S.receipts.filter = b.dataset.f;
    saveView('receiptsFilter', S.receipts.filter);
    renderReceipts();
  });
  $('#r-rc-list').addEventListener('click', (e) => {
    const del = e.target.closest('.js-rc-del');
    if (del) { e.stopPropagation(); deleteReceipt(del.dataset.id); return; }
    if (e.target.closest('.js-rc-more')) { S.receipts.showAll = !S.receipts.showAll; renderReceipts(); return; }
    const tr = e.target.closest('tr[data-imei]');
    if (tr) openVehicle(tr.dataset.imei, Number(tr.dataset.at));
  });
  $('#r-rc-list').addEventListener('keydown', (e) => {
    const tr = e.target.closest('tr[data-imei]');
    if (tr && e.key === 'Enter' && e.target === tr) openVehicle(tr.dataset.imei, Number(tr.dataset.at));
  });
  $('.report-tbl thead').addEventListener('click', (e) => {
    const b = e.target.closest('[data-sort]');
    if (!b) return;
    const k = b.dataset.sort;
    if (S.report.sort === k) S.report.dir = -S.report.dir;
    else { S.report.sort = k; S.report.dir = k === 'name' || k === 'group' ? 1 : -1; }
    renderReport();
  });

  // Settings: rules
  $('#s-rules').addEventListener('input', (e) => {
    const k = e.target.name;
    const out = k && $(`output[data-eq="${k}"]`);
    if (out) out.textContent = ruleEq(k, e.target.value);
    $('#s-rules-state').textContent = 'Хадгалаагүй өөрчлөлт';
    $('#s-rules-state').className = 'save-state warn';
  });
  $('#s-rules').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const state = $('#s-rules-state');
    const th = {};
    for (const r of RULES.flatMap((g) => g.items)) {
      const el = form.elements[r.k];
      if (!el) continue;
      if (r.type === 'bool') th[r.k] = el.checked;
      else if (r.type === 'time') {
        if (el.value && !/^\d{2}:\d{2}$/.test(el.value)) { state.textContent = `“${r.label}”-г шалгана уу.`; state.className = 'save-state err'; el.focus(); return; }
        th[r.k] = el.value || (S.settings?.thresholds?.[r.k] ?? '');
      } else {
        if (!isNum(el.value) || Number(el.value) < (r.min ?? 0) || Number(el.value) > (r.max ?? Infinity)) {
          state.textContent = `“${r.label}” ${fmtNum(r.min)}–${fmtNum(r.max)} хооронд байх ёстой.`;
          state.className = 'save-state err';
          el.focus();
          return;
        }
        th[r.k] = Number(el.value);
      }
    }
    state.textContent = 'Хадгалж байна…';
    state.className = 'save-state';
    try {
      const res = await api('/api/settings', { method: 'PUT', body: { thresholds: th } });
      if (res && res.thresholds) S.settings.thresholds = res.thresholds;
      else S.settings.thresholds = { ...S.settings.thresholds, ...th };
      state.textContent = `Хадгалсан ${fmtTime(Date.now())}`;
      state.className = 'save-state ok';
      if (S.view === 'fleet') renderFleet();
    } catch (err) {
      state.textContent = `Хадгалагдаагүй: ${err.message}`;
      state.className = 'save-state err';
    }
  });
  $('#s-rules-reset').addEventListener('click', () => { if (S.settings) renderRulesForm(); });

  // Settings: server notifications
  $('#s-notify').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const state = $('#s-notify-state');
    const severities = $$('input[name="sev"]', form).filter((c) => c.checked).map((c) => c.value);
    const notify = { windowsToast: form.elements.windowsToast.checked, severities };
    state.textContent = 'Хадгалж байна…';
    state.className = 'save-state';
    try {
      const res = await api('/api/settings', { method: 'PUT', body: { notify } });
      if (res && res.notify) S.settings.notify = res.notify;
      else S.settings.notify = { ...(S.settings.notify || {}), windowsToast: notify.windowsToast, severities };
      renderNotifyForm();
      renderBrowserCard();
      renderBanners();
      state.textContent = `Хадгалсан ${fmtTime(Date.now())}`;
      state.className = 'save-state ok';
    } catch (err) {
      state.textContent = `Хадгалагдаагүй: ${err.message}`;
      state.className = 'save-state err';
    }
  });
  $('#s-test').addEventListener('click', testNotification);

  // Settings: this browser
  $('#s-perm-btn').addEventListener('click', requestNotif);
  $('#s-sound').addEventListener('change', (e) => { S.prefs.sound = e.target.checked; savePref('sound', S.prefs.sound); renderNotifBtn(); });
  $('#s-sound-test').addEventListener('click', () => beep('critical'));
  $('#s-browser').addEventListener('change', (e) => {
    if (e.target.name !== 'bsev') return;
    S.prefs.bsev = $$('input[name="bsev"]').filter((c) => c.checked).map((c) => c.value);
    savePref('bsev', S.prefs.bsev);
  });
  $('#s-theme').addEventListener('change', (e) => { S.prefs.theme = e.target.value; savePref('theme', S.prefs.theme); applyTheme(); });

  // Settings: vehicle calibration table
  $('#sv-q').addEventListener('input', debounce(() => renderCalTableForce(), 150));
  $('#sv-all').addEventListener('change', () => renderCalTableForce());
  $('#sv-body').addEventListener('input', (e) => { const tr = e.target.closest('tr[data-imei]'); if (tr) calRowDirty(tr); });
  $('#sv-body').addEventListener('change', (e) => { const tr = e.target.closest('tr[data-imei]'); if (tr) calRowDirty(tr); });
  $('#sv-body').addEventListener('click', async (e) => {
    const openB = e.target.closest('.js-open');
    if (openB) { openVehicle(openB.dataset.imei); return; }
    const save = e.target.closest('.js-save');
    if (!save) return;
    const tr = save.closest('tr[data-imei]');
    const imei = tr.dataset.imei;
    const v = S.byImei.get(imei);
    const get = (k) => tr.querySelector(`[name="${k}"]`).value;
    const body = { muted: tr.querySelector('[name="muted"]').checked };
    if (v?.hasFuel) {
      const { cal, error } = readCal(get);
      if (error) { toast({ sev: 'warning', title: `${v.shortName}: хадгалагдаагүй`, body: error }); return; }
      body.cal = cal;
    }
    save.disabled = true;
    try {
      await saveVehicleSettings(imei, body);
      tr.classList.remove('dirty');
      tr.classList.add('saved');
      setTimeout(() => tr.classList.remove('saved'), 1500);
    } catch (err) {
      save.disabled = false;
      toast({ sev: 'warning', title: 'Хадгалагдаагүй', body: err.message });
    }
  });

  // Drawer
  $('#d-range').addEventListener('click', (e) => {
    const b = e.target.closest('[data-h]');
    if (!b || !S.detail) return;
    S.detail.hours = Number(b.dataset.h);
    S.detail.at = null;
    S.detail.trackFitted = false;
    setRangeButtons();
    loadDetail();
  });
  $('#d-zoomreset').addEventListener('click', () => S.detail?.chart?.resetZoom());
  $('#d-form').addEventListener('submit', saveDetailForm);
  $('#d-form').addEventListener('input', (e) => {
    const k = e.target.name?.startsWith('th_') ? e.target.name.slice(3) : null;
    const out = k && $(`output[data-veq="${k}"]`, $('#d-form'));
    if (!out || !S.detail) return;
    const val = e.target.value !== '' ? e.target.value : e.target.placeholder;
    out.textContent = ruleEq(k, val, calFor(S.detail.imei));
  });
  $('#d-all-alerts').addEventListener('click', (e) => {
    e.preventDefault();
    if (!S.detail) return;
    const imei = S.detail.imei;
    showTempAlerts({ imei, sev: [...SEVS], type: '', unacked: false, range: Math.max(S.alerts.f.range, 168) }, `${vName(imei)} машины бүх анхааруулга`);
  });
  // Opening the Alerts tab from the navigation brings back its own filters.
  $('.tabs a[data-view="alerts"]').addEventListener('click', () => { if (S.alerts.temp) restoreAlertFilters(S.view === 'alerts'); });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { tickRelative(); if (S.conn !== 'live') resync(); }
  });
  const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
  mq?.addEventListener?.('change', () => { if (S.detail) updateDetailMap(); });
}
function renderCalTableForce() {
  const dirty = $$('#sv-body tr.dirty');
  if (dirty.length && !window.confirm('Хадгалаагүй тохируулгын өөрчлөлтийг цуцлах уу?')) return;
  dirty.forEach((tr) => tr.classList.remove('dirty'));
  renderCalTable();
}
async function resetCalibration(imei) {
  if (!window.confirm(`${vName(imei)} машиныг анхны тохируулга руу буцаах уу?\n\nGPS сервер дээр савны хүснэгт байвал түүнийг, үгүй бол 0–10 000 мВ-ийг ашиглана.`)) return;
  try {
    await saveVehicleSettings(imei, { cal: null });
    if (S.detail?.imei === imei) renderDetailForm();
    renderCalTableForce();
    toast({ sev: 'good', title: 'Тохируулгыг буцаалаа', body: vName(imei) });
  } catch (e) { toast({ sev: 'warning', title: 'Тохируулгыг буцааж чадсангүй', body: e.message }); }
}
async function ackVehicle(imei) {
  if (!window.confirm(`${vName(imei)} машины бүх нээлттэй анхааруулгатай танилцсан гэж тэмдэглэх үү?`)) return;
  try {
    await api('/api/alerts/ack-all', { method: 'POST', body: { imei } });
    toast({ sev: 'good', title: 'Анхааруулгатай танилцлаа', body: vName(imei) });
  } catch (e) { toast({ sev: 'warning', title: 'Танилцсан гэж тэмдэглэж чадсангүй', body: e.message }); return; }
  loadVehicles();
  if (S.detail?.imei === imei) loadDetail(true);
  if (S.alerts.loaded) loadAlerts();
}
function alertFilterChanged() {
  saveAlertFilters();
  syncAlertControls();
  loadAlerts();
}
function saveFleet() {
  const { group, status, equip, problems, sort, dir } = S.fleet;
  saveView('fleet', { group, status, equip, problems, sort, dir });
}
function syncFleetControls() {
  $('#f-q').value = S.fleet.q;
  $('#f-group').value = S.fleet.group;
  $('#f-status').value = S.fleet.status;
  $('#f-equip').value = EQUIP_FILTER[S.fleet.equip] ? S.fleet.equip : '';
  $('#f-problems').checked = S.fleet.problems;
}
function applyTheme() {
  const t = S.prefs.theme;
  if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
  else document.documentElement.removeAttribute('data-theme');
  if (S.detail) updateDetailMap();
}
function tickRelative() {
  const t = now();
  for (const el of document.querySelectorAll('[data-rel]')) {
    const ms = toMs(el.dataset.rel);
    if (ms !== null) el.textContent = fmtRel(ms, t);
  }
  renderConn();
}

// ---------------------------------------------------------------- boot
async function init() {
  await signInFromAdminWeb();
  bindStatic();
  applyTheme();
  syncFleetControls();
  renderNotifBtn();
  renderCounts();
  route();
  onLoginRequired(showLogin);
  $('#login-form').addEventListener('submit', submitLogin);
  $('#btn-logout').addEventListener('click', logout);
  await loadMeta();
  if (S.needLogin) return; // the sign-in screen reloads the page once signed in
  document.body.classList.toggle('mode-cloud', S.mode === 'cloud');
  document.body.classList.toggle('has-login', !!S.auth);
  await Promise.all([loadSettings(), loadStatus()]);
  await loadVehicles();
  loadPlaces();
  setInterval(loadPlaces, 10 * 60e3);
  populateSelects();
  syncFleetControls();
  await loadRecentAlertIds();
  if (S.features.sse) connectSSE();
  else startPolling();
  renderBanners();
  setInterval(tickRelative, 15000);
  if (S.features.sse) {
    setInterval(() => { if (S.conn !== 'live' || S.serverDown) { loadStatus(); loadVehicles(); } }, 30000);
    setInterval(() => { loadVehicles(); if (S.conn === 'live') loadStatus(); }, 5 * 60e3);
  }
  setInterval(renderBanners, 60e3);
}
init();
