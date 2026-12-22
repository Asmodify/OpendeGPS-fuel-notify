// Core state: one record per vehicle (last known position/status + its VehicleDetector),
// alert creation/de-duplication, settings (config.json base + dashboard overrides in the DB),
// and the JSON views served by the HTTP API.
import { DEFAULT_THRESHOLDS, DEFAULT_CALIBRATION, CHECK_MIN_MINUTES, CHECK_MAX_MINUTES, clampCheckMinutes } from './config.js';
import { LEDGER_TYPES } from './db.js';
import { ledgerEntry, litersAt, fuelPct, amountLitres, fuelEventLitres, isPendingDrain, parseExtra } from './ledger.js';
import { gpsFault, fuelSensorState, fuelFaultInfo, buildFleetStatusSheets } from './fleetstatus.js';
import { validPos } from './refuelplaces.js';
import { meterCheck, CONFIRMS, probeFault } from './meter.js';
import { gapCases, burnAllowL, silentIdleHours, silenceKm, roomCases, sensorDay, sensorCase, dayBalance, balanceCase, transferCases, afterfillCases, fitNorm, nightSilence, nightlyCase, NORM_MIN_DAYS, NORM_KEEP_DAYS } from './autocheck.js';
import { mnTitle, mnDetail, mnAlertTypes } from './mn.js';
import { secondOpinion, opinionText, withoutOpinion, meterLine, officerOn, OFFICER_MONTHLY_MAX, OFFICER_VERDICT_MIN } from './officer.js';
import { odoStepOk, motionStatsOf, sliceByTime } from './motion.js';
import { routeOf } from './tracks.js';
import { RouteGroups } from './routegroups.js';
import {
  RECEIPTS_KEY, RECEIPTS_KEEP_DAYS, receiptKept, pruneReceipts, MISSING_MIN_L, MISSING_MIN_PCT, parseReceiptText, receiptId, refuelsFromRows, matchReceipts, receiptTotals, localMs, receiptDuplicates,
} from './receipts.js';
import {
  log, errText, num, int01, clamp, round, fromApiDate, shortName, haversineM, fmtDuration, fmtLocal,
  tzOffsetMinutes, parseHHMM, isPlainObject, deepMerge,
} from './util.js';

const SEVERITIES = ['critical', 'warning', 'info'];
const HOUR = 3600e3;
const SUMMARY_LONG_TTL = 10 * 60e3; // see alertsChangedForSummary
const MIN = 60e3;
const DAY = 24 * HOUR;
const DRAIN_CONFIRM_MS = 5 * HOUR; // a fuel drop is watched this long for the level coming back (sensor misreading)
const FALSE_ALARM_TITLE = 'False alarm — fuel sensor misreading (level came back)';
const FALSE_ALARM_MAX_RISE_MV = 300; // ending this much above the pre-drop level = refuel on top, not a misreading
const HOLD_MIN_MS = 20 * MIN; // after a gap in the data, wait at least this long for the backlog
const HOLD_MAX_MS = 2 * HOUR; // ...and at most this long
const OFFLINE_ALERT_MS = 6 * HOUR; // a silent tracker is alerted after this long (sooner only if the fuel changed)
const OFFLINE_MOVING_ALERT_MS = 30 * MIN; // ...or after this long when it went quiet while driving (user, 2026-11-30: 30 min; was 2 h)
// Every truck is shut down at night so the driver can sleep (user, 2026-12-08): a tracker that
// went quiet while the truck stood with the engine off is a normal night stop, not news. It is
// alerted only if the silence lasts this long, or if the truck turns up somewhere else afterwards.
const OFFLINE_PARKED_OFF_ALERT_MS = 24 * HOUR;
const QUIET_MOVE_CHECK_MS = 60 * MIN; // after a quiet stop ends, wait this long for the backlog before the moved-unseen check
const QUIET_MOVE_KM = 3; // first report after the silence this far from where it went quiet = it moved unseen
const OUTAGE_LEVEL_MS = 3 * HOUR; // a trusted level this old at most stands for the level when it went quiet

/** Alert types the backend itself can produce, plus fallbacks for the detector's types. */
export const BACKEND_ALERT_TYPES = {
  fuel_drain: { severity: 'critical', label: 'Fuel drain' },
  power_cut: { severity: 'critical', label: 'Tracker power cut' },
  sensor_lost: { severity: 'critical', label: 'Fuel sensor lost' },
  low_fuel: { severity: 'warning', label: 'Low fuel' },
  long_idle: { severity: 'warning', label: 'Long idle' },
  overspeed: { severity: 'warning', label: 'Overspeed' },
  offline: { severity: 'critical', label: 'Offline' },
  server_event: { severity: 'warning', label: 'GPS server event' },
  after_hours: { severity: 'warning', label: 'After-hours movement' },
  refuel: { severity: 'info', label: 'Refuel' },
  sensor_restored: { severity: 'info', label: 'Fuel sensor restored' },
  power_restored: { severity: 'info', label: 'Power restored' },
  auto_check: { severity: 'critical', label: 'Automatic check' },
  back_online: { severity: 'info', label: 'Back online' },
  receipt_mismatch: { severity: 'critical', label: 'Receipt mismatch' },
  drive_rest_soon: { severity: 'warning', label: 'Rest needed soon' },
  drive_no_rest: { severity: 'critical', label: 'Driving without rest' },
};

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (msg) => new HttpError(400, msg);
const AUTOCHECK_KEY = 'autocheck';
const RECEIPT_OPINION_DAYS = 50; // receipt shortfalls the officer looks at (a station's list may come a month late)
const AUTOCHECK_CATCHUP_DAYS = 7;
const AUTOCHECK_FIRST_H = 1; // first look at day D: D+1 01:00 local
const AUTOCHECK_FINAL_H = 9; // final judgement of day D: D+1 09:00 local (readings reach D+1 07:00)

/**
 * Which days the Автомат шалгалт should (re)judge now: [{ day, final }], oldest first. lastRun
 * is the newest day judged at all, lastFinal the newest judged with the next morning's readings
 * (both YYYY-MM-DD local, or null). Final runs cover the days after lastFinal up to the newest
 * ready day (at most AUTOCHECK_CATCHUP_DAYS; before the first final run ever, from lastRun, which
 * may only have had its first look). Then the first look at the day before, when it is not ready
 * for the final run yet.
 */
export function autoCheckDays({ now, tzOffsetMin, lastRun = null, lastFinal = null }) {
  const local = now + tzOffsetMin * MIN;
  const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
  const shift = (day, k) => dayOf(Date.parse(`${day}T00:00:00Z`) + k * DAY);
  const finalDay = dayOf(local - DAY - AUTOCHECK_FINAL_H * HOUR);
  const firstDay = dayOf(local - DAY - AUTOCHECK_FIRST_H * HOUR);
  const out = [];
  let from = lastFinal ? shift(lastFinal, 1) : lastRun || shift(finalDay, 1 - AUTOCHECK_CATCHUP_DAYS);
  const oldest = shift(finalDay, 1 - AUTOCHECK_CATCHUP_DAYS);
  if (from < oldest) from = oldest;
  for (let d = from; d <= finalDay; d = shift(d, 1)) out.push({ day: d, final: true });
  if (firstDay > finalDay && !(lastRun >= firstDay)) out.push({ day: firstDay, final: false });
  return out;
}

/** The sensor reading (mV) at which the tank holds `litres` (litersAt inverted by bisection between
 *  0 and hi, the table being rising). */
function mvForLitres(litres, cal, hi) {
  let lo = 0;
  let top = Math.max(hi, 1);
  for (let k = 0; k < 40; k++) {
    const mid = (lo + top) / 2;
    if (litersAt(mid, cal) < litres) lo = mid;
    else top = mid;
  }
  return (lo + top) / 2;
}

function hashStr(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

const KNOWN_ALERT_FIELDS = new Set(['key', 'imei', 'name', 'type', 'severity', 't', 'fromT', 'lat', 'lng', 'title', 'detail', 'amountMv', 'ongoing']);
// alert fields a detector update may change directly; other keys (e.g. toMv) go into `extra`
const PATCH_COLUMNS = new Set(['title', 'detail', 'amountMv', 'ongoing', 'severity', 'lat', 'lng']);

/** Owner's verdict on an alert (stored as null / 'confirmed' / 'false_alarm' / 'moved').
 *  'moved' (Шилжүүлсэн): the fuel left the tank on purpose (to another truck, a heater's tank, a
 *  can): not theft, but its litres stay in every total and the Excel until someone accounts for
 *  them. A false alarm needs a reason (FA_REASONS), and on a drop of SECOND_PERSON_L or more a
 *  second person: until then the alert stays open and counted. (2026-12-03: 25 of 33 drops in 45
 *  days had been marked false alarms, some with notes saying the fuel went to another truck.) */
export const VERDICTS = ['unchecked', 'confirmed', 'false_alarm', 'moved'];
export const FA_REASONS = { sensor: 'Мэдрэгчийн алдаа', recovered: 'Түвшин эргэж ирсэн', normal_burn: 'Хэвийн зарцуулалт' };
export const SECOND_PERSON_L = 30;
// a note that says the fuel was given / moved / poured off (Cyrillic or Latin typing)
export const MOVED_NOTE = /(өгс|өгч|өгөв|ogs|ogj|ogch|шилжүүл|shiljuul|халаагуур|halaag|канист|kanist|бочк|bochk|савла|savla|авсан|avsa)/i;
const FA_AUDIT_KEY = 'autocheck:fa-audit-2026-12-03';
// what the meter itself says when there was no loss: only then may the officer call a false alarm
const METER_NO_LOSS = new Set(['refuel', 'recovered', 'no_drop', 'sensor']);
export const NOTE_MAX = 500;

export class Engine {
  constructor({ cfg, db, hub }) {
    this.cfg = cfg;
    this.db = db;
    this.hub = hub;
    this.notifier = null; // set by server.js
    this.ledger = null; // Excel fuel ledger (set by main.js): told about refuel / fuel_drain changes
    this.recs = new Map(); // imei -> vehicle record
    // the staff's route groups (<DATA_DIR>/route-groups.json), shown in place of the GPS provider's
    this.routeGroups = new RouteGroups(cfg.dataDir, (g) => {
      if (g.error) log('warn', `Route groups: ${g.error} (showing the GPS server's groups)`);
      else if (g.trucks) log('info', `Route groups: ${g.trucks} trucks in ${g.groups} groups from ${g.file}`);
      else log('info', "Route groups: no list (showing the GPS server's groups)");
    });
    this.DetectorClass = null;
    this.detectorError = null;
    this.alertTypes = mnAlertTypes(BACKEND_ALERT_TYPES);
    this.detectorCallsOnLevel = false;
    this.backendAfterHours = true;
    this.fakeId = 0; // negative ids handed to detectors for alerts suppressed during replay
    this.settingsCache = new Map();
    this.summaryCache = new Map();
    this.tzOffsetMin = tzOffsetMinutes(cfg.timezone);
    this.stats = { alertsCreated: 0, samplesIngested: 0, lateRows: 0, heldVehicles: 0, replaySamples: 0, replayMs: 0, detectorErrors: 0 };
    this.startedAt = Date.now();
    this.historyReady = false; // set by the poller once the start-up backfill is done
    this.backfilling = false; // true while the poller loads history (the Excel ledger waits for the end)
    this.lastObjCount = 0; // vehicles in the last USER_GET_OBJECTS answer
    this.lastObjectsAt = null; // when the fleet's newest points were last fetched (statuses are judged as of then)
    this.eventFirstSeen = new Map(); // server events without a time: key -> first seen
    this.learned = this.db.settingsWithPrefix('learned:'); // detector state kept across restarts
    this.loadSettings();
  }

  // =============================================================================
  // startup
  // =============================================================================
  async loadDetector() {
    try {
      const mod = await import('./detector.js');
      this.DetectorClass = typeof mod.VehicleDetector === 'function' ? mod.VehicleDetector : null;
      if (!this.DetectorClass) throw new Error('detector.js does not export VehicleDetector');
      if (isPlainObject(mod.ALERT_TYPES)) {
        for (const [type, meta] of Object.entries(mod.ALERT_TYPES)) {
          if (!isPlainObject(meta)) continue;
          this.alertTypes[type] = { ...(this.alertTypes[type] || {}), ...meta };
          if (!SEVERITIES.includes(this.alertTypes[type].severity)) this.alertTypes[type].severity = 'warning';
          if (!this.alertTypes[type].label) this.alertTypes[type].label = type;
        }
      }
      this.alertTypes = mnAlertTypes(this.alertTypes); // labels shown in Mongolian
      const src = Function.prototype.toString.call(this.DetectorClass);
      // Final detector reports trusted levels through onLevel; the early draft did not, in
      // which case we sample its state after every push instead.
      this.detectorCallsOnLevel = /onLevel/.test(src);
      // Movement after hours is done here unless the detector implements it itself.
      this.backendAfterHours = !/after_hours/.test(src);
    } catch (e) {
      this.detectorError = errText(e);
      log('error', 'Could not load src/detector.js - running without fuel/anomaly detection:', e);
    }
  }

  /** Build records for vehicles known from the database (before the API has answered). */
  loadVehiclesFromDb() {
    for (const row of this.db.loadVehicles()) {
      const rec = this.addRec(row.imei, {
        name: row.name ?? row.imei,
        group: this.routeGroups.groupOf(row.name ?? row.imei, row.group_name ?? null), // the staff's list when there is one
        device: row.device ?? null,
        plate: row.plate ?? null,
        sim: row.sim ?? null,
        lastSeen: row.last_seen ?? null,
        serverSeen: row.server_seen ?? null,
        lat: row.lat, lng: row.lng, speed: row.speed ?? 0, angle: row.angle,
        ign: row.ign, pwr: row.pwr, fuelRaw: row.fuel_raw, odometerKm: row.odometer_km,
        status: row.status ?? null,
      }, !!row.has_fuel);
      rec.dbStatus = row.status ?? null;
    }
  }

  addRec(imei, info, hasFuel) {
    const rec = {
      imei,
      v: { imei, name: info.name ?? imei, hasFuel: !!hasFuel }, // object handed to the detector
      info: { ...info },
      det: null,
      mode: 'live', // 'replay' | 'backfill' | 'live' while samples are being pushed
      detT: -Infinity, // last sample time pushed to the detector
      lastT: this.db.lastSampleT(imei), // last stored sample time
      fetchedSeen: null, // dt_tracker at the last successful fetch
      historicalNext: true, // next fetch is a (historical) backfill
      fetchFloor: null,
      fetching: false,
      lastLevel: this.db.lastLevel(imei), // last stored trusted level {t, mv}
      polledLevelT: null,
      offline: undefined, // unknown until the first objects poll
      offlineFrom: null,
      outage: null, // { from, mv, lat, lng, alerted }: the current silence, until it is alerted or ends
      dbStatus: null,
      afterHoursNight: null,
      detErrors: 0,
      lastPushed: null, // last sample handed to the detector
      hold: null, // { from, since }: data gap after activity - waiting for the tracker's backlog
      gps: null, // { valid, sats }: GPS fix of the newest point (objects poll)
      staleOfflineChecked: false,
      learnedJson: JSON.stringify(this.learned[imei] ?? null),
      futureLogged: false,
    };
    rec.det = this.makeDetector(rec);
    this.recs.set(imei, rec);
    return rec;
  }

  makeDetector(rec) {
    if (!this.DetectorClass) return null;
    try {
      return new this.DetectorClass(
        rec.v,
        () => this.settingsFor(rec.imei),
        (alert) => this.onDetectorEmit(rec, alert),
        (id, patch) => this.onDetectorUpdate(rec, id, patch),
        (t, mv) => this.onLevel(rec, t, mv, false),
      );
    } catch (e) {
      log('error', `Detector for ${rec.imei} could not be created:`, e);
      return null;
    }
  }

  /** Re-feed recently stored samples so detectors resume where they were before a restart.
   *  Only samples the detector had already been given (up to the time saved per truck,
   *  `pushed:<imei>`) are replayed: alerts found again are matched to stored ones by key and
   *  nothing new is created. Samples stored but never judged (held after a GPS gap while the
   *  backlog arrived, when the program stopped) are held again, or - when the newest of them is
   *  older than HOLD_MAX_MS - judged now in backfill mode, so a drain in them is stored. */
  replay(now = Date.now()) {
    const t0 = Date.now();
    const cut = now - this.cfg.replayHours * HOUR;
    let n = 0;
    let after = 0;
    for (const rec of this.recs.values()) {
      if (!rec.det || rec.lastT == null) continue;
      const start = this.db.replayStart(rec.imei, cut);
      if (start == null) continue;
      const rows = this.db.samplesFrom(rec.imei, start);
      const pushed = Number(this.db.getSetting(`pushed:${rec.imei}`, null));
      // unknown (saved before this was kept): everything is replayed, as before
      const k = Number.isFinite(pushed) && pushed > 0 ? rows.findIndex((r) => r.t > pushed) : -1;
      this.pushSamples(rec, k < 0 ? rows : rows.slice(0, k), 'replay');
      n += k < 0 ? rows.length : k;
      if (k < 0) continue;
      const rest = rows.slice(k);
      after += rest.length;
      if (now - rest[rest.length - 1].t < HOLD_MAX_MS && rec.lastPushed) {
        rec.hold = { from: rec.lastPushed.t, since: now };
        log('info', `${rec.v.name} (${rec.imei}): ${rest.length} sample(s) after ${fmtLocal(rec.lastPushed.t, this.cfg.timezone)} not judged before the restart - waiting for the tracker's backlog again`);
      } else {
        this.pushSamples(rec, rest, 'backfill');
      }
    }
    this.stats.replaySamples = n;
    this.stats.replayMs = Date.now() - t0;
    log('info', `Replayed ${n} stored samples for ${this.recs.size} vehicles in ${this.stats.replayMs} ms${after ? `; ${after} not judged before the restart` : ''}`);
  }

  allRecs() {
    return [...this.recs.values()];
  }

  // =============================================================================
  // settings
  // =============================================================================
  loadSettings() {
    const g = this.db.getSetting('global', {});
    this.globalOverrides = {
      thresholds: isPlainObject(g?.thresholds) ? g.thresholds : {},
      notify: isPlainObject(g?.notify) ? g.notify : {},
      poll: isPlainObject(g?.poll) ? g.poll : {},
    };
    delete this.globalOverrides.notify.telegram; // (removed feature; may still be stored)
    this.vehicleSettings = this.db.settingsWithPrefix('vehicle:');
    this.settingsCache.clear();
  }

  thresholds() {
    return { ...this.cfg.thresholds, ...this.globalOverrides.thresholds };
  }

  notifySettings() {
    return deepMerge(this.cfg.notify, this.globalOverrides.notify);
  }

  /** "Check every": minutes between GPS-server checks (dashboard setting > config.json). */
  checkEveryMinutes() {
    return clampCheckMinutes(this.globalOverrides.poll.checkMinutes, this.cfg.checkEveryMinutes);
  }

  checkEveryMs() {
    return this.checkEveryMinutes() * MIN;
  }

  /** Effective calibration: user setting > table from calibrations.json > config default.
   *  `source` tells which; `table` ([[mV, litres], ...]) only when the GPS-server table applies. */
  vehicleCal(imei) {
    const base = { ...DEFAULT_CALIBRATION, ...this.cfg.defaultCalibration };
    const file = this.cfg.calibrations?.[imei];
    const over = this.vehicleSettings[imei]?.cal;
    const linear = file ? { emptyMv: file.emptyMv, fullMv: file.fullMv, tankLiters: file.tankLiters } : {};
    // the real tank size (calibrations.json capacityLiters), for "does the receipt fit"
    const cap = file?.capacityLiters ? { capacityLiters: file.capacityLiters } : {};
    if (isPlainObject(over) && Object.keys(over).length) return { ...base, ...linear, ...cap, ...over, source: 'user' };
    if (file) return { ...base, ...linear, ...cap, table: file.table, source: 'gps-server' };
    return { ...base, source: 'default' };
  }

  /** Litres in the tank for a sensor reading (table interpolation when available). */
  litersAt(mv, cal) {
    return litersAt(mv, cal);
  }

  /** getSettings() for detectors: { th, cal }. Cached; called for every sample. */
  settingsFor(imei) {
    let s = this.settingsCache.get(imei);
    if (!s) {
      const vth = this.vehicleSettings[imei]?.th;
      // tzOffsetMinutes: local-time offset for the detector's after-hours window
      const th = { tzOffsetMinutes: this.tzOffsetMin, ...this.thresholds(), ...(isPlainObject(vth) ? vth : {}) };
      // consumption the detector learned before the last restart (seeds it once)
      const lr = this.learned[imei]?.rates;
      if (Array.isArray(lr)) th.learnedRates = lr;
      s = { th, cal: this.vehicleCal(imei) };
      this.settingsCache.set(imei, s);
    }
    return s;
  }

  isMuted(imei) {
    return !!this.vehicleSettings[imei]?.muted;
  }

  settingsView() {
    const n = this.notifySettings();
    const vehicles = {};
    for (const rec of this.recs.values()) {
      const vs = this.vehicleSettings[rec.imei] || {};
      vehicles[rec.imei] = { cal: this.vehicleCal(rec.imei), th: isPlainObject(vs.th) ? vs.th : {}, muted: !!vs.muted };
    }
    return {
      thresholds: this.thresholds(),
      baseThresholds: { ...this.cfg.thresholds },
      defaultCalibration: { ...DEFAULT_CALIBRATION, ...this.cfg.defaultCalibration },
      notify: {
        windowsToast: !!n.windowsToast,
        severities: Array.isArray(n.severities) ? n.severities : ['critical', 'warning'],
        throttleMinutes: Number(n.throttleMinutes ?? 10),
      },
      poll: { checkMinutes: this.checkEveryMinutes(), baseCheckMinutes: this.cfg.checkEveryMinutes, minMinutes: CHECK_MIN_MINUTES, maxMinutes: CHECK_MAX_MINUTES },
      vehicles,
    };
  }

  static cleanThresholds(obj, what = 'thresholds') {
    if (!isPlainObject(obj)) throw bad(`${what} must be an object`);
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (!/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(k)) throw bad(`invalid threshold name "${k}"`);
      if (v === null) {
        out[k] = null; // remove override
        continue;
      }
      const def = DEFAULT_THRESHOLDS[k];
      if (k === 'afterHoursStart' || k === 'afterHoursEnd') {
        const m = parseHHMM(v);
        if (m === null) throw bad(`${k} must be a time like "22:00"`);
        out[k] = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
      } else if (typeof def === 'boolean' || (def === undefined && typeof v === 'boolean')) {
        if (typeof v !== 'boolean') throw bad(`${k} must be true or false`);
        out[k] = v;
      } else {
        const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
        if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw bad(`${k} must be a number >= 0`);
        out[k] = n;
      }
    }
    return out;
  }

  static applyOverrides(current, changes) {
    const out = { ...(isPlainObject(current) ? current : {}) };
    for (const [k, v] of Object.entries(changes)) {
      if (v === null) delete out[k];
      else out[k] = v;
    }
    return out;
  }

  /** PUT /api/settings */
  putSettings(body) {
    if (!isPlainObject(body)) throw bad('body must be a JSON object');
    const next = { thresholds: { ...this.globalOverrides.thresholds }, notify: structuredClone(this.globalOverrides.notify), poll: { ...this.globalOverrides.poll } };
    if (body.thresholds !== undefined) {
      next.thresholds = Engine.applyOverrides(next.thresholds, Engine.cleanThresholds(body.thresholds));
    }
    if (body.notify !== undefined) {
      const n = body.notify;
      if (!isPlainObject(n)) throw bad('notify must be an object');
      if (n.windowsToast !== undefined) {
        if (typeof n.windowsToast !== 'boolean') throw bad('notify.windowsToast must be true or false');
        next.notify.windowsToast = n.windowsToast;
      }
      if (n.severities !== undefined) {
        if (!Array.isArray(n.severities) || n.severities.some((s) => !SEVERITIES.includes(s))) {
          throw bad('notify.severities must be a list of critical / warning / info');
        }
        next.notify.severities = [...new Set(n.severities)];
      }
      if (n.throttleMinutes !== undefined) {
        const t = Number(n.throttleMinutes);
        if (!Number.isFinite(t) || t < 0 || t > 1440) throw bad('notify.throttleMinutes must be 0..1440');
        next.notify.throttleMinutes = t;
      }
    }
    if (body.poll !== undefined) {
      if (!isPlainObject(body.poll)) throw bad('poll must be an object');
      if (body.poll.checkMinutes !== undefined) {
        if (body.poll.checkMinutes === null) delete next.poll.checkMinutes;
        else {
          const m = Number(body.poll.checkMinutes);
          if (!Number.isFinite(m) || m < CHECK_MIN_MINUTES || m > CHECK_MAX_MINUTES) throw bad(`poll.checkMinutes must be ${CHECK_MIN_MINUTES}..${CHECK_MAX_MINUTES} (minutes)`);
          next.poll.checkMinutes = Math.round(m);
        }
      }
    }
    this.db.setSetting('global', next);
    this.loadSettings();
    this.summaryCache.clear();
    return this.settingsView();
  }

  /** PUT /api/vehicles/:imei/settings */
  putVehicleSettings(imei, body) {
    const rec = this.recs.get(imei);
    if (!rec) throw new HttpError(404, 'Машин олдсонгүй');
    if (!isPlainObject(body)) throw bad('body must be a JSON object');
    const cur = this.vehicleSettings[imei] || {};
    const next = { ...cur };
    if (body.cal !== undefined) {
      if (body.cal === null) delete next.cal;
      else {
        if (!isPlainObject(body.cal)) throw bad('cal must be an object');
        const cal = { ...(isPlainObject(cur.cal) ? cur.cal : {}) };
        for (const k of ['emptyMv', 'fullMv']) {
          if (body.cal[k] === undefined) continue;
          if (body.cal[k] === null) {
            delete cal[k];
            continue;
          }
          const v = Number(body.cal[k]);
          if (!Number.isFinite(v) || v < -1000 || v > 100000) throw bad(`cal.${k} must be a number of millivolts`);
          cal[k] = v;
        }
        if (body.cal.tankLiters !== undefined) {
          const tl = body.cal.tankLiters;
          if (tl === null || tl === '' || tl === 0) cal.tankLiters = null;
          else {
            const v = Number(tl);
            if (!Number.isFinite(v) || v <= 0 || v > 100000) throw bad('cal.tankLiters must be a positive number of litres (or null)');
            cal.tankLiters = v;
          }
        }
        const eff = { ...DEFAULT_CALIBRATION, ...this.cfg.defaultCalibration, ...cal };
        if (eff.fullMv === eff.emptyMv) throw bad('Дүүрэн ба хоосон үеийн заалт ялгаатай байх ёстой');
        // The dashboard sends the calibration shown in its form with every save (e.g. when
        // only "mute" was changed). If it equals what the vehicle inherits anyway (the GPS
        // server's table or the config default), keep no override, so the exact piecewise
        // table stays in use instead of being replaced by its linear end points.
        const file = this.cfg.calibrations?.[imei];
        const inherited = file
          ? { emptyMv: file.emptyMv, fullMv: file.fullMv, tankLiters: file.tankLiters }
          : { ...DEFAULT_CALIBRATION, ...this.cfg.defaultCalibration };
        const same = (a, b) => (a ?? null) === (b ?? null) || (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 0.5);
        const isInherited = ['emptyMv', 'fullMv', 'tankLiters'].every((k) => same(k in cal ? cal[k] : inherited[k], inherited[k]));
        if (isInherited) delete next.cal;
        else next.cal = cal;
      }
    }
    if (body.th !== undefined) {
      if (body.th === null) delete next.th;
      else next.th = Engine.applyOverrides(cur.th, Engine.cleanThresholds(body.th, 'th'));
      if (next.th && !Object.keys(next.th).length) delete next.th;
    }
    if (body.muted !== undefined) {
      if (typeof body.muted !== 'boolean') throw bad('muted must be true or false');
      if (body.muted) next.muted = true;
      else delete next.muted;
    }
    this.db.setSetting(`vehicle:${imei}`, Object.keys(next).length ? next : null);
    this.loadSettings();
    this.summaryCache.clear();
    if (body.cal !== undefined) this.ledger?.touch('calibration'); // litres in the Excel ledger follow the tank size
    const vs = this.vehicleSettings[imei] || {};
    return {
      vehicle: this.vehicleView(rec, this.db.activeCounts().get(imei), Date.now()),
      settings: { cal: this.vehicleCal(imei), th: isPlainObject(vs.th) ? vs.th : {}, muted: !!vs.muted },
    };
  }

  // =============================================================================
  // objects poll -> vehicle state, status, offline / back online
  // =============================================================================
  applyObjects(objs, now = Date.now()) {
    const c = this.cfg;
    let added = 0;
    let seen = 0;
    this.lastObjectsAt = now;
    // a tracker clock in the future must not freeze the vehicle's status / data fetching
    const notFuture = (t) => (t === null ? null : Math.min(t, now));
    for (const o of objs) {
      if (!isPlainObject(o) || o.imei === undefined || o.imei === null || o.imei === '') continue;
      seen++;
      const imei = String(o.imei).trim();
      const p = isPlainObject(o.params) ? o.params : {};
      const info = {
        name: String(o.name ?? imei),
        // the staff's own route list (routegroups.js) when it is in place, else the provider's group
        group: this.routeGroups.groupOf(o.name ?? imei, o.group_name ?? null),
        device: o.device ?? null,
        plate: o.plate_number || null,
        sim: o.sim_number || null,
        lastSeen: notFuture(fromApiDate(o.dt_tracker)),
        serverSeen: notFuture(fromApiDate(o.dt_server)),
        lat: num(o.lat),
        lng: num(o.lng),
        speed: num(o.speed) ?? 0,
        angle: num(o.angle),
        ign: int01(p[c.ignitionParam]),
        pwr: num(p[c.powerParam]),
        fuelRaw: num(p[c.fuelParam]),
        odometerKm: num(o.odometer),
      };
      const hasFuel = p[c.fuelParam] !== undefined;
      let rec = this.recs.get(imei);
      if (!rec) {
        rec = this.addRec(imei, info, hasFuel);
        added++;
      } else {
        Object.assign(rec.info, info);
        rec.v.name = info.name;
        if (hasFuel) rec.v.hasFuel = true;
      }
      // the newest point as an OBJECT_GET_MESSAGES row, for objects-first polling (poller.js)
      rec.objRow = [o.dt_tracker, o.lat, o.lng, o.altitude, o.angle, o.speed, p];
      // GPS fix of the newest point: loc_valid 0 = no position fix; gpslev = satellites in view
      rec.gps = { valid: int01(o.loc_valid), sats: num(p.gpslev) };
    }
    // An answer missing most of the fleet is a server glitch, not the fleet going offline.
    const partial = this.lastObjCount >= 4 && seen < this.lastObjCount * 0.5;
    if (partial) log('warn', `GPS server listed only ${seen} of ${this.lastObjCount} vehicles - offline checks skipped this time`);
    else this.lastObjCount = seen;
    for (const rec of this.recs.values()) {
      const st = this.computeStatus(rec, now);
      rec.info.status = st;
      if (!partial) this.checkOffline(rec, st, now);
    }
    try {
      this.db.upsertVehicles([...this.recs.values()].map((r) => ({ ...r.info, imei: r.imei, hasFuel: r.v.hasFuel })), now);
    } catch (e) {
      log('error', 'Saving vehicles failed:', e);
    }
    return { total: this.recs.size, added };
  }

  computeStatus(rec, now = Date.now()) {
    const i = rec.info;
    if (!i.lastSeen) return 'offline';
    const th = this.settingsFor(rec.imei).th;
    // Judged as of the last objects poll: a vehicle is "offline" when the GPS server had heard
    // nothing from it for offlineMinutes *at that time*. The checks may be 30 min or more apart,
    // and a report the tracker sent since then is simply not known yet.
    const asOf = this.lastObjectsAt === null ? now : Math.min(now, this.lastObjectsAt);
    const age = asOf - i.lastSeen;
    const stationary = !((i.speed ?? 0) >= 3);
    // parked trackers report only about hourly, so they get extra time before "offline"
    const limit = (Number(th.offlineMinutes) || 60) * MIN + (stationary ? this.cfg.parkedReportMinutes * MIN : 0);
    if (age > limit) return 'offline';
    if (!stationary) return 'moving';
    // Idling = stopped with the engine running, and only while the tracker still reports
    // frequently (hourly "parked" reporting is not idling). Ignition alone is stuck at 1 on
    // many trackers, so the engine must also be charging (the detector's rule) or the
    // detector must be in an idle episode.
    if (i.ign === 0 || age > 15 * MIN) return 'parked';
    // (idle needs the frequent reports of a running engine: with sparse checks it falls back
    // to the detector's judgement of the last samples)
    const st = this.detState(rec);
    if (Number.isFinite(st?.idleSince)) return 'idle';
    if (i.ign === 1 && this.engineOnPower(i.pwr, st?.runV)) return 'idle';
    return 'parked';
  }

  /** Engine-running voltage rule shared with the detector and the report: 26.4 V on 24 V
   *  systems (13.3 V on 12 V), or 1 V under the vehicle's own driving voltage if lower. */
  engineOnPower(pwr, runV) {
    if (pwr === null || pwr === undefined) return true;
    const base = pwr > 18000 ? 26400 : 13300;
    return pwr >= (Number.isFinite(runV) ? Math.min(base, runV - 1000) : base);
  }

  /**
   * A tracker going quiet is not alerted at once (trucks often lose coverage for a while).
   * It is alerted when the silence reaches OFFLINE_ALERT_MS, or - for a shorter silence - when
   * the tracker reports again with a fuel level that changed while it was unreachable.
   */
  checkOffline(rec, st, now) {
    const i = rec.info;
    const tz = this.cfg.timezone;
    if (st === 'offline') {
      if (rec.offline !== true) {
        const firstLook = rec.offline === undefined;
        const wasOnline = rec.offline === false
          // first look after a restart: a known vehicle that went quiet recently (an alert
          // already raised for this silence has the same key, so it is not raised twice)
          || (firstLook && rec.dbStatus && i.lastSeen && now - i.lastSeen < 24 * HOUR);
        rec.offlineFrom = i.lastSeen ?? null;
        rec.outage = wasOnline && i.lastSeen ? this.outageStart(rec) : null;
      }
      const o = rec.outage;
      const due = o?.moving ? OFFLINE_MOVING_ALERT_MS : o?.engineOff ? OFFLINE_PARKED_OFF_ALERT_MS : OFFLINE_ALERT_MS;
      if (o && !o.alerted && now - o.from >= due) {
        o.alerted = true;
        const moving = (i.speed ?? 0) >= 3;
        // the alert became due while the program was not running: recorded, but not popped up as news
        const mode = o.from + due < this.startedAt ? 'backfill' : 'live';
        this.raiseAlert({
          imei: rec.imei, name: rec.v.name, type: 'offline', severity: 'critical', t: now, fromT: o.from,
          lat: i.lat, lng: i.lng, ongoing: true,
          title: 'Tracker stopped reporting',
          detail: `No data for ${fmtDuration(now - o.from)} (last report ${fmtLocal(o.from, tz)}, ` +
            `${moving ? `moving at ${Math.round(i.speed)} km/h` : o.engineOff ? 'parked with the engine off' : 'stopped'}). Possible causes: no mobile coverage, tracker unplugged or powered off.`,
        }, mode);
      }
      rec.offline = true;
    } else {
      if (rec.offline === true && rec.offlineFrom && i.lastSeen && i.lastSeen > rec.offlineFrom) {
        const from = rec.offlineFrom;
        // this outage's alert only; one outage never closes another
        const open = this.db.ongoingAlerts(rec.imei, 'offline').filter((row) => (row.from_t ?? from) === from);
        if (rec.outage?.alerted || open.length) {
          // the fuel level before it went quiet and now, in litres (staff want to see it on every return)
          const f = this.outageFuel(rec, rec.outage);
          this.raiseAlert({
            imei: rec.imei, name: rec.v.name, type: 'back_online', severity: 'info', t: i.lastSeen, fromT: from,
            lat: i.lat, lng: i.lng,
            title: 'Tracker back online',
            detail: `Reporting again after ${fmtDuration(i.lastSeen - from)} without data (silent since ${fmtLocal(from, tz)}).` +
              (f?.hasL ? ` ${f.sentence}` : ''),
          }, 'live');
          // more fuel gone than the silence explains: its own critical alert
          if (rec.outage) this.checkOutageFuel(rec, rec.outage, true);
          for (const row of open) {
            this.patchAlert(row.id, {
              ongoing: false,
              detail: `No data from ${fmtLocal(from, tz)} until ${fmtLocal(i.lastSeen, tz)} (${fmtDuration(i.lastSeen - from)}).`,
            }, true);
          }
        } else if (rec.outage) {
          // a silence that was never alerted (short, or a night stop with the engine off):
          // nothing is said unless the fuel changed across it
          this.checkOutageFuel(rec, rec.outage);
          // a quiet stop: once the backlog has had time to arrive, check it did not drive off unseen
          if (rec.outage.engineOff) rec.quietCheck = { ...rec.outage, back: i.lastSeen };
        }
      }
      if (rec.quietCheck && now - rec.quietCheck.back >= QUIET_MOVE_CHECK_MS) {
        const q = rec.quietCheck;
        rec.quietCheck = null;
        this.checkQuietMove(rec, q);
      }
      rec.offline = false;
      rec.offlineFrom = null;
      rec.outage = null;
      if (!rec.staleOfflineChecked && this.historyReady) this.closeStaleOffline(rec);
    }
    rec.dbStatus = null;
  }

  /** Offline alerts still "ongoing" from an outage that ended while the program was not
   *  running (or before a restart): end each at the first stored report after it. */
  closeStaleOffline(rec) {
    rec.staleOfflineChecked = true;
    const tz = this.cfg.timezone;
    const i = rec.info;
    for (const row of this.db.ongoingAlerts(rec.imei, 'offline')) {
      const from = row.from_t ?? row.t;
      const end = this.db.firstSampleAfter(rec.imei, from) ?? (i.lastSeen && i.lastSeen > from ? i.lastSeen : null);
      if (end === null) continue;
      this.patchAlert(row.id, {
        ongoing: false,
        detail: `No data from ${fmtLocal(from, tz)} until ${fmtLocal(end, tz)} (${fmtDuration(end - from)}).`,
      }, true);
      this.raiseAlert({
        imei: rec.imei, name: rec.v.name, type: 'back_online', severity: 'info', t: end, fromT: from,
        lat: i.lat, lng: i.lng,
        title: 'Tracker back online',
        detail: `Reporting again after ${fmtDuration(end - from)} without data (silent since ${fmtLocal(from, tz)}).`,
      }, 'backfill');
    }
  }

  /** A night stop (engine off) whose silence was not alerted: the first report stored after it
   *  should be where the truck went quiet. If it is somewhere else, the truck was driven while
   *  the tracker sent nothing (unplugged or switched off): that is alerted. */
  checkQuietMove(rec, q) {
    if (![q.lat, q.lng].every(Number.isFinite)) return;
    let first = null;
    try {
      first = this.db.samplesRange(rec.imei, q.from + 1, q.back).find((r) => Number.isFinite(r.lat) && Number.isFinite(r.lng) && !(r.lat === 0 && r.lng === 0));
    } catch (e) {
      log('warn', `${rec.v.name}: quiet stop check failed:`, e);
      return;
    }
    if (!first) return;
    const km = haversineM(q.lat, q.lng, first.lat, first.lng) / 1000;
    if (km < QUIET_MOVE_KM) return;
    const tz = this.cfg.timezone;
    this.raiseAlert({
      imei: rec.imei, name: rec.v.name, type: 'offline', severity: 'critical', t: first.t, fromT: q.from,
      lat: first.lat, lng: first.lng, key: `${rec.imei}:offline_moved:${q.from}`,
      title: 'Truck moved while tracker was off',
      detail: `Parked with the engine off at ${fmtLocal(q.from, tz)}, no data until ${fmtLocal(first.t, tz)} (${fmtDuration(first.t - q.from)}), ` +
        `then about ${Math.round(km)} km away. The truck was driven while the tracker sent nothing (unplugged or switched off).`,
    }, 'live');
  }

  /** The vehicle's state when it went quiet: last report, position and the fuel level then. */
  outageStart(rec) {
    const i = rec.info;
    let mv = null;
    if (rec.v.hasFuel) {
      const st = this.detState(rec);
      const minMv = this.settingsFor(rec.imei).th.sensorMinValidMv ?? 100;
      const recent = (t) => Number.isFinite(t) && i.lastSeen - t <= OUTAGE_LEVEL_MS;
      if (Number.isFinite(st?.level) && recent(st.levelT)) mv = st.level;
      else if (rec.lastLevel && Number.isFinite(rec.lastLevel.mv) && recent(rec.lastLevel.t)) mv = rec.lastLevel.mv;
      else if (Number.isFinite(i.fuelRaw) && i.fuelRaw >= minMv) mv = i.fuelRaw;
    }
    // driving when it went quiet: alerted sooner (a tracker on a moving truck reports every few seconds)
    const moving = (i.speed ?? 0) >= 3;
    // standing with the engine off (ignition 0, or the power below charging level - which also
    // covers the battery switch cut): the driver's night stop. Unknown ignition and power count
    // as engine on, so such a silence is alerted as before.
    const engineOff = !moving && (i.ign === 0 || (Number.isFinite(i.pwr) && !this.engineOnPower(i.pwr, this.detState(rec)?.runV)));
    return { from: i.lastSeen, mv, lat: i.lat ?? null, lng: i.lng ?? null, odoKm: i.odometerKm ?? null, moving, engineOff, alerted: false };
  }

  /** The fuel level across a silence that just ended: before / after, the change and how much
   *  of it normal driving or standing could explain. null when either level is unknown. */
  outageFuel(rec, o) {
    const i = rec.info;
    if (!rec.v.hasFuel || !o || !Number.isFinite(o.mv)) return null;
    const th = this.settingsFor(rec.imei).th;
    const mv = i.fuelRaw;
    if (!Number.isFinite(mv) || mv < (th.sensorMinValidMv ?? 100)) return null;
    const hours = (i.lastSeen - o.from) / HOUR;
    const known = [o.lat, o.lng, i.lat, i.lng].every(Number.isFinite);
    const km = known ? haversineM(o.lat, o.lng, i.lat, i.lng) / 1000 : null;
    const moved = !known || km > 0.5;
    // the reading now is a single raw sample: more slosh while driving
    const margin = (i.speed ?? 0) >= 3 ? 300 : 0;
    const cal = this.vehicleCal(rec.imei);
    const hasL = !!(cal.tankLiters || (Array.isArray(cal.table) && cal.table.length >= 2));
    // what the silence may have burnt: as the Автомат шалгалт gap rule (autocheck.js gapCases),
    // the km covered (odometer, else 1.3 x the straight line) at the truck's own norm plus at
    // most 3 idle hours. (Until 2026-12-16 every silent hour was allowed 1.5 x the hourly burn,
    // so most of a tank could go in a 10 h silence unremarked.)
    const p0 = { t: o.from, lat: o.lat, lng: o.lng, odo: Number.isFinite(o.odoKm) ? o.odoKm * 1000 : null };
    const p1 = { t: i.lastSeen, lat: i.lat, lng: i.lng, odo: Number.isFinite(i.odometerKm) ? i.odometerKm * 1000 : null };
    const silentKm = silenceKm(p0, p1);
    const idleH = silentIdleHours(hours, silentKm);
    let allowDrop;
    let allowDropL = null;
    if (!moved) allowDrop = th.drainParkedMv + margin;
    else if (hasL) {
      const norm = fitNorm(this.db.getSetting(`${AUTOCHECK_KEY}:norm:${rec.imei}`, null) || []);
      const beforeL = this.litersAt(o.mv, cal);
      allowDropL = burnAllowL({ km: silentKm, idleH, norm, beforeL, tankLiters: cal.tankLiters || null });
      // the same in mV at this level (the table is not linear), plus the slosh margin
      allowDrop = o.mv - mvForLitres(Math.max(0, beforeL - allowDropL), cal, o.mv) + margin;
    } else {
      allowDrop = th.drainTripMv + th.consumptionMvPerHour * (silentKm / 50 + idleH) * 1.25 + margin;
    }
    const allowRise = th.refuelMv + margin;
    const fmt = (x) => (hasL ? `${round(this.litersAt(x, cal), 0)} L` : `${Math.round(x)} mV`);
    const movedText = moved ? (km !== null ? ` (the vehicle moved about ${Math.round(km)} km meanwhile)` : ' (the vehicle moved meanwhile)') : '';
    return {
      before: o.mv, after: mv, diff: mv - o.mv, allowDrop, allowDropL, allowRise, hasL, fmt, moved, silentKm,
      sentence: `Fuel ${fmt(o.mv)} before, ${fmt(mv)} after${movedText}.`,
    };
  }

  /** A silence just ended: alert it if the fuel level changed across it by more than the usual
   *  thresholds (plus normal consumption if it drove unseen). A short silence is only alerted
   *  this way; after a long one (already alerted as offline) only a drop or rise in litres is
   *  raised, as its own alert, so the offline alert's key stays its own. */
  checkOutageFuel(rec, o, long = false) {
    const i = rec.info;
    const f = this.outageFuel(rec, o);
    if (!f || (long && !f.hasL)) return;
    if (f.diff > -f.allowDrop && f.diff < f.allowRise) return;
    const tz = this.cfg.timezone;
    const drop = f.diff < 0;
    this.raiseAlert({
      imei: rec.imei, name: rec.v.name, type: 'offline', severity: drop ? 'critical' : 'warning',
      t: i.lastSeen, fromT: o.from, lat: i.lat, lng: i.lng, amountMv: Math.round(Math.abs(f.diff)),
      ...(long ? { key: `${rec.imei}:offline_fuel:${o.from}` } : {}),
      title: drop ? 'Fuel dropped while tracker was offline' : 'Fuel rose while tracker was offline',
      detail: `No data from ${fmtLocal(o.from, tz)} until ${fmtLocal(i.lastSeen, tz)} (${fmtDuration(i.lastSeen - o.from)}). ${f.sentence}`,
      // kept like the fuel ledger (db.js KEPT_OFFLINE_FUEL): never pruned
      ...(f.allowDropL !== null && drop ? { allowL: round(f.allowDropL, 1), silentKm: round(f.silentKm, 1) } : {}),
    }, 'live');
  }

  // =============================================================================
  // samples -> detector
  // =============================================================================
  parseRow(r) {
    if (!Array.isArray(r) || r.length < 6) return null;
    const t = fromApiDate(r[0]);
    if (t === null) return null;
    const c = this.cfg;
    const p = isPlainObject(r[6]) ? r[6] : {};
    return {
      t,
      f: num(p[c.fuelParam]),
      spd: num(r[5]) ?? 0,
      ign: int01(p[c.ignitionParam]),
      pwr: num(p[c.powerParam]),
      lat: num(r[1]),
      lng: num(r[2]),
      odo: num(p[c.odometerParam]),
    };
  }

  /**
   * Store API message rows for a vehicle (INSERT OR IGNORE, so re-fetched rows are harmless
   * and rows that reach the GPS server late fill their gap) and feed the detector every stored
   * sample newer than what it has seen. Returns the number of newly stored rows.
   *
   * Trackers that lose coverage while driving upload their backlog later, often newest first.
   * When new data starts after a silence that began while the vehicle was active, the samples
   * after the gap are held back (stored, not judged) until the backlog has arrived: the
   * poller keeps re-fetching from the gap start while the server receives old records
   * (dt_server well ahead of dt_tracker), for at least HOLD_MIN_MS and at most HOLD_MAX_MS.
   * opts: { now, backlog (server still receiving old records), allowHold (live polling) }
   */
  ingest(rec, rows, mode, { now = Date.now(), backlog = false, allowHold = false } = {}) {
    if (!Array.isArray(rows)) return 0;
    let samples = [];
    for (const r of rows) {
      const s = this.parseRow(r);
      if (!s) continue;
      if (s.t > now + 10 * MIN) {
        if (!rec.futureLogged) log('warn', `${rec.v.name} (${rec.imei}): ignoring messages dated in the future (${fmtLocal(s.t, this.cfg.timezone)}) - tracker clock wrong?`);
        rec.futureLogged = true;
        continue;
      }
      samples.push(s);
    }
    samples.sort((a, b) => a.t - b.t);
    samples = samples.filter((s, i) => i === 0 || s.t !== samples[i - 1].t);
    const prevLastT = rec.lastT ?? -Infinity;
    let inserted = 0;
    if (samples.length) {
      inserted = this.db.insertSamples(rec.imei, samples); // throws -> caller records the error, nothing pushed
      const newest = samples[samples.length - 1].t;
      if (newest > prevLastT) rec.lastT = newest;
      this.stats.samplesIngested += inserted;
    }
    const late = inserted - samples.filter((s) => s.t > prevLastT).length;
    if (late > 0) {
      this.stats.lateRows += late;
      log('info', `${rec.v.name} (${rec.imei}): ${late} message(s) arrived late at the GPS server and were added`);
    }
    this.feed(rec, samples, mode, { now, backlog: backlog || late > 0, allowHold });
    return inserted;
  }

  feed(rec, samples, mode, { now, backlog, allowHold }) {
    let fresh = samples.filter((s) => s.t > rec.detT);
    if (rec.hold) {
      const age = now - rec.hold.since;
      if (allowHold && age < HOLD_MAX_MS && (age < HOLD_MIN_MS || backlog)) return;
      log('info', `${rec.v.name} (${rec.imei}): judging the data after the gap since ${fmtLocal(rec.hold.from, this.cfg.timezone)}`);
      rec.hold = null;
      fresh = this.db.samplesFrom(rec.imei, Math.floor(rec.detT) + 1);
    } else if (allowHold && fresh.length) {
      let prev = rec.lastPushed;
      for (let k = 0; k < fresh.length; k++) {
        const s = fresh[k];
        const gap = prev ? s.t - prev.t : 0;
        if (prev && gap > 10 * MIN && (this.active(rec, prev) || gap > 90 * MIN) && prev.t > now - this.cfg.backfillHours * HOUR) {
          this.pushSamples(rec, fresh.slice(0, k), mode);
          rec.hold = { from: prev.t, since: now };
          log('info', `${rec.v.name} (${rec.imei}): no data for ${fmtDuration(gap)} after ${fmtLocal(prev.t, this.cfg.timezone)} - waiting for the tracker's backlog before judging it`);
          return;
        }
        prev = s;
      }
    }
    this.pushSamples(rec, fresh, mode);
  }

  /** Moving or engine running (a tracker then reports every few seconds, so silence = no coverage). */
  active(rec, s) {
    if ((s.spd ?? 0) >= 3) return true;
    return s.ign === 1 && s.pwr !== null && s.pwr !== undefined && this.engineOnPower(s.pwr, this.detState(rec)?.runV);
  }

  /** Samples are missing before the next ones (older than the backfill window). */
  markGap(rec) {
    try {
      if (typeof rec.det?.gap === 'function') rec.det.gap();
    } catch (e) {
      log('error', `Detector gap() failed for ${rec.imei}:`, e);
    }
  }

  pushSamples(rec, samples, mode) {
    rec.mode = mode;
    try {
      for (const row of samples) {
        if (!(row.t > rec.detT)) continue;
        rec.detT = row.t;
        const s = {
          t: row.t, f: row.f ?? null, spd: row.spd ?? 0, ign: row.ign ?? null, pwr: row.pwr ?? null,
          lat: row.lat ?? null, lng: row.lng ?? null, odo: row.odo ?? null,
        };
        rec.lastPushed = s;
        if (rec.det) {
          try {
            rec.det.push(s);
          } catch (e) {
            rec.detErrors++;
            this.stats.detectorErrors++;
            if (rec.detErrors <= 3 || rec.detErrors % 1000 === 0) log('error', `Detector error for ${rec.v.name} (${rec.imei}) #${rec.detErrors}:`, e);
          }
          if (!this.detectorCallsOnLevel && mode !== 'replay') this.pollLevel(rec);
        }
        if (this.backendAfterHours) this.checkAfterHours(rec, s);
      }
    } finally {
      rec.mode = 'live';
      // how far this truck's samples were judged, so a restart replays only those (replay())
      if (mode !== 'replay' && rec.detT > (rec.savedDetT ?? -Infinity)) {
        try {
          this.db.setSetting(`pushed:${rec.imei}`, rec.detT);
          rec.savedDetT = rec.detT;
        } catch (e) {
          log('error', 'Saving the judged-up-to time failed:', e);
        }
      }
    }
  }

  /** Persist what the detectors learned (consumption rates), so a restart judges trips the same way. */
  saveLearned() {
    for (const rec of this.recs.values()) {
      const d = rec.det;
      if (!d || typeof d.exportState !== 'function') continue;
      let st;
      try {
        st = d.exportState();
      } catch {
        continue;
      }
      const json = JSON.stringify(st ?? null);
      if (json === rec.learnedJson) continue;
      if (rec.learnedJson === 'null' && !(Array.isArray(st?.rates) && st.rates.length)) continue; // nothing learned yet
      try {
        this.db.setSetting(`learned:${rec.imei}`, st ?? null);
        rec.learnedJson = json;
      } catch (e) {
        log('error', 'Saving learned detector state failed:', e);
        return;
      }
    }
  }

  heldCount() {
    let n = 0;
    for (const rec of this.recs.values()) if (rec.hold) n++;
    return n;
  }

  detState(rec) {
    const d = rec.det;
    if (!d) return null;
    try {
      if (typeof d.getState === 'function') return d.getState() || null;
    } catch (e) {
      return null;
    }
    // early detector draft had no getState()
    return {
      level: Number.isFinite(d.level) ? d.level : null,
      levelT: Number.isFinite(d.levelT) ? d.levelT : null,
      sensorOk: typeof d.sensorLost === 'boolean' ? !d.sensorLost : null,
      stopped: d.stop != null,
      idleSince: Number.isFinite(d.idleStart) ? d.idleStart : null,
      consumptionMvPerHour: this.settingsFor(rec.imei).th.consumptionMvPerHour,
    };
  }

  pollLevel(rec) {
    const st = this.detState(rec);
    if (st && Number.isFinite(st.level) && Number.isFinite(st.levelT) && st.levelT !== rec.polledLevelT) {
      rec.polledLevelT = st.levelT;
      this.onLevel(rec, st.levelT, st.level, true);
    }
  }

  /** Trusted fuel level from the detector -> levels table (thinned: >= 15 mV change or 10 min). */
  onLevel(rec, t, mv, polled) {
    if (!polled) this.detectorCallsOnLevel = true;
    if (rec.mode === 'replay') return; // already stored the first time round
    t = Number(t);
    mv = Number(mv);
    if (!Number.isFinite(t) || !Number.isFinite(mv)) return;
    const last = rec.lastLevel;
    if (last && t <= last.t) return;
    if (last && Math.abs(mv - last.mv) < 15 && t - last.t < 10 * MIN) return;
    rec.lastLevel = { t, mv };
    try {
      this.db.insertLevel(rec.imei, t, mv);
    } catch (e) {
      log('error', 'Saving fuel level failed:', e);
    }
  }

  checkAfterHours(rec, s) {
    const th = this.settingsFor(rec.imei).th;
    if (!th.afterHoursEnabled || !(s.spd >= 5)) return;
    const start = parseHHMM(th.afterHoursStart);
    const end = parseHHMM(th.afterHoursEnd);
    if (start === null || end === null || start === end) return;
    const local = s.t + this.tzOffsetMin * MIN;
    const minute = Math.floor(local / MIN) % 1440;
    const day = Math.floor(local / (24 * HOUR));
    let inside;
    let night;
    if (start < end) {
      inside = minute >= start && minute < end;
      night = day;
    } else {
      inside = minute >= start || minute < end;
      night = minute >= start ? day : day - 1;
    }
    if (!inside || rec.afterHoursNight === night) return;
    rec.afterHoursNight = night;
    this.onDetectorEmit(rec, {
      imei: rec.imei, name: rec.v.name, type: 'after_hours', severity: 'warning', t: s.t, fromT: s.t, lat: s.lat, lng: s.lng,
      title: 'Moving outside working hours',
      detail: `Moving at ${Math.round(s.spd)} km/h at ${fmtLocal(s.t, this.cfg.timezone)} (after-hours window ${th.afterHoursStart}-${th.afterHoursEnd}).`,
    });
  }

  // =============================================================================
  // alerts
  // =============================================================================
  onDetectorEmit(rec, a) {
    if (!isPlainObject(a)) return --this.fakeId;
    return this.raiseAlert({ ...a, imei: a.imei ?? rec.imei, name: a.name ?? rec.v.name }, rec.mode);
  }

  onDetectorUpdate(rec, id, patch) {
    if (rec.mode === 'replay' || !isPlainObject(patch)) return;
    this.patchAlert(id, patch, rec.mode === 'live');
  }

  /**
   * Create an alert unless one with the same key exists. Returns the alert id.
   * mode 'live'     -> historical=0, pushed to dashboard + notifications
   * mode 'backfill' -> historical=1, stored silently
   * mode 'replay'   -> never stored; returns the existing id (or a negative dummy id)
   */
  raiseAlert(a, mode = 'live') {
    const type = String(a.type || 'unknown');
    const meta = this.alertTypes[type];
    let severity = SEVERITIES.includes(a.severity) ? a.severity : meta?.severity || 'warning';
    const t = Number.isFinite(a.t) ? Math.round(a.t) : Date.now();
    const fromT = Number.isFinite(a.fromT) ? Math.round(a.fromT) : null;
    const imei = a.imei === undefined || a.imei === null ? null : String(a.imei);
    const key = typeof a.key === 'string' && a.key ? a.key : `${imei}:${type}:${fromT ?? t}`;
    if (mode === 'replay') {
      try {
        return this.db.alertIdByKey(key) ?? --this.fakeId;
      } catch {
        return --this.fakeId;
      }
    }
    const extra = {};
    for (const [k, v] of Object.entries(a)) if (!KNOWN_ALERT_FIELDS.has(k) && v !== undefined) extra[k] = v;
    let title = a.title ? String(a.title) : meta?.label || type;
    // A fuel drop is alerted at once (2026-12-03: the 5 h hold let a 40 L theft go unseen) and
    // then watched for DRAIN_CONFIRM_MS: if the level comes back it was a sensor misreading and
    // is closed as a false alarm (checkPendingDrains). Rows saved before that change carry
    // pending: true and are still settled the old way.
    if (type === 'fuel_drain' && severity === 'critical') {
      Object.assign(extra, { watching: true, watchUntil: t + DRAIN_CONFIRM_MS });
    }
    const row = {
      key, imei, name: a.name ?? imei, type, severity, t, fromT,
      lat: num(a.lat), lng: num(a.lng),
      title,
      detail: a.detail === undefined || a.detail === null ? '' : String(a.detail),
      amountMv: num(a.amountMv),
      ongoing: !!a.ongoing,
      historical: mode !== 'live',
      extra: Object.keys(extra).length ? JSON.stringify(extra).slice(0, 20000) : null,
    };
    let res;
    try {
      res = this.db.insertAlert(row);
    } catch (e) {
      log('error', 'Saving alert failed:', e);
      return --this.fakeId;
    }
    if (res.inserted) {
      this.stats.alertsCreated++;
      this.alertsChangedForSummary();
      if (LEDGER_TYPES.includes(type)) this.ledger?.touch('new fuel event');
      // a refuel after a drop: the level coming back no longer proves the drop was a misreading
      if (type === 'refuel' && imei) this.markRefuelAfterDrains(imei, fromT ?? t);
      if (mode === 'live') {
        const view = this.alertView(this.db.getAlert(res.id));
        log('info', `ALERT [${severity}] ${view.shortName || imei}: ${view.title} - ${view.detail}`);
        this.hub?.broadcast('alert', view);
        try {
          this.notifier?.enqueue(view);
        } catch (e) {
          log('error', 'Notification failed:', e);
        }
      }
    }
    return res.id ?? --this.fakeId;
  }

  patchAlert(id, patch, broadcast) {
    if (!(Number(id) > 0) || !isPlainObject(patch)) return;
    try {
      const row = this.db.getAlert(Number(id));
      if (!row) return;
      const cols = {};
      const more = {}; // e.g. toMv (level after a refuel / drain): kept in the alert's extra JSON
      for (const [k, v] of Object.entries(patch)) {
        if (PATCH_COLUMNS.has(k)) cols[k] = v;
        else if (v !== undefined && /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(k)) more[k] = v;
      }
      if (row.type === 'fuel_drain' && parseExtra(row.extra).watching === true && cols.severity === 'info' && 'amountMv' in cols && cols.amountMv === null) {
        // alerted at once, and now the detector saw the level come back: a sensor misreading
        cols.title = FALSE_ALARM_TITLE;
        Object.assign(more, { watching: false, falseAlarm: true });
        broadcast = true;
      }
      if (isPendingDrain(row)) {
        if (cols.severity === 'info' && 'amountMv' in cols && cols.amountMv === null) {
          // the detector saw the level come back while the drop was still being checked
          cols.title = FALSE_ALARM_TITLE;
          Object.assign(more, { pending: false, falseAlarm: true });
        } else {
          // still being checked: stays quiet; the detector's title is used once confirmed
          if ('title' in cols) { more.origTitle = cols.title; delete cols.title; }
          delete cols.severity;
        }
        broadcast = false;
      }
      // a drain whose level came back loses its amount; the size of the dip stays on record
      if (row.type === 'fuel_drain' && 'amountMv' in cols && cols.amountMv === null && row.amount_mv !== null && more.dipMv === undefined) {
        more.dipMv = row.amount_mv;
      }
      if (Object.keys(more).length) {
        let extra = {};
        try {
          extra = row.extra ? JSON.parse(row.extra) : {};
        } catch {
          extra = {};
        }
        const json = JSON.stringify({ ...(isPlainObject(extra) ? extra : {}), ...more });
        if (json.length <= 20000) cols.extra = json;
      }
      if (!this.db.updateAlert(row.id, cols)) return;
      this.alertsChangedForSummary();
      if (LEDGER_TYPES.includes(row.type)) this.ledger?.touch('fuel event updated');
      if (broadcast) {
        const updated = this.db.getAlert(row.id);
        if (updated) this.hub?.broadcast('alert', this.alertView(updated));
      }
    } catch (e) {
      log('error', 'Updating alert failed:', e);
    }
  }

  /** Marks drops still being checked on this vehicle that a refuel at time t followed. */
  markRefuelAfterDrains(imei, t) {
    for (const row of this.pendingDrainRows()) {
      if (row.imei !== imei || t < (row.from_t ?? row.t)) continue;
      const x = parseExtra(row.extra);
      if (!x.refuelSeen) this.db.updateAlert(row.id, { extra: JSON.stringify({ ...x, refuelSeen: true }) });
    }
  }

  pendingDrainRows() {
    try {
      return this.db.pendingDrains?.() ?? [];
    } catch (e) {
      log('error', 'Reading fuel drops being checked failed:', e);
      return [];
    }
  }

  /**
   * Settles the fuel drops held back as "checking" (raiseAlert): a drop whose level has come back
   * (and no refuel since) was a sensor misreading and is closed as a false alarm; one still down
   * after DRAIN_CONFIRM_MS becomes a critical alert and is notified then. Runs after each check.
   */
  checkPendingDrains(now = Date.now()) {
    for (const row of this.pendingDrainRows()) {
      try {
        const x = parseExtra(row.extra);
        const st = row.imei ? this.recs.get(row.imei)?.det?.getState?.() : null;
        const fromMv = num(x.fromMv);
        const amount = num(row.amount_mv);
        const level = st && Number.isFinite(st.level) && st.levelT > row.t ? st.level : null;
        let cols = null;
        let confirmed = false;
        // "Came back" only when the level returned to (almost) where it was and not clearly above
        // it: a level that ends higher than before the drop means fuel was added on top of it.
        const back = level !== null && fromMv !== null && amount &&
          fromMv - level <= Math.max(80, 0.15 * amount) && level - fromMv < FALSE_ALARM_MAX_RISE_MV;
        const watching = x.watching === true; // alerted at once: only a false alarm changes anything now
        if (!x.refuelSeen && back) {
          cols = {
            severity: 'info', title: FALSE_ALARM_TITLE, amountMv: null,
            extra: JSON.stringify({ ...x, pending: false, watching: false, falseAlarm: true, dipMv: amount, recoveredMv: Math.round(level) }),
          };
        } else if (watching) {
          if (now >= (num(x.watchUntil) ?? row.t + DRAIN_CONFIRM_MS)) {
            this.db.updateAlert(row.id, { extra: JSON.stringify({ ...x, watching: false, stayedDownAt: now }) });
          }
          continue;
        } else if (now >= (num(x.pendingUntil) ?? row.t + DRAIN_CONFIRM_MS)) {
          confirmed = true;
          cols = {
            severity: 'critical', title: x.origTitle || 'Fuel drop',
            detail: `${row.detail || ''} Level still down after ${DRAIN_CONFIRM_MS / HOUR} h.`.trim(),
            // a live alert is dated when it is confirmed, so the dashboard treats it as new
            t: row.historical ? row.t : now,
            extra: JSON.stringify({ ...x, pending: false, confirmedAt: now, detectedT: row.t }),
          };
        }
        if (!cols || !this.db.updateAlert(row.id, cols)) continue;
        this.alertsChangedForSummary();
        this.ledger?.touch(confirmed ? 'fuel drop confirmed' : 'fuel drop was a misreading');
        const view = this.alertView(this.db.getAlert(row.id));
        log('info', `${confirmed ? 'ALERT [critical]' : 'False alarm (level came back):'} ${view.shortName || row.imei}: ${view.title} - ${view.detail}`);
        if (!confirmed && watching && !row.historical) this.hub?.broadcast('alert', view); // the alarm already shown is withdrawn
        if (confirmed && !row.historical) {
          this.hub?.broadcast('alert', view);
          try {
            this.notifier?.enqueue(view);
          } catch (e) {
            log('error', 'Notification failed:', e);
          }
        }
      } catch (e) {
        log('error', 'Checking a fuel drop failed:', e);
      }
    }
  }

  // =============================================================================
  // fuel receipts (receipts.js): litres paid for vs. litres that reached the tank
  // =============================================================================
  receiptsStored() {
    const v = this.db.getSetting(RECEIPTS_KEY, []);
    return Array.isArray(v) ? v : [];
  }

  /** The oldest data this program has (receipts before it cannot be checked). */
  receiptDataFrom() {
    let from = null;
    try {
      for (const t of [num(this.db.getMeta?.('ledgerSince')), this.db.firstSampleEver?.() ?? null]) {
        if (Number.isFinite(t) && (from === null || t < from)) from = t;
      }
    } catch {
      /* unknown */
    }
    return from;
  }

  /** hasData(imei, from, to) for matchReceipts: the vehicle stored fuel levels then (null = unknown). */
  receiptHasData() {
    return (imei, from, to) => {
      try {
        return this.db.levelsRange(imei, from, to).length > 0;
      } catch {
        return true;
      }
    };
  }

  receiptResults(now = Date.now(), refuelRows = null) {
    const stored = this.receiptsStored();
    if (!stored.length) {
      this.receiptDups = { sure: new Map(), maybe: new Map() };
      return [];
    }
    let rows = refuelRows;
    if (!rows) {
      try {
        rows = this.db.ledgerAlerts();
      } catch (e) {
        log('error', 'Reading refuels for the receipt check failed:', e);
        rows = [];
      }
    }
    const refuels = refuelsFromRows(rows);
    // a late-read import row that repeats a receipt already here and the same one refuel is the
    // same fill: left out. One that only looks like it (a second refuel, or none) stays counted,
    // marked for a person.
    const dups = receiptDuplicates(stored, { refuels, tzMin: this.tzOffsetMin });
    this.receiptDups = dups;
    const list = stored.filter((r) => !dups.sure.has(r.id)).map((r) => (dups.maybe.has(r.id) ? { ...r, maybeDuplicateOf: dups.maybe.get(r.id) } : r));
    if (!list.length) return [];
    return matchReceipts(list, refuels, {
      calFor: (imei) => this.vehicleCal(imei),
      hasFuel: (imei) => this.recs.get(imei)?.v.hasFuel ?? true,
      tzMin: this.tzOffsetMin, now, dataFrom: this.receiptDataFrom(), hasData: this.receiptHasData(),
    });
  }

  /** GET /api/receipts */
  receiptsView(now = Date.now(), refuelRows = null) {
    const receipts = this.receiptResults(now, refuelRows);
    return { receipts, totals: receiptTotals(receipts), missingMinL: MISSING_MIN_L, missingMinPct: MISSING_MIN_PCT };
  }

  /** POST /api/receipts { text }: rows pasted from Excel (vehicle, date [time], litres). */
  addReceipts(body, now = Date.now()) {
    if (!isPlainObject(body) || typeof body.text !== 'string') throw bad('Excel-ээс хуулсан мөрүүдийг { text } хэлбэрээр илгээнэ үү');
    if (body.text.length > 2_000_000) throw bad('Нэг удаад хэт их текст байна');
    const vehicles = [...this.recs.values()].map((r) => ({ imei: r.imei, name: r.v.name, shortName: shortName(r.v.name), plate: r.info.plate }));
    const { rows, skipped } = parseReceiptText(body.text, vehicles);
    const before = this.receiptsStored();
    // receipts dated more than RECEIPTS_KEEP_DAYS back leave the list (no count cap: a paste
    // never fails for a full list)
    const stored = pruneReceipts(before, now, this.tzOffsetMin);
    const ids = new Set(stored.map((r) => r.id));
    let added = 0;
    let duplicates = 0;
    for (const r of rows) {
      const id = receiptId(r);
      if (ids.has(id)) { duplicates++; continue; }
      if (!receiptKept(r, now, this.tzOffsetMin)) { skipped.push({ line: r.line, text: `${r.vehicle} ${r.date} ${r.litres}`, reason: `older than ${RECEIPTS_KEEP_DAYS} days` }); continue; }
      ids.add(id);
      stored.push({ id, imei: r.imei, vehicle: r.vehicle, date: r.date, ...(r.dateTo ? { dateTo: r.dateTo } : {}), time: r.time, litres: r.litres, addedAt: now });
      added++;
    }
    if (added || stored.length !== before.length) {
      this.db.setSetting(RECEIPTS_KEY, stored);
      this.ledger?.touch('receipts');
      // found on import: shown in the result right away, recorded without pop-ups
      this.checkReceipts(now, 'backfill');
    }
    return { added, duplicates, skipped, ...this.receiptsView(now) };
  }

  /** DELETE /api/receipts/:id ('all' deletes every receipt). */
  deleteReceipt(id, now = Date.now()) {
    const stored = this.receiptsStored();
    const next = id === 'all' ? [] : stored.filter((r) => r.id !== id);
    if (next.length === stored.length) throw new HttpError(404, 'Баримт олдсонгүй');
    this.db.setSetting(RECEIPTS_KEY, next);
    this.rcCache = null;
    this.ledger?.touch('receipts');
    return this.receiptsView(now);
  }

  /**
   * Alerts for receipts the tank does not account for (runs after each check, so a receipt
   * pasted before its refuel was processed is judged once the data is in). One alert per
   * receipt: its key is the receipt's id.
   */
  checkReceipts(now = Date.now(), mode = 'live') {
    this.rcCache = null; // runs after every poll and import: new refuels / receipts change the matches
    if (!this.receiptsStored().length) return;
    const results = this.receiptResults(now);
    const { sure, maybe } = this.receiptDups || { sure: new Map(), maybe: new Map() };
    // an alert raised for a late-read import row before it was known to repeat a receipt and its
    // refuel: closed as a double (info, not counted, not judged), unless a person already marked it
    for (const [dupId, ofId] of sure) {
      const id = this.db.alertIdByKey(`receipt:${dupId}`);
      const row = id && this.db.getAlert(id);
      if (!row || row.verdict || row.severity === 'info') continue;
      const x = parseExtra(row.extra) || {};
      this.db.updateAlert(id, {
        severity: 'info',
        title: `Давхар баримт: ${row.title}`,
        detail: `Энэ баримт өөр баримттай давхардсан (нэг цэнэглэлт). ${withoutOpinion(row.detail)}`,
        extra: JSON.stringify({ ...x, duplicateOf: ofId, severityBefore: row.severity }),
      });
      this.alertsChangedForSummary();
    }
    const tz = this.cfg.timezone;
    const fmt = (x) => `${Math.round(x)} L`;
    for (const r of results) {
      try {
        // a receipt dated more than 3 days back (a late import): saved, not notified
        const rMode = mode === 'live' && localMs(r.dateTo || r.date, null, this.tzOffsetMin) < now - 3 * DAY ? 'backfill' : mode;
        const when = `${r.date}${r.time ? ` ${r.time}` : ''}`;
        const base = { imei: r.imei, name: this.recs.get(r.imei)?.v.name ?? r.vehicle, type: 'receipt_mismatch', key: `receipt:${r.id}`, receiptId: r.id, receiptL: r.litres };
        if (r.status === 'short') {
          const f = r.refuel;
          this.raiseAlert({
            ...base, severity: 'critical', t: f.t, fromT: f.fromT, lat: f.lat, lng: f.lng,
            wentInL: f.wentIn, missingL: r.missing, roomL: r.room, beforeL: f.before, afterL: f.after,
            receiptDate: when, nofit: !!r.nofit, station: r.station || undefined,
            title: `Receipt ${fmt(r.litres)}, tank got ${fmt(f.wentIn)}`,
            detail: `Fuel receipt for ${fmt(r.litres)} (${when}), but the tank rose only ${fmt(f.wentIn)}` +
              `${f.before !== null && f.after !== null ? ` (${fmt(f.before)} → ${fmt(f.after)})` : ''} at ${fmtLocal(f.fromT, tz)}: ${fmt(r.missing)} missing.` +
              `${r.nofit ? ` The receipt does not even fit: the tank had room for only ${fmt(r.room)}.` : ''}`,
          }, rMode);
          if (mode === 'live') this.fillReceiptAlert(base.key, { wentInL: f.wentIn, missingL: r.missing, roomL: r.room, beforeL: f.before, afterL: f.after, receiptDate: when, nofit: !!r.nofit });
        } else if (r.status === 'norefuel') {
          this.raiseAlert({
            ...base, severity: 'warning', t: localMs(r.date, r.time, this.tzOffsetMin), fromT: null,
            title: `Receipt ${fmt(r.litres)}, no refuel recorded`,
            detail: `Fuel receipt for ${fmt(r.litres)} (${when}), but the fuel sensor shows no refuel ${r.time ? 'around that time' : 'that day'}.`,
          }, rMode);
        }
      } catch (e) {
        log('error', 'Checking a fuel receipt failed:', e);
      }
    }
    const byId = new Map(this.receiptsStored().map((r) => [r.id, r]));
    // closed as a double by the older rule (similar litres alone) but not sure now: opened again,
    // and every such pair is marked for a person
    for (const [dupId, ofId] of maybe) {
      const id = this.db.alertIdByKey(`receipt:${dupId}`);
      const row = id && this.db.getAlert(id);
      if (!row) continue;
      const x = parseExtra(row.extra) || {};
      const o = byId.get(ofId);
      const note = `Өөр баримттай (${o ? `${o.date}, ${Math.round(o.litres)} л` : ofId}) давхардсан байж магадгүй. Нэг цэнэглэлт гэж батлагдаагүй тул тооцоонд үлдсэн: шалгана уу. `;
      if (row.severity === 'info' && x.duplicateOf && !row.verdict) {
        const { duplicateOf, severityBefore, ...rest } = x;
        this.db.updateAlert(id, {
          severity: severityBefore || (x.missingL !== undefined ? 'critical' : 'warning'),
          title: String(row.title).replace(/^Давхар баримт: /, ''),
          detail: `${note}${String(row.detail).replace(/^Энэ баримт өөр баримттай давхардсан \(нэг цэнэглэлт\)\. /, '')}`,
          extra: JSON.stringify({ ...rest, maybeDuplicateOf: ofId }),
        });
        this.alertsChangedForSummary();
      } else if (!x.maybeDuplicateOf && !row.verdict) {
        this.db.updateAlert(id, { detail: `${note}${row.detail}`, extra: JSON.stringify({ ...x, maybeDuplicateOf: ofId }) });
        this.alertsChangedForSummary();
      }
    }
  }

  /** A receipt alert stored before it kept every figure (levels before / after, the receipt's
   *  date, "does not fit"): the missing ones are added, so its record is complete. */
  fillReceiptAlert(key, fields) {
    try {
      const id = this.db.alertIdByKey(key);
      const row = id ? this.db.getAlert(id) : null;
      if (!row) return;
      const x = parseExtra(row.extra);
      const add = {};
      for (const [k, v] of Object.entries(fields)) if (x[k] === undefined && v !== undefined && v !== null) add[k] = v;
      if (Object.keys(add).length) this.patchAlert(row.id, add, false);
    } catch (e) {
      log('error', 'Completing a receipt alert failed:', e);
    }
  }

  /** Litres of a refuel / drain amount (see ledger.js amountLitres). */
  amountLitres(type, amountMv, extraJson, cal) {
    return amountLitres(type, amountMv, extraJson, cal);
  }

  /** Litres of one refuel / drain as the fuel ledger and the Report count it (ledger.js). */
  fuelEventLitres(row, mv, cal = row.imei ? this.vehicleCal(row.imei) : null) {
    return fuelEventLitres(row, mv, cal);
  }

  alertView(row) {
    if (!row) return null;
    const rec = row.imei ? this.recs.get(row.imei) : null;
    const cal = row.imei ? this.vehicleCal(row.imei) : null;
    const litres = this.amountLitres(row.type, row.amount_mv, row.extra, cal);
    const amountL = litres === null ? null : round(litres, 1);
    return {
      id: row.id,
      key: row.key,
      imei: row.imei,
      name: row.name ?? rec?.v.name ?? row.imei,
      shortName: shortName(rec?.v.name ?? row.name ?? row.imei ?? ''),
      group: rec?.info.group ?? null,
      type: row.type,
      severity: row.severity,
      t: row.t,
      fromT: row.from_t,
      // shown in Mongolian (src/mn.js); the English originals are what is stored, and what the
      // fuel ledger's "situation" and "cancelled" rules read
      title: mnTitle(row.title),
      detail: mnDetail(row.detail),
      titleEn: row.title,
      detailEn: row.detail,
      amountMv: row.amount_mv === null ? null : round(row.amount_mv),
      amountL,
      lat: row.lat,
      lng: row.lng,
      ongoing: !!row.ongoing,
      acked: !!row.acked,
      ackedAt: row.acked_at,
      historical: !!row.historical,
      pending: isPendingDrain(row),
      verdict: VERDICTS.includes(row.verdict) ? row.verdict : 'unchecked',
      note: row.note ?? '',
      reviewedAt: row.reviewed_at ?? null,
      // who gave the verdict: 'officer' = Автомат шалгалт (a person's click replaces it), else a person
      reviewedBy: row.verdict && row.reviewed_by === 'officer' ? 'officer' : row.verdict ? 'person' : null,
      // a false alarm's reason, and one person's false alarm waiting for a second person
      ...faView(row),
      // a receipt the tank does not account for: the receipt's litres, what went in, what is missing
      ...(row.type === 'receipt_mismatch' ? { receipt: receiptOf(row.extra) } : {}),
    };
  }

  queryAlerts(q) {
    return this.db.queryAlerts(q).map((r) => this.alertView(r));
  }

  /**
   * PUT /api/alerts/:id/review  body { verdict?, reason?, note? }
   * verdict: 'unchecked' | 'confirmed' | 'false_alarm' | 'moved' (fuel drains and Автомат
   * шалгалт cases only); reason: with false_alarm, one of FA_REASONS; note: text, at most
   * NOTE_MAX characters after trimming ('' or null clears it). `who`: the person (admin web user
   * id, or 'password'). A false alarm whose note says the fuel was given away is saved as
   * 'moved'; one on SECOND_PERSON_L or more waits for a second person. A verdict also
   * acknowledges the alert. Returns the updated alert view, or null if unknown.
   */
  reviewAlert(id, body, who = 'password') {
    if (!isPlainObject(body)) throw bad('body must be a JSON object');
    if (body.verdict === undefined && body.note === undefined) throw bad('nothing to change: send verdict and/or note');
    const row = this.db.getAlert(id);
    if (!row) return null;
    let verdict = VERDICTS.includes(row.verdict) ? row.verdict : 'unchecked';
    let note = row.note ?? null;
    if (body.note !== undefined) {
      if (body.note !== null && typeof body.note !== 'string') throw bad('note must be text');
      // keep line breaks and tabs, drop other control characters
      const text = String(body.note ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
      if (text.length > NOTE_MAX) throw bad(`Тэмдэглэл хэт урт байна (${text.length} тэмдэгт, хамгийн ихдээ ${NOTE_MAX})`);
      note = text || null;
    }
    const now = Date.now();
    const x = parseExtra(row.extra) || {};
    let extra = null; // the extra to save, when it changes
    let waiting = false;
    if (body.verdict !== undefined) {
      const v = body.verdict === null ? 'unchecked' : body.verdict;
      if (typeof v !== 'string' || !VERDICTS.includes(v)) throw bad(`verdict must be one of ${VERDICTS.join(', ')}`);
      if (v !== 'unchecked' && row.type !== 'fuel_drain' && row.type !== 'auto_check') throw bad('Дүгнэлтийг зөвхөн түлш алдагдлын анхааруулгад өгнө');
      verdict = v;
      const { faFirst, faReason, ...rest } = x;
      if (v === 'false_alarm') {
        const reason = typeof body.reason === 'string' && FA_REASONS[body.reason] ? body.reason : null;
        if (MOVED_NOTE.test(note || '')) verdict = 'moved';
        else if (!reason) throw bad(`"Худал дохио"-гийн шалтгааныг сонгоно уу: ${Object.values(FA_REASONS).join(', ')}. Түлшийг өөр машин, саванд өгсөн бол "Шилжүүлсэн" дарна уу`);
        if (verdict === 'false_alarm') {
          const litres = row.type === 'fuel_drain' ? this.alertView(row).amountL : Number(x.lostL);
          if (Number(litres) >= SECOND_PERSON_L && (!faFirst || faFirst.by === who)) {
            // the first person: saved, but the alert stays open (and counted) for a second one
            extra = { ...rest, faFirst: { by: who, reason, at: now } };
            verdict = VERDICTS.includes(row.verdict) && row.verdict !== 'false_alarm' ? row.verdict : 'unchecked';
            waiting = true;
          } else {
            extra = { ...rest, faReason: reason, ...(faFirst && faFirst.by !== who ? { faFirst, faSecond: { by: who, reason, at: now } } : {}) };
          }
        }
      }
      if (verdict !== 'false_alarm' && !waiting && (faFirst || faReason)) extra = rest; // another verdict ends a pending false alarm
    }
    // a person's verdict (or undo) is the person's; a note alone keeps who gave the verdict
    const by = body.verdict !== undefined && !waiting ? null : row.reviewed_by ?? null;
    if (extra) this.db.updateAlert(row.id, { extra: JSON.stringify(extra) });
    this.db.setReview(row.id, verdict === 'unchecked' ? null : verdict, note, waiting ? row.reviewed_at ?? now : now, by);
    if (body.verdict !== undefined && verdict !== 'unchecked' && !row.acked) this.db.ackAlert(row.id, true, now);
    this.summaryCache.clear(); // the Report's totals leave out false alarms
    const view = this.alertView(this.db.getAlert(row.id));
    this.hub?.broadcast('alert', view);
    if (LEDGER_TYPES.includes(row.type)) this.ledger?.touch('review');
    return view;
  }

  /** Once (FA_AUDIT_KEY): the false alarms of the last 45 days looked at again. A note that says
   *  the fuel was given away becomes 'moved'; a false alarm without a reason on SECOND_PERSON_L or
   *  more, or the officer's false alarm on a drop the meter shows, is opened again (its note
   *  kept, the earlier mark in extra.reopened) and gets a fresh second opinion. Returns
   *  { moved, reopened: [ids] }. */
  auditFalseAlarms(now = Date.now()) {
    if (this.db.getSetting(FA_AUDIT_KEY, false)) return null;
    this.db.setSetting(FA_AUDIT_KEY, true);
    let moved = 0;
    const reopened = [];
    for (const row of this.db.queryAlerts({ types: ['fuel_drain', 'auto_check'], since: now - 45 * DAY, limit: 5000 })) {
      if (row.verdict !== 'false_alarm') continue;
      const x = parseExtra(row.extra) || {};
      const prev = { verdict: row.verdict, by: row.reviewed_by || 'person', at: row.reviewed_at ?? null };
      if (MOVED_NOTE.test(row.note || '')) {
        this.db.updateAlert(row.id, { extra: JSON.stringify({ ...x, reopened: prev }) });
        this.db.setReview(row.id, 'moved', row.note, row.reviewed_at ?? now, row.reviewed_by ?? null);
        moved++;
        continue;
      }
      if (x.faReason) continue;
      const litres = row.type === 'fuel_drain' ? this.alertView(row).amountL : Number(x.lostL);
      let proven = false;
      if (row.type === 'fuel_drain' && row.reviewed_by === 'officer') {
        try {
          const m = this.meterFor(row);
          proven = !!m && CONFIRMS.has(m.verdict);
        } catch { /* no meter: leave it */ }
      }
      if (!(Number(litres) >= SECOND_PERSON_L) && !proven) continue;
      const { officer, ...rest } = x;
      this.db.updateAlert(row.id, { extra: JSON.stringify({ ...rest, reopened: prev }) });
      this.db.setReview(row.id, null, row.note, now, null);
      this.officerAsked?.delete(row.id);
      reopened.push(row.id);
    }
    if (moved || reopened.length) {
      this.summaryCache.clear();
      this.ledger?.touch('review');
    }
    if (reopened.length && (officerOn() || this.secondOpinionFn)) {
      this.officerChain = (this.officerChain || Promise.resolve())
        .then(() => this.secondOpinions(reopened))
        .catch((e) => log('error', 'Second opinion failed:', e));
    }
    log('info', `False alarms looked at again: ${moved} were fuel moved away, ${reopened.length} opened again`);
    return { moved, reopened };
  }

  ackAlert(id, acked = true) {
    if (!this.db.ackAlert(id, acked)) return null;
    const view = this.alertView(this.db.getAlert(id));
    this.hub?.broadcast('alert', view);
    return view;
  }

  ackAll(imei) {
    const n = this.db.ackAll(imei || null);
    this.hub?.broadcast('acked', { imei: imei || null, count: n });
    return n;
  }

  // ---- GPS server events (unknown shape: keep raw JSON, pick what we can) ---------------
  ingestServerEvents(res, mode) {
    const items = flattenEvents(res);
    let created = 0;
    for (const ev of items) {
      const imei = String(ev.imei ?? ev.object_imei ?? ev.IMEI ?? ev.object ?? '').trim() || null;
      const rec = imei ? this.recs.get(imei) : null;
      const desc = String(ev.event_desc ?? ev.desc ?? ev.event ?? ev.event_name ?? ev.type ?? ev.name ?? 'event').slice(0, 200);
      const parsedT = fromApiDate(ev.dt_tracker ?? ev.dt_server ?? ev.dt ?? ev.time ?? ev.date ?? null);
      let t = parsedT;
      let key = `${imei}:server_event:${t}:${hashStr(desc)}`;
      if (t === null) {
        // no usable time: identify the event by its content, dated when first seen, so the
        // same event listed again by the next poll is not a new alert
        key = `${imei}:server_event:raw:${hashStr(JSON.stringify(ev.row ?? ev))}`;
        t = this.eventFirstSeen.get(key) ?? Date.now();
        this.eventFirstSeen.set(key, t);
        if (this.eventFirstSeen.size > 5000) this.eventFirstSeen.delete(this.eventFirstSeen.keys().next().value);
      }
      const lat = num(ev.lat);
      const lng = num(ev.lng);
      const spd = num(ev.speed);
      const critical = /\b(sos|pwrcut|power ?cut|tow|jamming|dismount|disassem|fuel|theft|drain)\b/i.test(desc);
      const before = this.stats.alertsCreated;
      this.raiseAlert({
        key,
        imei, name: rec?.v.name ?? (ev.event_desc !== undefined ? ev.name : undefined) ?? imei, type: 'server_event', severity: critical ? 'critical' : 'warning',
        t, lat, lng,
        title: `GPS server: ${desc}`,
        detail: `Event "${desc}" reported by the GPS server${spd !== null ? ` at ${Math.round(spd)} km/h` : ''}.`,
        raw: ev,
      }, mode);
      if (this.stats.alertsCreated > before) created++;
    }
    return { received: items.length, created };
  }

  // =============================================================================
  // views
  // =============================================================================
  fuelPct(mv, cal) {
    return fuelPct(mv, cal);
  }

  vehicleView(rec, counts, now = Date.now()) {
    const i = rec.info;
    const cal = this.vehicleCal(rec.imei);
    const st = this.detState(rec);
    let fuel = null;
    if (rec.v.hasFuel) {
      let mv = Number.isFinite(st?.level) ? st.level : null;
      let trustedAt = Number.isFinite(st?.levelT) ? st.levelT : null;
      if (mv === null && rec.lastLevel) {
        mv = rec.lastLevel.mv;
        trustedAt = rec.lastLevel.t;
      }
      const liters = mv === null ? null : this.litersAt(mv, cal);
      const pct = mv === null ? null : cal.table && cal.tankLiters ? clamp((liters / cal.tankLiters) * 100, 0, 100) : this.fuelPct(mv, cal);
      fuel = {
        mv: mv === null ? null : round(mv),
        pct: pct === null ? null : round(pct, 1),
        liters: liters === null ? null : round(liters, 1),
        trustedAt,
        sensorOk: typeof st?.sensorOk === 'boolean' ? st.sensorOk : null,
        rawMv: i.fuelRaw ?? null,
        fault: null, // why the sensor is not working: { code, short, text } (fleetstatus.js FUEL_FAULT)
      };
      if (fuel.sensorOk === false) fuel.fault = fuelFaultInfo(st?.sensorFault || 'nosignal');
      else {
        const pf = this.probeFaultOf(rec, now);
        if (pf) {
          // gives readings, but not a level: at the 10 V limit, past a full tank or stuck
          fuel.sensorOk = false;
          fuel.fault = fuelFaultInfo(pf.code);
        }
      }
    }
    const view = {
      imei: rec.imei,
      name: rec.v.name,
      shortName: shortName(rec.v.name),
      group: i.group ?? null,
      device: i.device ?? null,
      plate: i.plate ?? null,
      hasFuel: rec.v.hasFuel,
      lat: i.lat ?? null,
      lng: i.lng ?? null,
      speed: i.speed ?? 0,
      angle: i.angle ?? null,
      ign: i.ign ?? null,
      pwrMv: i.pwr ?? null,
      gps: rec.gps ?? null,
      status: this.computeStatus(rec, now),
      lastSeen: i.lastSeen ?? null,
      fuel,
      activeAlerts: counts ? { ...counts } : { critical: 0, warning: 0, info: 0 },
      cal,
      muted: this.isMuted(rec.imei),
      idleSince: Number.isFinite(st?.idleSince) ? st.idleSince : null,
      odometerKm: i.odometerKm ?? null,
    };
    const th = this.settingsFor(rec.imei).th;
    view.gpsFault = gpsFault(view, th, now); // { code, text } | null
    view.fuelSensor = fuelSensorState(view, th, now); // 'none' | 'fault' | 'ok' | 'nodata' | 'waiting'
    return view;
  }

  /** The fuel probe's last day of raw readings checked for a broken probe that still reads
   *  (meter.js probeFault). Cached per vehicle for 15-20 min: the list is drawn often. */
  probeFaultOf(rec, now = Date.now()) {
    const c = rec.probeCheck;
    if (c && now >= c.at && now - c.at < c.ttl) return c.res;
    let res = null;
    try {
      const rows = this.db.samplesRange(rec.imei, now - 24 * HOUR, now);
      res = probeFault({ rows, cal: this.vehicleCal(rec.imei), th: this.settingsFor(rec.imei).th });
    } catch (e) {
      log('error', `Fuel probe check of ${rec.imei} failed:`, e);
    }
    rec.probeCheck = { at: now, ttl: (15 + Math.random() * 5) * MIN, res };
    return res;
  }

  /** Sheets for the "Fleet status" Excel download: every vehicle's GPS tracker and fuel sensor state. */
  fleetStatusSheets(now = Date.now()) {
    return buildFleetStatusSheets({
      vehicles: [...this.recs.values()].map((r) => this.vehicleView(r, null, now)),
      now, tzOffsetMinutes: this.tzOffsetMin, timezone: this.cfg.timezone,
    });
  }

  vehiclesView(now = Date.now()) {
    const counts = this.db.activeCounts();
    return [...this.recs.values()]
      .map((r) => this.vehicleView(r, counts.get(r.imei), now))
      .sort((a, b) => a.shortName.localeCompare(b.shortName, 'mn') || a.imei.localeCompare(b.imei));
  }

  groups() {
    const s = new Set();
    for (const r of this.recs.values()) if (r.info.group) s.add(r.info.group);
    return [...s].sort((a, b) => a.localeCompare(b, 'mn'));
  }

  /** GET /api/vehicles/:imei/history */
  history(imei, hours) {
    const rec = this.recs.get(imei);
    if (!rec) throw new HttpError(404, 'Машин олдсонгүй');
    const h = clamp(num(hours) ?? 24, 1, 1464); // up to 61 days (raw messages are kept keepHours)
    const to = Date.now();
    const from = to - h * HOUR;
    const rows = this.db.samplesRange(imei, from, to);
    return {
      imei,
      from,
      to,
      samples: downsample(rows, 4000),
      levels: this.db.levelsRange(imei, from, to).map((r) => [r.t, round(r.mv)]),
      alerts: this.queryAlerts({ imei, since: from, limit: 2000 }),
      track: thinTrack(rows, 1500),
      stops: routeOf(rows).stops,
    };
  }

  /**
   * GET /api/tracks?hours=: where every truck went in the last hours (1..72), for the fleet map
   * trails. Each truck: its thinned path, the places it stood 20 min or more and the km driven.
   * Read from the local samples table, cached for 2 minutes per period.
   */
  tracks(hours, dayFrom = null) {
    const now = Date.now();
    // either the last `hours` (1..72) or one day from `dayFrom` (ms, local midnight from the page)
    const day = Number.isFinite(dayFrom) && dayFrom < now && dayFrom > now - 62 * 24 * HOUR ? Math.round(dayFrom) : null;
    const h = day === null ? clamp(num(hours) ?? 24, 1, 72) : 24;
    const key = day === null ? `h${h}` : `d${day}`;
    const hit = this._tracksCache?.get(key);
    if (hit && now - hit.at < 120e3) return hit.data;
    const from = day ?? now - h * HOUR;
    const to = day === null ? now : Math.min(day + 24 * HOUR, now);
    const tracks = [];
    for (const imei of this.recs.keys()) {
      const r = routeOf(this.db.samplesRange(imei, from, to), h > 24 ? 2000 : 1200);
      if (r.pts.length > 1 || r.stops.length) tracks.push({ imei, ...r });
    }
    const data = { from, to, hours: h, tracks };
    if (!this._tracksCache) this._tracksCache = new Map();
    if (this._tracksCache.size > 20) this._tracksCache.clear();
    this._tracksCache.set(key, { at: now, data });
    return data;
  }

  /**
   * GET /api/alerts/:id/evidence: what one printed evidence page shows for a theft alert (a
   * fuel drain or a receipt the tank does not account for): the alert, the fuel and activity
   * series around it, the track, the levels before and after, what the vehicle did while the
   * fuel went, and the fuel receipts of those days with how much of each reached the tank.
   * Other alerts work too (the page then simply has no before/after levels).
   */
  evidence(id, now = Date.now()) {
    const row = this.db.getAlert(id);
    if (!row) return null;
    const alert = this.alertView(row);
    const imei = row.imei ?? null;
    const rec = imei ? this.recs.get(imei) : null;
    const cal = imei ? this.vehicleCal(imei) : null;
    const th = imei ? this.settingsFor(imei).th : this.thresholds();
    const x = parseExtra(row.extra);
    const t = eventEnd(row, x);
    const t0 = Number.isFinite(row.from_t) && row.from_t < t ? row.from_t : t;
    // the chart: the event with a margin either side (more for long events, up to 12 h)
    const pad = clamp((t - t0) * 0.4, 3 * HOUR, 12 * HOUR);
    let from = t0 - pad;
    let to = Math.min(Math.max(now, t), t + pad);
    // ...and the meter readings the page quotes (a receipt with only its date can find its refuel
    // hours away from the alert): the chart must show the levels the facts give
    const meter = this.meterFor(row);
    const quoted = [meter?.before?.t, meter?.after?.t].filter(Number.isFinite);
    if (quoted.length) {
      from = Math.min(from, Math.min(...quoted) - HOUR);
      to = Math.max(to, Math.min(Math.max(...quoted) + HOUR, Math.max(now, t)));
    }
    const rows = imei ? this.db.samplesRange(imei, from, to) : [];
    const levels = imei ? this.db.levelsRange(imei, from, to).map((r) => [r.t, round(r.mv)]) : [];
    const L = (mv) => {
      const v = Number.isFinite(mv) && cal ? this.litersAt(mv, cal) : null;
      return Number.isFinite(v) ? round(v, 1) : null;
    };

    // fuel before / after and how much went
    let before = null;
    let after = null;
    let lostL = null;
    if (row.type === 'fuel_drain' || row.type === 'refuel') {
      const fromMv = num(x.fromMv);
      const toMv = num(x.toMv) ?? (fromMv !== null && num(row.amount_mv) !== null ? fromMv + (row.type === 'refuel' ? 1 : -1) * row.amount_mv : null);
      before = fromMv === null ? null : { t: t0, mv: round(fromMv), liters: L(fromMv) };
      after = toMv === null ? null : { t, mv: round(toMv), liters: L(toMv) };
      lostL = alert.amountL;
    } else if (row.type === 'receipt_mismatch') {
      lostL = alert.receipt.missing;
    }
    // what the fuel meter itself shows: its readings are the levels before / after (none where it
    // has no settled standing reading: never the detector's averaged levels), and only a loss it
    // confirms has litres (a refuel, a dip that came back or a sensor fault has none)
    if (meter) {
      const lv = (m) => (m ? { t: m.t, mv: m.mv, liters: meter.unit === 'L' ? m.v : L(m.mv), ...(m.moving ? { moving: true } : {}) } : null);
      before = lv(meter.before);
      after = lv(meter.after);
      lostL = CONFIRMS.has(meter.verdict) && meter.unit === 'L' && Number.isFinite(meter.lost) ? meter.lost : null;
    }

    // what the vehicle did from the start of the event to its detection
    const during = rows.filter((s) => s.t >= t0 && s.t <= t);
    const powerCut = num(th.powerCutMv) ?? 5000;
    const GAP = 15 * MIN; // longer silences are counted as "no data", not as any state
    let powerOffMs = 0;
    let engineOnMs = 0;
    let movingMs = 0;
    let noDataMs = 0;
    let maxSpeed = 0;
    for (let i = 0; i < during.length; i++) {
      const s = during[i];
      maxSpeed = Math.max(maxSpeed, s.spd ?? 0);
      if (i === 0) continue;
      const p = during[i - 1];
      const dt = s.t - p.t;
      if (dt > GAP) { noDataMs += dt; continue; }
      if (p.pwr !== null && p.pwr < powerCut) powerOffMs += dt;
      if (p.ign === 1) engineOnMs += dt;
      if ((p.spd ?? 0) >= 3) movingMs += dt;
    }
    if (during.length && t0 < t) noDataMs += Math.max(0, during[0].t - t0 - GAP) + Math.max(0, t - during[during.length - 1].t - GAP);
    // where it happened: the middle of the positions while standing still, else the alert's own
    const still = during.filter((s) => (s.spd ?? 0) < 3 && validPos(s.lat, s.lng));
    let place = null;
    if (still.length) {
      const mid = (k) => still.map((s) => s[k]).sort((a, b) => a - b)[Math.floor(still.length / 2)];
      place = { lat: mid('lat'), lng: mid('lng'), source: 'stop' };
    } else if (validPos(row.lat, row.lng)) place = { lat: row.lat, lng: row.lng, source: 'alert' };

    // fuel receipts of the days around it (the receipt itself for a receipt mismatch)
    const day = (ms) => new Date(ms + this.tzOffsetMin * MIN).toISOString().slice(0, 10);
    const dFrom = day(t0 - 2 * 24 * HOUR);
    const dTo = day(t + 24 * HOUR);
    const receipts = imei ? this.receiptResultsCached(now)
      .filter((r) => r.imei === imei && (r.id === x.receiptId || ((r.dateTo || r.date) >= dFrom && r.date <= dTo)))
      .map((r) => ({
        id: r.id, date: r.date, dateTo: r.dateTo ?? null, time: r.time ?? null, litres: r.litres, station: r.station ?? '',
        source: r.source ?? 'excel', status: r.status, refuel: r.refuel, missing: r.missing, room: r.room, nofit: !!r.nofit,
        main: r.id === x.receiptId,
      }))
      .sort((a, b) => (b.main - a.main) || a.date.localeCompare(b.date) || (a.time || '').localeCompare(b.time || '')) : [];

    return {
      alert,
      vehicle: {
        imei,
        name: rec?.v.name ?? row.name ?? imei,
        shortName: shortName(rec?.v.name ?? row.name ?? imei ?? ''),
        plate: rec?.info.plate ?? null,
        group: rec?.info.group ?? null,
        hasFuel: rec ? rec.v.hasFuel : true,
        tankLiters: cal?.tankLiters ?? null,
      },
      cal,
      th: { sensorMinValidMv: th.sensorMinValidMv, powerCutMv: th.powerCutMv, overspeedKmh: th.overspeedKmh },
      from,
      to,
      eventFrom: t0,
      eventTo: t,
      samples: downsample(rows, 1600),
      levels,
      track: thinTrack(rows, 800),
      alerts: imei ? this.queryAlerts({ imei, since: from, until: to, limit: 500 }) : [alert],
      before,
      after,
      lostL,
      meter,
      receipt: row.type === 'receipt_mismatch' ? { ...receiptOf(row.extra), room: num(x.roomL) } : null,
      activity: during.length ? { samples: during.length, powerOffMs, engineOnMs, movingMs, noDataMs, maxSpeed: round(maxSpeed), distanceKm: round(gpsDistance(during) / 1000, 1) } : null,
      place,
      dataKept: rows.length > 0,
      keepHours: this.cfg.keepHours,
      receipts,
      timezone: this.cfg.timezone,
      tzOffsetMinutes: this.tzOffsetMin,
      generatedAt: now,
    };
  }

  /**
   * The fuel meter's own word on a theft alert (meter.js): did the raw readings, taken while the
   * vehicle stood still, really fall (or, for a receipt, rise by less than the receipt)? null for
   * other alert types.
   */
  meterFor(row) {
    if (!row?.imei || !(row.type === 'fuel_drain' || row.type === 'receipt_mismatch')) return null;
    const x = parseExtra(row.extra);
    const cal = this.vehicleCal(row.imei);
    const th = this.settingsFor(row.imei).th;
    const t = eventEnd(row, x);
    const t0 = Number.isFinite(row.from_t) && row.from_t < t ? row.from_t : t;
    if (row.type === 'receipt_mismatch') {
      const r = this.receiptsStored().find((rc) => rc.id === x.receiptId);
      const refuelSeen = Number.isFinite(row.from_t);
      const dayOnly = !refuelSeen && !r?.time;
      const rows = this.db.samplesRange(row.imei, t0 - 7 * HOUR, t + (dayOnly ? 31 : 7) * HOUR);
      return meterCheck({ kind: 'receipt', rows, t0, t, receiptL: num(x.receiptL), missingL: num(x.missingL), refuelSeen, dayOnly, cal, th });
    }
    const kind = /between stops/i.test(row.title || '') ? 'trip' : 'parked';
    const rows = this.db.samplesRange(row.imei, t0 - 7 * HOUR, t + 25 * HOUR);
    const amountL = this.amountLitres(row.type, row.amount_mv, row.extra, cal);
    return meterCheck({ kind, rows, t0, t, amountL, amountMv: num(row.amount_mv), fromMv: num(x.fromMv), toMv: num(x.toMv), cal, th });
  }

  /** The meter check of each theft alert in a list (the Evidence view's list), in place. */
  withMeter(alerts) {
    for (const a of alerts) {
      if (a.type !== 'fuel_drain' && a.type !== 'receipt_mismatch') continue;
      try {
        const m = this.meterFor(this.db.getAlert(a.id));
        a.meter = m && { verdict: m.verdict, unit: m.unit, lost: m.lost ?? null, before: m.before?.v ?? null, after: m.after?.v ?? null };
      } catch (e) {
        log('error', `Meter check of alert ${a.id} failed:`, e);
      }
    }
    return alerts;
  }

  /**
   * The officer's verdict on fuel-drop alerts (officer.js), at most once an hour: settled drops of
   * the last 3 days (not pending, not ongoing, not a dip that came back, at least 3 h old) that
   * nobody has marked and the officer has not judged yet. The first run also re-asks the
   * Автомат шалгалт cases and drops of the last 14 days that only got an opinion without a verdict.
   * Returns the number of alerts queued, or null when it was not due.
   */
  runOfficerSweep(now = Date.now()) {
    if (!(officerOn() || this.secondOpinionFn) || !this.historyReady) return null;
    if (this.officerSweepAt && now - this.officerSweepAt < HOUR) return null;
    this.officerSweepAt = now;
    this.auditFalseAlarms(now);
    const backfillKey = `${AUTOCHECK_KEY}:officer:verdict-backfill`;
    const backfill = !this.db.getSetting(backfillKey, false);
    if (backfill) this.db.setSetting(backfillKey, true);
    const types = backfill ? ['fuel_drain', 'auto_check'] : ['fuel_drain'];
    const ids = [];
    for (const row of this.db.queryAlerts({ types, since: now - (backfill ? 14 : 3) * DAY, limit: 1000 })) {
      if (row.verdict || this.officerAsked?.has(row.id)) continue;
      const x = parseExtra(row.extra) || {};
      if (x.officer && x.officer.verdict !== undefined) continue; // judged already
      if (row.type === 'fuel_drain' && (isPendingDrain(row) || row.ongoing || row.severity === 'info' || row.t > now - 3 * HOUR)) continue;
      ids.push(row.id);
    }
    // receipts the tank does not account for (2026-12-14: they never got an opinion): those of the
    // last RECEIPT_OPINION_DAYS days, also late imports dated in the past
    for (const row of this.db.queryAlerts({ types: ['receipt_mismatch'], since: now - RECEIPT_OPINION_DAYS * DAY, limit: 1000 })) {
      if (row.verdict || row.severity === 'info' || this.officerAsked?.has(row.id) || ids.includes(row.id)) continue;
      const x = parseExtra(row.extra) || {};
      if (x.officer) continue; // judged already
      ids.push(row.id);
    }
    if (ids.length) {
      this.officerChain = (this.officerChain || Promise.resolve())
        .then(() => this.secondOpinions(ids))
        .catch((e) => log('error', 'Second opinion failed:', e));
    }
    return ids.length;
  }

  /** How the company's people judged earlier fuel alerts (for the officer): up to 30 of the last
   *  60 days with a person's verdict, this truck's first, as [truck, alert, verdict, note]. */
  officerExamples(imei, now = Date.now()) {
    const label = { confirmed: 'Хулгай батлагдсан', false_alarm: 'Худал дохио', moved: 'Шилжүүлсэн (литр тооцоонд үлдэнэ, хулгай биш гэж нотлогдоогүй)' };
    // a false alarm teaches only with a reason (sensor fault, level came back, normal burn): the
    // unexplained ones taught it that fuel handed to another truck is normal
    const rows = this.db.queryAlerts({ types: ['fuel_drain', 'auto_check'], since: now - 60 * DAY, limit: 1000 })
      .filter((r) => label[r.verdict] && r.reviewed_by !== 'officer' && (r.verdict !== 'false_alarm' || parseExtra(r.extra)?.faReason));
    rows.sort((a, b) => (b.imei === imei) - (a.imei === imei) || b.t - a.t);
    return rows.slice(0, 30).map((r) => [
      this.recs.get(r.imei)?.v.name ?? r.imei,
      `${mnTitle(r.title)}. ${withoutOpinion(mnDetail(r.detail))}`.slice(0, 300),
      r.verdict === 'false_alarm' ? `${label.false_alarm}: ${FA_REASONS[parseExtra(r.extra)?.faReason] ?? ''}` : label[r.verdict],
      r.note || '',
    ]);
  }

  /**
   * Автомат шалгалт (autocheck.js). Each day D is judged twice: a first look just after 01:00 on
   * D+1, and the final one once D+1 09:00 is past, when the readings reach 7 h into D+1 (a night
   * silence 23:00 - 06:00 has ended and the level after it is known). The final runs go from the
   * day after the last final one up to the newest ready day, at most AUTOCHECK_CATCHUP_DAYS, so
   * days missed while the program was down are judged too. Case keys are stable (rule:fromT): a
   * day judged again never doubles a case, and a person's verdict is never touched. Returns the
   * number of new cases, or null when nothing was due.
   */
  runAutoCheckIfDue(now = Date.now()) {
    if (!this.historyReady) return null;
    this.auditFalseAlarms(now);
    // once, after the second opinion is switched on: the open cases of the last 7 days get one too
    if ((officerOn() || this.secondOpinionFn) && !this.db.getSetting(`${AUTOCHECK_KEY}:officer:backfill`, false)) {
      this.db.setSetting(`${AUTOCHECK_KEY}:officer:backfill`, true);
      const keys = this.queryAlerts({ types: ['auto_check'], since: now - 8 * DAY, limit: 200 })
        .filter((a) => a.verdict === 'unchecked').map((a) => a.key).filter(Boolean);
      if (keys.length) this.officerChain = (this.officerChain || Promise.resolve()).then(() => this.secondOpinions(keys)).catch((e) => log('error', 'Second opinion failed:', e));
    }
    const days = autoCheckDays({
      now, tzOffsetMin: this.tzOffsetMin,
      lastRun: this.db.getSetting(AUTOCHECK_KEY, null),
      lastFinal: this.db.getSetting(`${AUTOCHECK_KEY}:final`, null),
    });
    if (!days.length) return null;
    let n = 0;
    for (const { day, final } of days) {
      try {
        n += this.runAutoCheck(day, now);
      } catch (e) {
        log('error', `Automatic check of ${day} failed:`, e);
      }
      // marked done even when it failed (as before): a broken day must not block the next ones
      if (!(this.db.getSetting(AUTOCHECK_KEY, null) >= day)) this.db.setSetting(AUTOCHECK_KEY, day);
      if (final) this.db.setSetting(`${AUTOCHECK_KEY}:final`, day);
    }
    return n;
  }

  runAutoCheck(day, now = Date.now()) {
    const dayStart = Date.parse(`${day}T00:00:00Z`) - this.tzOffsetMin * MIN;
    const dayEnd = dayStart + DAY;
    const cases = [];
    const receipts = this.receiptResultsCached(now);
    // the day's drains and refuels of all trucks (also for 11 and 21)
    const dayAlerts = this.queryAlerts({ types: ['fuel_drain', 'refuel'], since: dayStart - 7 * HOUR, until: dayEnd + 7 * HOUR, limit: 5000 })
      .filter((a) => a.verdict !== 'false_alarm' && !(a.type === 'fuel_drain' && a.severity === 'info'));
    for (const rec of this.recs.values()) {
      if (!rec.v.hasFuel) continue;
      const imei = rec.imei;
      const cal = this.vehicleCal(imei);
      const th = this.settingsFor(imei).th;
      const rows = this.db.samplesRange(imei, dayStart - 7 * HOUR, dayEnd + 7 * HOUR);
      const dayRows = rows.filter((s) => s.t >= dayStart && s.t < dayEnd);
      const mine = dayAlerts.filter((a) => a.imei === imei);
      const before = cases.length;
      const add = (c) => cases.push({ ...c, imei });
      // the truck's own norm, from its clean past days (seeded once from the 30 days before)
      const nKey = `${AUTOCHECK_KEY}:norm:${imei}`;
      let normDays = (this.db.getSetting(nKey, null) || null);
      if (!normDays) normDays = this.seedNormDays(imei, dayStart, cal, th);
      normDays = normDays.filter((d) => d.day < day).slice(-NORM_KEEP_DAYS);
      const norm = fitNorm(normDays);
      // 13: lower level after a GPS gap (not where the live detector already raised a drain)
      for (const c of gapCases({ rows, from: dayStart, to: dayEnd, cal, th, norm })) {
        if (!mine.some((a) => a.type === 'fuel_drain' && (a.fromT ?? a.t) <= c.t && a.t >= c.fromT)) add(c);
      }
      // 1: receipt bigger than the tank's free room
      for (const c of roomCases({ receipts: receipts.filter((r) => r.imei === imei && r.date === day), tankLiters: cal?.capacityLiters ?? cal?.tankLiters })) add({ ...c, t: c.t ?? dayStart + 12 * HOUR });
      // 15: sensor dead for days (each day's state kept, so the streak is known)
      const sKey = `${AUTOCHECK_KEY}:sensor:${imei}`;
      const hist = (this.db.getSetting(sKey, []) || []).filter((d) => d.day < day).slice(-59);
      hist.push({ day, ...sensorDay({ rows: dayRows, th, cal }) });
      this.db.setSetting(sKey, hist);
      const sc = sensorCase({ days: hist, receipts: receipts.filter((r) => r.imei === imei), norm, tankLiters: cal?.tankLiters ?? null });
      if (sc) add({ ...sc, t: dayEnd - 1 });
      // 25: tracker silent at night, tank lower each morning (each night kept, 7 days)
      const ngKey = `${AUTOCHECK_KEY}:nightly:${imei}`;
      const nights = (this.db.getSetting(ngKey, []) || []).filter((d) => d && d.day < day).slice(-6);
      const ns = nightSilence({ rows, dayStart, day, cal, th });
      nights.push(ns || { day, gapH: 0, lostL: null });
      this.db.setSetting(ngKey, nights);
      const nc = nightlyCase({ nights, day });
      if (nc) add({ ...nc, t: Math.min(dayEnd + 6 * HOUR, now) });
      // 9: the day's balance (not on a dead-sensor day: 15 covers it)
      if (!hist[hist.length - 1].bad) {
        const fills = (a, b) => mine.filter((x) => x.type === 'refuel' && x.amountL > 0 && x.t >= a && x.t <= b).reduce((s, x) => s + x.amountL, 0);
        const bal = dayBalance({ rows, dayStart, cal, th, refuelsL: fills });
        const bc = balanceCase({ bal, norm, tolL: (cal?.tankLiters || 0) * 0.05 });
        if (bc) add(bc);
        // a day joins the norm only when nothing was wrong with it: no case of any rule and no
        // fuel drop that day (a slow siphon must not teach the truck a higher norm)
        const clean = cases.length === before && !mine.some((a) => a.type === 'fuel_drain' && a.t >= dayStart && a.t < dayEnd);
        if (bal && clean && bal.used >= 0) normDays.push({ day, km: bal.km, idleH: bal.idleH, used: bal.used });
      }
      this.db.setSetting(nKey, normDays.slice(-NORM_KEEP_DAYS));
    }
    // 11: fuel moved to another truck; 21: a drop soon after a refuel
    for (const c of [...transferCases(dayAlerts), ...afterfillCases(dayAlerts)]) {
      if ((c.fromT ?? c.t) >= dayStart && (c.fromT ?? c.t) < dayEnd) cases.push(c);
    }
    let raised = 0;
    const fresh = [];
    for (const c of cases) {
      const rec = this.recs.get(c.imei);
      const key = `${c.imei}:auto_check:${c.key ?? `${c.rule}:${c.fromT ?? c.t}`}`;
      const exists = this.db.alertIdByKey(key);
      if (exists) {
        // a sensor streak goes on, or the day is judged again with the next morning's readings:
        // the same case, its text brought up to date. A case a person has judged stays as they
        // saw it; everything else kept in extra (the false-alarm reason and its first person,
        // the officer's opinion) is kept.
        const row = this.db.getAlert(exists);
        if (row?.verdict && row.reviewed_by !== 'officer') continue;
        const old = parseExtra(row?.extra) || {};
        this.db.updateAlert(exists, {
          detail: `${c.detail}${opinionText(old.officer)}`,
          extra: JSON.stringify({ ...old, rule: c.rule, lostL: c.lostL ?? null, facts: c.facts ?? null, day }),
        });
        continue;
      }
      this.raiseAlert({
        key, imei: c.imei, name: rec?.v.name ?? c.imei, type: 'auto_check', severity: c.severity, t: Math.min(c.t ?? dayEnd - 1, now), fromT: c.fromT ?? null,
        lat: c.lat ?? null, lng: c.lng ?? null, title: c.title, detail: c.detail, rule: c.rule, lostL: c.lostL ?? null, facts: c.facts ?? null, day,
      }, 'live');
      raised++;
      fresh.push(key);
    }
    log('info', `Automatic check of ${day}: ${cases.length} cases (${raised} new)`);
    if (fresh.length && (officerOn() || this.secondOpinionFn)) {
      this.officerChain = (this.officerChain || Promise.resolve())
        .then(() => this.secondOpinions(fresh))
        .catch((e) => log('error', 'Second opinion failed:', e));
    }
    return raised;
  }

  /** Хоёр дахь дүгнэлт (officer.js) on Автомат шалгалт cases and fuel drops (alert keys or
   *  ids), one at a time, within the month's cap. It adds a line to the case's text, keeps the
   *  answer in extra.officer and, when the officer is sure enough and nobody has marked the alert
   *  yet, saves its verdict and note as the officer's (a person's click replaces it). */
  async secondOpinions(keys) {
    this.officerAsked ??= new Set();
    for (const key of keys) {
      const id = typeof key === 'number' ? key : this.db.alertIdByKey(key);
      const row = id && this.db.getAlert(id);
      if (!row) continue;
      const x = parseExtra(row.extra) || {};
      if ((x.officer && x.officer.verdict !== undefined) || this.officerAsked.has(id)) continue;
      if (x.officer && row.verdict) continue; // an older opinion and a person's verdict: nothing to add
      const month = new Date(Date.now() + this.tzOffsetMin * MIN).toISOString().slice(0, 7);
      const cKey = `${AUTOCHECK_KEY}:officer:${month}`;
      const used = Number(this.db.getSetting(cKey, 0)) || 0;
      if (used >= OFFICER_MONTHLY_MAX) {
        log('warn', `Second opinion skipped: ${used} this month, the cap is ${OFFICER_MONTHLY_MAX}`);
        return;
      }
      this.db.setSetting(cKey, used + 1);
      this.officerAsked.add(id); // asked once per alert (until a restart), even if the call fails
      const imei = row.imei;
      const cal = this.vehicleCal(imei);
      // a receipt: the whole day around it (a receipt with no refuel is dated at the start of its day)
      const isReceipt = row.type === 'receipt_mismatch';
      const from = (row.from_t ?? row.fromT ?? row.t) - (isReceipt ? 24 : 12) * HOUR;
      const to = row.t + (isReceipt ? 36 : 6) * HOUR;
      const rows = this.db.samplesRange(imei, from, to);
      const days = new Set([from, row.t, to].map((t) => new Date(t + this.tzOffsetMin * MIN).toISOString().slice(0, 10)));
      const receipts = this.receiptResultsCached().filter((r) => r.imei === imei && days.has(r.date))
        .map((r) => ({ date: r.date, time: r.time ?? null, litres: r.litres, status: r.status ?? null, room: r.room ?? null }));
      // a fuel drop: what the meter check says, and the litres it confirms
      let meter = null;
      if (row.type === 'fuel_drain') {
        try {
          const m = this.meterFor(row);
          meter = m && { verdict: m.verdict, unit: m.unit, lost: m.lost ?? null, before: m.before?.v ?? null, after: m.after?.v ?? null };
        } catch (e) {
          log('error', `Meter check of alert ${id} failed:`, e);
        }
      }
      const lostL = row.type === 'fuel_drain'
        ? (meter && CONFIRMS.has(meter.verdict) && meter.unit === 'L' && Number.isFinite(meter.lost) ? meter.lost : null)
        : isReceipt ? (num(x.missingL) ?? num(x.receiptL) ?? null)
        : x.lostL ?? null;
      const o = await (this.secondOpinionFn || secondOpinion)({
        name: this.recs.get(imei)?.v.name ?? imei, title: mnTitle(row.title), detail: withoutOpinion(mnDetail(row.detail)), rule: x.rule ?? row.type, lostL,
        facts: x.facts ?? null, norm: x.facts?.norm ?? null, receipts, meter, examples: this.officerExamples(imei),
        line: meterLine(rows, (mv) => litersAt(mv, cal), this.tzOffsetMin),
      });
      if (!o || o.error) {
        if (o?.error) log('warn', `Second opinion on alert ${id} failed: ${o.error}`);
        continue;
      }
      const now = this.db.getAlert(id);
      if (!now) continue;
      this.db.updateAlert(id, { detail: `${withoutOpinion(now.detail)}${opinionText(o)}`, extra: JSON.stringify({ ...(parseExtra(now.extra) || {}), officer: o }) });
      // the officer's verdict: only when it is sure enough, and only on an alert nobody has marked
      let marked = '';
      // it never clears what the meter shows: a false alarm only where the meter itself says no
      // fuel was lost (a refuel, a dip that came back, no fall, a sensor fault)
      // a receipt short: the officer may confirm it, never clear it (a wrong date or plate is for a
      // person to find with the station's slip)
      const mayClear = row.type === 'fuel_drain' ? !!meter && METER_NO_LOSS.has(meter.verdict) : isReceipt ? false : !(Number(x.lostL) > 0);
      if ((o.verdict === 'confirmed' || (o.verdict === 'false_alarm' && mayClear)) && o.confidence >= OFFICER_VERDICT_MIN) {
        const cur = this.db.getAlert(id);
        if (cur && !cur.verdict) {
          this.db.setReview(id, o.verdict, cur.note || o.note || null, Date.now(), 'officer');
          this.summaryCache.clear();
          if (LEDGER_TYPES.includes(cur.type)) this.ledger?.touch('review');
          marked = `, marked ${o.verdict}`;
        }
      }
      this.alertsChangedForSummary();
      this.hub?.broadcast('alert', this.alertView(this.db.getAlert(id)));
      log('info', `Second opinion on ${row.title} (${imei}): ${o.label}, ${o.confidence} %${marked}`);
    }
  }

  /** A truck's clean days for its norm, worked out from the 30 days before `before` (the first
   *  night after this check came in; later nights add one day each). Days with a dead sensor or
   *  a balance beyond the fixed burn ceiling are left out. */
  seedNormDays(imei, before, cal, th) {
    const out = [];
    const refuels = this.queryAlerts({ types: ['refuel'], imei, since: before - 31 * DAY, until: before, limit: 5000 })
      .filter((a) => a.verdict !== 'false_alarm' && a.amountL > 0);
    // days with a fuel drop or a case (whatever its mark) stay out of the norm
    const marked = this.queryAlerts({ types: ['fuel_drain', 'auto_check'], imei, since: before - 31 * DAY, until: before, limit: 5000 })
      .filter((a) => !(a.type === 'fuel_drain' && a.severity === 'info'));
    for (let k = 30; k >= 1; k--) {
      const ds = before - k * DAY;
      if (marked.some((a) => a.t >= ds && a.t < ds + DAY)) continue;
      const rows = this.db.samplesRange(imei, ds - 7 * HOUR, ds + DAY + 7 * HOUR);
      if (rows.length < 20) continue;
      if (sensorDay({ rows: rows.filter((s) => s.t >= ds && s.t < ds + DAY), th }).bad) continue;
      const fills = (a, b) => refuels.filter((x) => x.t >= a && x.t <= b).reduce((s, x) => s + x.amountL, 0);
      const bal = dayBalance({ rows, dayStart: ds, cal, th, refuelsL: fills });
      if (!bal || bal.used < 0 || balanceCase({ bal })) continue;
      out.push({ day: new Date(ds + this.tzOffsetMin * MIN).toISOString().slice(0, 10), km: bal.km, idleH: bal.idleH, used: bal.used });
    }
    log('info', `Fuel norm for ${imei}: ${out.length} clean days found in the 30 days before (${out.length >= NORM_MIN_DAYS ? 'norm in use' : 'too few yet'})`);
    return out;
  }

  /** receiptResults, reused for 30 s (an evidence pack asks for it once per page) unless the
   *  receipts or the refuels changed in between (checkReceipts / deleteReceipt clear it). */
  receiptResultsCached(now = Date.now()) {
    const c = this.rcCache;
    if (c && now - c.at < 30e3 && now >= c.at) return c.list;
    const list = this.receiptResults(now);
    this.rcCache = { at: now, list };
    return list;
  }

  /** A new or changed alert (they come in all the time): the 24-hour report is worked out
   *  again on the next visit, a longer one (several seconds of work over a month of tracker
   *  messages) is kept until SUMMARY_LONG_TTL; the owner's own changes still clear them all. */
  alertsChangedForSummary() {
    for (const h of this.summaryCache.keys()) if (h <= 24) this.summaryCache.delete(h);
  }

  /**
   * GET /api/summary
   * distanceKm  - sum of odometer (io16) increases between consecutive messages, ignoring
   *               jumps faster than ~250 km/h; GPS (haversine) distance while moving if no odometer.
   * engineHours - time between consecutive messages (gaps > 5 min ignored) while the engine ran:
   *               moving, or stopped with ignition on and the voltage at charging level (the same
   *               rule as the detector; ignition alone is stuck at 1 on many trackers).
   * fuelUsedMv  - fuel balance over the trusted (parked, settled) levels, starting from the last
   *               trusted level before the period: level decreases of more than 50 mV, plus the
   *               consumption hidden behind a refuel between two trusted levels (earlier level +
   *               refuel - later level), minus fuel_drain amounts inside that span (theft is not
   *               usage). While the vehicle stands still (no driving, < 15 min engine) only the net
   *               change counts, so sensor wander on a parked truck is not "used". null when it
   *               cannot be known (dead sensor, or the vehicle moved without two trusted levels).
   * refuelMv / drainMv - sums of refuel / fuel_drain alert amounts in the period, counted exactly
   *               as in the Excel fuel ledger (ledgerEntry): drains marked "false alarm" and
   *               cancelled drains (level came back) are left out, unless the owner confirmed one.
   *               refuelL / drainL are the per-alert litres (tank table) summed, and
   *               alerts.fuel_drain is the number of counted drains.
   */
  summary(hours, { fresh = false } = {}) {
    const h = clamp(num(hours) ?? 24, 1, 24 * 90);
    const cached = this.summaryCache.get(h);
    if (!fresh && cached && Date.now() - cached.at < (h <= 24 ? 60e3 : SUMMARY_LONG_TTL) && Date.now() >= cached.at) return cached.data;
    const to = Date.now();
    const from = to - h * HOUR;
    const sums = new Map();
    for (const r of this.db.alertSums(from, to)) {
      let s = sums.get(r.imei);
      if (!s) sums.set(r.imei, (s = { alerts: {} }));
      s.alerts[r.type] = r.n;
    }
    const levels = groupBy(this.db.levelsAll(from, to));
    const fuelRows = this.db.fuelEvents(from, to);
    // refuels / thefts as the Excel fuel ledger counts them
    const ledgerRows = groupBy(fuelRows);
    // fuel balance: measured amounts; a drain the owner called a false alarm is not "not usage"
    const fuelEvents = groupBy(fuelRows.filter((e) => e.amount_mv !== null && !(e.type === 'fuel_drain' && e.verdict === 'false_alarm')));
    const out = [];
    for (const rec of this.recs.values()) {
      const stRunV = this.detState(rec)?.runV;
      const runV = Number.isFinite(stRunV) ? stRunV - 1000 : Infinity;
      const thr24 = Math.min(26400, runV);
      const thr12 = Math.min(13300, runV);
      // one read of the tracker messages covers the period and the fuel balance span
      // (which may start at the last trusted level before the period)
      const fuelOn = rec.v.hasFuel && this.detState(rec)?.sensorOk !== false;
      const pts = fuelOn ? (levels.get(rec.imei) || []).map((r) => ({ t: r.t, mv: r.mv })) : [];
      if (fuelOn) {
        const before = this.db.lastLevelBefore(rec.imei, from);
        if (before && from - before.t < 48 * HOUR) pts.unshift({ t: before.t, mv: before.mv });
      }
      const rows = this.db.samplesRange(rec.imei, pts.length >= 2 ? Math.min(from, pts[0].t) : from, to);
      const period = pts.length >= 2 && pts[0].t < from ? sliceByTime(rows, from, to) : rows;
      const m = motionStatsOf(period, thr24, thr12);
      let distanceM = 0;
      if (m) distanceM = m.odo_pairs > 0 ? m.odo_m : gpsDistance(period);
      const s = sums.get(rec.imei) || { alerts: {} };
      const cal = this.vehicleCal(rec.imei);
      const span = Math.abs(cal.fullMv - cal.emptyMv) || 1;
      const toL = (mv) => (mv !== null && cal.tankLiters ? round((mv / span) * cal.tankLiters, 1) : null);
      let used = null;
      let fuelKm = null; // distance driven between the first and last trusted level used
      if (fuelOn) {
        const litres = cal.tankLiters ? (mv) => this.litersAt(mv, cal) : null;
        const drainL = (e) => this.amountLitres(e.type, e.amount_mv, e.extra, cal);
        if (pts.length >= 2) {
          const spanRows = sliceByTime(rows, pts[0].t, pts[pts.length - 1].t);
          const idx = motionIndex(spanRows, thr24, thr12);
          used = fuelBalance(pts, fuelEvents.get(rec.imei) || [], litres, drainL, (a, b) => idx.parked(a.t, b.t));
          fuelKm = round(rowsDistance(spanRows) / 1000, 1);
        }
        else if (distanceM < 1000 && (m?.engine_ms || 0) < 0.25 * HOUR) used = { mv: 0, l: litres ? 0 : null };
      }
      // refuels / suspected thefts: counted and sized exactly as in the Excel fuel ledger
      // (per-alert litres from the tank table, as the alert texts quote them)
      const f = { refuelMv: 0, refuelL: 0, drainMv: 0, drainL: 0, drains: 0 };
      for (const e of ledgerRows.get(rec.imei) || []) {
        const x = ledgerEntry(e);
        if (!x.counted) continue;
        const L = cal.tankLiters && x.mv !== null ? this.fuelEventLitres(e, x.mv, cal) ?? 0 : 0;
        if (e.type === 'refuel') {
          f.refuelMv += x.mv ?? 0;
          f.refuelL += L;
        } else {
          f.drains++;
          f.drainMv += x.mv ?? 0;
          f.drainL += L;
        }
      }
      const alerts = { ...s.alerts };
      if (f.drains) alerts.fuel_drain = f.drains;
      else delete alerts.fuel_drain;
      out.push({
        imei: rec.imei,
        name: rec.v.name,
        shortName: shortName(rec.v.name),
        group: rec.info.group ?? null,
        hasFuel: rec.v.hasFuel,
        distanceKm: round(distanceM / 1000, 1),
        engineHours: round((m?.engine_ms || 0) / HOUR, 2),
        maxSpeed: m?.max_spd ?? null,
        fuelUsedMv: used === null ? null : round(used.mv),
        fuelUsedL: used === null ? null : used.l !== null ? round(used.l, 1) : toL(used.mv),
        fuelKm, // km covered by the fuel-used figure (for litres per 100 km)
        refuelMv: round(f.refuelMv),
        refuelL: cal.tankLiters ? round(f.refuelL, 1) : null,
        drainMv: round(f.drainMv),
        drainL: cal.tankLiters ? round(f.drainL, 1) : null,
        alerts,
      });
    }
    out.sort((a, b) => a.shortName.localeCompare(b.shortName, 'mn') || a.imei.localeCompare(b.imei));
    this.summaryCache.set(h, { at: Date.now(), data: out });
    return out;
  }
}

// =============================================================================
// helpers
// =============================================================================
function groupBy(rows, key = 'imei') {
  const m = new Map();
  for (const r of rows) {
    let l = m.get(r[key]);
    if (!l) m.set(r[key], (l = []));
    l.push(r);
  }
  return m;
}

/**
 * Fuel used between the first and last trusted level of `pts` ([{t, mv}] in time order).
 * Falls of the level by more than a 50 mV deadband count as use (rises above it restart the
 * count). While the vehicle stood still (`parked(a, b)`: no driving, under 15 min of engine)
 * nothing is burnt, so such spans count nothing: a parked level wandering up and down is
 * sensor noise, and a real parked loss is a fuel drain, not use (drains inside those spans are
 * therefore not subtracted either). When a refuel started between two trusted levels, the
 * level just before it is taken as (later level - refuel amount), so the fuel burnt on the way
 * to the pump is counted too. fuel_drain amounts found between stops are subtracted.
 * `litres(mv)` (optional) converts levels with the tank table so litres follow the tank's shape.
 */
function fuelBalance(allPts, events, litres, drainLitres, parked = () => false) {
  const DEADBAND = 50;
  const start = (e) => e.from_t ?? e.t;
  // keep only the ends of each run of parked levels
  const pts = [allPts[0]];
  for (let i = 1; i < allPts.length - 1; i++) {
    if (parked(allPts[i - 1], allPts[i]) && parked(allPts[i], allPts[i + 1])) continue;
    pts.push(allPts[i]);
  }
  if (allPts.length > 1) pts.push(allPts[allPts.length - 1]);
  const refuels = events.filter((e) => e.type === 'refuel' && start(e) >= pts[0].t).sort((a, b) => start(a) - start(b));
  let mv = 0;
  let l = litres ? 0 : null;
  const use = (a, b) => {
    mv += a - b;
    if (litres) l += litres(a) - litres(b);
  };
  const still = []; // [from, to] spans where the vehicle stood still
  let ref = pts[0].mv;
  let j = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    let refuel = 0;
    while (j < refuels.length && start(refuels[j]) < b.t) {
      if (start(refuels[j]) >= a.t) refuel += refuels[j].amount_mv;
      j++;
    }
    if (parked(a, b)) {
      still.push([a.t, b.t]);
      ref = b.mv; // the level it drives off with
    } else if (refuel > 0) {
      const pre = b.mv - refuel;
      if (ref - pre > DEADBAND) use(ref, pre);
      ref = b.mv;
    } else if (b.mv < ref - DEADBAND) {
      use(ref, b.mv);
      ref = b.mv;
    } else if (b.mv > ref + DEADBAND) {
      ref = b.mv; // refuel (or a real rise) without an alert: start counting from the new level
    }
  }
  const t0 = pts[0].t;
  const t1 = pts[pts.length - 1].t;
  for (const e of events) {
    if (e.type !== 'fuel_drain' || start(e) < t0 || e.t > t1) continue;
    // lost while standing still (in-stop drain): that drop was not counted as use either;
    // losses judged between stops (trip / drive-out) start at a stop's last level and count
    if (still.some(([a, b]) => start(e) >= a && start(e) < b && e.t <= b + 5 * MIN)) continue;
    mv -= e.amount_mv;
    if (litres) l -= drainLitres(e) ?? 0;
  }
  return { mv: Math.max(0, mv), l: l === null ? null : Math.max(0, l) };
}

/** Cumulative moving time, engine time and odometer over samples, to ask whether a vehicle
 *  stood still between two times (engine rule as in motionStatsOf). */
function motionIndex(rows, thr24, thr12) {
  const n = rows.length;
  const T = new Float64Array(n);
  const mov = new Float64Array(n);
  const eng = new Float64Array(n);
  const dist = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const r = rows[k];
    T[k] = r.t;
    if (k === 0) continue;
    const p = rows[k - 1];
    const dt = r.t - p.t;
    const short = dt <= 5 * MIN;
    mov[k] = mov[k - 1] + (short && (p.spd ?? 0) >= 3 ? dt : 0);
    const pOn = (p.spd ?? 0) >= 3 ? p.ign !== 0
      : p.ign === 1 && (p.pwr === null || p.pwr >= (p.pwr > 18000 ? thr24 : thr12));
    eng[k] = eng[k - 1] + (short && pOn ? dt : 0);
    let d = 0;
    if (odoStepOk(p, r)) d = r.odo - p.odo;
    else if ((p.spd ?? 0) >= 3 && p.lat && p.lng && r.lat && r.lng) d = Math.min(haversineM(p.lat, p.lng, r.lat, r.lng), (dt / 1000) * 70 + 100);
    dist[k] = dist[k - 1] + d;
  }
  // index of the last sample at or before t (-1 if none)
  const at = (t) => {
    let lo = 0;
    let hi = n - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (T[mid] <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  };
  return {
    parked(a, b) {
      const i = at(a);
      const j = at(b);
      if (i < 0 || j < 0) return false;
      return mov[j] - mov[i] < 2 * MIN && eng[j] - eng[i] < 15 * MIN && dist[j] - dist[i] < 300;
    },
  };
}

/** When the fuel event itself ended: a drop held back for DRAIN_CONFIRM_MS is re-dated to its
 *  confirmation (so the dashboard shows it as new), and its detection time kept as detectedT.
 *  The meter check and the evidence page must measure up to the detection, not the confirmation:
 *  hours of driving in between would count the road's burn as part of the drop (1472УЕУ,
 *  2026-11-03: 24 L at a stop shown as 98.5 L). */
function eventEnd(row, x = parseExtra(row.extra)) {
  const d = num(x.detectedT);
  return Number.isFinite(d) && d <= row.t ? d : row.t;
}

function receiptOf(extra) {
  const x = parseExtra(extra);
  const litres = num(x.receiptL);
  const wentIn = num(x.wentInL);
  return { litres, wentIn, missing: num(x.missingL) ?? (wentIn === null ? litres : null) };
}

/** Odometer distance (m) over the rows when any two messages carry it, else GPS distance. */
function rowsDistance(rows) {
  let pairs = 0;
  let d = 0;
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1];
    const b = rows[i];
    if (!Number.isFinite(a.odo) || !Number.isFinite(b.odo)) continue;
    pairs++;
    if (odoStepOk(a, b)) d += b.odo - a.odo;
  }
  return pairs > 0 ? d : gpsDistance(rows);
}

function gpsDistance(rows) {
  let d = 0;
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1];
    const b = rows[i];
    if (!(a.spd >= 3 || b.spd >= 3)) continue;
    if (!a.lat || !a.lng || !b.lat || !b.lng) continue;
    const seg = haversineM(a.lat, a.lng, b.lat, b.lng);
    if (seg <= ((b.t - a.t) / 1000) * 70 + 100) d += seg;
  }
  return d;
}

/** <= max rows of [t, f, spd, ign, pwr]; keeps the min and max reading of each bucket. */
function downsample(rows, max) {
  const toArr = (r) => [r.t, r.f, r.spd, r.ign, r.pwr];
  if (rows.length <= max) return rows.map(toArr);
  const useFuel = rows.some((r) => r.f !== null);
  const val = useFuel ? (r) => r.f : (r) => r.spd;
  const buckets = Math.floor(max / 2);
  const size = rows.length / buckets;
  const out = [];
  for (let b = 0; b < buckets; b++) {
    const s = Math.floor(b * size);
    const e = Math.min(rows.length, Math.floor((b + 1) * size));
    if (e <= s) continue;
    let lo = -1;
    let hi = -1;
    for (let k = s; k < e; k++) {
      const v = val(rows[k]);
      if (v === null || v === undefined) continue;
      if (lo < 0 || v < val(rows[lo])) lo = k;
      if (hi < 0 || v > val(rows[hi])) hi = k;
    }
    if (lo < 0) {
      out.push(toArr(rows[s]));
      continue;
    }
    if (lo === hi) out.push(toArr(rows[lo]));
    else if (lo < hi) out.push(toArr(rows[lo]), toArr(rows[hi]));
    else out.push(toArr(rows[hi]), toArr(rows[lo]));
  }
  return out;
}

/** [[t, lat, lng, spd]] with at most `max` points, skipping invalid positions. */
function thinTrack(rows, max) {
  const valid = rows.filter((r) => r.lat && r.lng);
  const step = Math.max(1, Math.ceil(valid.length / max));
  const out = [];
  for (let i = 0; i < valid.length; i += step) out.push([valid[i].t, valid[i].lat, valid[i].lng, valid[i].spd]);
  const last = valid[valid.length - 1];
  if (last && out[out.length - 1]?.[0] !== last.t) out.push([last.t, last.lat, last.lng, last.spd]);
  return out;
}

const EVENT_KEYS = ['event_desc', 'desc', 'event', 'event_name', 'dt_tracker', 'dt_server', 'dt', 'imei'];
const IMEI_RE = /^\d{14,17}$/;
const DT_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const TEXT_RE = /[A-Za-zА-Яа-яӨөҮү]/;
const scalar = (v) => v === null || typeof v !== 'object';

/** The GPS server's event list format is undocumented: accept arrays, objects keyed by IMEI,
 *  rows of plain values (optionally ending in a params object, like message rows) and plain
 *  objects of any field names, and return a flat list of event-like objects. */
export function flattenEvents(x, out = [], imeiHint = null, depth = 0) {
  if (x === null || x === undefined || depth > 6) return out;
  if (Array.isArray(x)) {
    const params = x.length >= 2 && isPlainObject(x[x.length - 1]) ? x[x.length - 1] : null;
    const vals = params ? x.slice(0, -1) : x;
    if (vals.length && vals.every(scalar)) {
      const s = vals.map((v) => (v === null ? '' : String(v)));
      out.push({
        imei: s.find((v) => IMEI_RE.test(v)) ?? imeiHint,
        dt: s.find((v) => DT_RE.test(v)) ?? null,
        event_desc: s.find((v) => TEXT_RE.test(v) && !/^\d{4}-\d{2}-\d{2}/.test(v)) ?? 'event',
        lat: vals.length >= 3 && Number.isFinite(Number(vals[1])) && DT_RE.test(s[0]) ? vals[1] : undefined,
        lng: vals.length >= 3 && Number.isFinite(Number(vals[2])) && DT_RE.test(s[0]) ? vals[2] : undefined,
        params: params ?? undefined,
        row: x,
      });
      return out;
    }
    for (const y of x) flattenEvents(y, out, imeiHint, depth + 1);
    return out;
  }
  if (typeof x === 'object') {
    if (EVENT_KEYS.some((k) => k in x)) {
      out.push({ imei: imeiHint, ...x });
      return out;
    }
    const entries = Object.entries(x);
    // a flat object with other field names (e.g. { object, name, date }) is one event
    if (entries.length && !('error' in x) && entries.every(([k, v]) => scalar(v) || (k === 'params' && isPlainObject(v)))) {
      const s = entries.map(([, v]) => (scalar(v) && v !== null ? String(v) : ''));
      out.push({
        ...x,
        imei: s.find((v) => IMEI_RE.test(v)) ?? imeiHint,
        dt: s.find((v) => DT_RE.test(v)) ?? null,
        row: x,
      });
      return out;
    }
    for (const [k, v] of entries) flattenEvents(v, out, /^\d{6,20}$/.test(k) ? k : imeiHint, depth + 1);
  }
  return out;
}

/** The false-alarm fields of an alert view: faReason (its reason's label) and faPending (one
 *  person's false alarm waiting for a second person: { reason, at }). */
function faView(row) {
  const x = parseExtra(row.extra);
  if (!x) return {};
  const out = {};
  if (row.verdict === 'false_alarm' && x.faReason) out.faReason = FA_REASONS[x.faReason] ?? null;
  if (x.faFirst && row.verdict !== 'false_alarm') out.faPending = { reason: FA_REASONS[x.faFirst.reason] ?? null, at: x.faFirst.at ?? null };
  if (x.reopened) out.reopened = { verdict: x.reopened.verdict, at: x.reopened.at ?? null };
  return out;
}
