// HTTP API (JSON) + static dashboard files from public/.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { HttpError } from './engine.js';
import { fleetStatusXlsxOpts } from './fleetstatus.js';
import { ALERTS_EXPORT_MAX, alertFilterFromQuery, alertsXlsxName, alertsXlsxOpts, buildAlertSheets } from './alertsxlsx.js';
import { refuelFillSpots } from './refuelplaces.js';
import { log, errText, shortName } from './util.js';
import { openTeeSettings } from './opentee.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.webmanifest': 'application/manifest+json',
};

const PLACEHOLDER = `<!doctype html><meta charset="utf-8"><title>Fuel Tank Warner</title>
<body style="font-family:system-ui;margin:40px"><h1>Fuel Tank Warner</h1>
<p>The server is running, but the dashboard files (public/index.html) are missing.</p>
<p>API: <a href="/api/vehicles">/api/vehicles</a> &middot; <a href="/api/alerts">/api/alerts</a> &middot; <a href="/api/status">/api/status</a></p></body>`;

const acceptsGzip = (req) => /\bgzip\b/.test(String(req?.headers?.['accept-encoding'] || ''));

function send(res, status, body, headers = {}) {
  let data = Buffer.from(JSON.stringify(body));
  const extra = {};
  // big answers (vehicles, alerts, tracks) go gzipped: several times smaller over the phone network
  if (data.length > 8192 && acceptsGzip(res.req)) {
    data = zlib.gzipSync(data, { level: 6 });
    extra['content-encoding'] = 'gzip';
    extra.vary = 'Accept-Encoding';
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': data.length,
    'cache-control': 'no-store',
    ...extra,
    ...headers,
  });
  res.end(data);
}

// gzipped copies of the dashboard's text files, rebuilt when the file changes
const gzCache = new Map();
const GZ_TYPES = new Set(['.js', '.css', '.html', '.svg', '.json']);

async function readJson(req, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, 'request body too large');
    chunks.push(c);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'request body is not valid JSON');
  }
}

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** Content-Disposition for a download: ASCII fallback plus the UTF-8 name (RFC 6266 / 5987). */
function attachment(name) {
  const ascii = name.replace(/[^\x20-\x7E]|["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

// ---- sign-in (server install): DASHBOARD_PASSWORD + SESSION_SECRET turn it on --------------
const COOKIE = 'ftw_session';
const SESSION_DAYS = 30;
// Sign-in from the admin web (no dashboard password): 15 days, as the user asked (2026-10-19).
const SSO_DAYS = 15;
const LOGIN_MAX_FAILS = 10; // per IP within LOGIN_WINDOW_MS
const LOGIN_WINDOW_MS = 15 * 60e3;
const LOGIN_IPS_MAX = 10000; // addresses with failed sign-ins remembered (the oldest go first)
const digest = (x) => crypto.createHash('sha256').update(String(x)).digest();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sameSecret = (a, b) => typeof a === 'string' && typeof b === 'string' && !!a && !!b && crypto.timingSafeEqual(digest(a), digest(b));

function cookieOf(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

export function makeAuth(cfg) {
  const password = cfg.dashboardPassword;
  if (!password) return null;
  const secret = cfg.sessionSecret || crypto.randomBytes(32).toString('hex'); // (sessions end on restart)
  const hmac = (x) => crypto.createHmac('sha256', secret).update(x).digest('base64url');
  const fails = new Map(); // ip -> [times]
  const secure = cfg.cookieSecure ? '; Secure' : '';
  const throttle = (ip, now) => {
    const list = (fails.get(ip) || []).filter((t) => now - t < LOGIN_WINDOW_MS);
    if (list.length >= LOGIN_MAX_FAILS) throw new HttpError(429, 'Хэт олон удаа буруу оролдлоо. 15 минутын дараа дахин оролдоно уу.');
    return list;
  };
  const fail = (ip, list, now) => {
    list.push(now);
    // newest last (a Map keeps insertion order); when full, the address that failed longest
    // ago is forgotten, never all of them (clearing everything let one flood reset the count)
    fails.delete(ip);
    fails.set(ip, list);
    while (fails.size > LOGIN_IPS_MAX) fails.delete(fails.keys().next().value);
  };
  return {
    cookie: (value, maxAge) => `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`,
    /** readOnly: the accountant (views only, as in the admin web). userId: the admin web
     *  user behind an admin web sign-in (rechecked with the API), null for the password.
     *  "ftw2": cookies made before the recheck existed are no longer accepted. */
    make(now = Date.now(), seconds = SESSION_DAYS * 86400, readOnly = false, userId = null) {
      const exp = Math.floor(now / 1000) + seconds;
      const uid = UUID.test(String(userId || '')) ? String(userId).toLowerCase() : null;
      const body = `${exp}${readOnly ? '.r' : ''}${uid ? `.u${uid}` : ''}`;
      return `${body}.${hmac(`ftw2.${body}`)}`;
    },
    /** null when not signed in, else { readOnly, userId }. */
    session(req, now = Date.now()) {
      const m = /^((\d{9,12})(\.r)?(?:\.u([0-9a-f-]{36}))?)\.([A-Za-z0-9_-]{43})$/.exec(String(cookieOf(req, COOKIE) || ''));
      if (!m || Number(m[2]) * 1000 <= now || !sameSecret(m[5], hmac(`ftw2.${m[1]}`))) return null;
      return { readOnly: !!m[3], userId: m[4] || null };
    },
    check(ip, pw, now = Date.now()) {
      const list = throttle(ip, now);
      if (sameSecret(String(pw ?? ''), password)) { fails.delete(ip); return true; }
      fail(ip, list, now);
      return false;
    },
    /** Sign-in with the admin web's own session token (see adminWebUser). */
    async checkAdminWeb(ip, token, lookup, now = Date.now()) {
      const list = throttle(ip, now);
      const user = await lookup(token);
      if (user) { fails.delete(ip); return user; }
      fail(ip, list, now);
      return null;
    },
  };
}

// Admin web roles that see the fuel monitor (HR and drivers do not, as in the admin web menu).
const ADMIN_WEB_ROLES = new Set(['superadmin', 'company_admin', 'dispatcher', 'accountant', 'mechanic']);
// The API's rule (services/fuelMonitorAccess.js) is asked again this often per signed-in user.
const STAFF_RECHECK_MS = 5 * 60e3;

/** The admin web user behind `token` (checked once with the Open Teever API), or null.
 *  Only Open Development's own staff get in: the API answers fuelMonitor true/false (one
 *  rule for the admin menu and here). An older API without that answer falls back to the
 *  check below: staff of `companyIds`, or a superadmin. */
export async function adminWebUser(apiUrl, token, companyIds = [], fetchFn = fetch) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 4096 || !/^[\w.~+/=-]+$/.test(token)) return null;
  try {
    const res = await fetchFn(`${apiUrl}/api/v1/user/getMe`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const user = (await res.json())?.data;
    if (user?.fuelMonitor === false) return null;
    const roles = [user?.role, ...(Array.isArray(user?.roles) ? user.roles : [])].filter((r) => ADMIN_WEB_ROLES.has(r));
    if (!roles.length) return null;
    const superadmin = roles.includes('superadmin');
    const company = String(user?.companyId || user?.company_id || '').toLowerCase();
    if (user?.fuelMonitor !== true && !superadmin && !(company && companyIds.includes(company))) return null;
    // Several roles: the strongest one decides; only a pure accountant is read-only.
    return { id: user._id || user.id || null, readOnly: roles.every((r) => r === 'accountant') };
  } catch {
    return null;
  }
}

/** Asks the API whether admin web user `id` may still use the monitor (deactivated, moved
 *  to another company, role changed). { allowed, readOnly }, or null when the API cannot
 *  answer (down, older version): then the session goes on until the next check. */
export async function staffStillAllowed(settings, id, fetchFn = fetch) {
  if (!settings?.enabled || !UUID.test(String(id || ''))) return null;
  try {
    const res = await fetchFn(`${settings.url}/api/v1/integrations/fuel-warner/staff/${encodeURIComponent(id)}`, {
      headers: { authorization: `Bearer ${settings.key}`, accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data = (await res.json())?.data;
    if (typeof data?.allowed !== 'boolean') return null;
    return { allowed: data.allowed, readOnly: data.readOnly !== false };
  } catch {
    return null;
  }
}

/** The client's address. Behind the proxy (TRUST_PROXY) the right-most X-Forwarded-For entry:
 *  the one our proxy added. The left ones come from the client and can be anything (the first
 *  one let each try claim a new address and slip past the sign-in limit). */
export function clientIp(req, trustProxy) {
  if (trustProxy) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (xff.length) return xff[xff.length - 1];
  }
  return req.socket?.remoteAddress || 'unknown';
}

const isLoopback = (addr) => /^(127\.|::1$|::ffff:127\.)/.test(String(addr || ''));

const intParam = (v) => {
  if (v === null || v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};
const listParam = (v) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined);

export function createHandler({ cfg, engine, poller, notifier, hub, ledger, lookupAdminWeb, openTee, checkStaff }) {
  const publicDir = path.resolve(cfg.publicDir);
  const loopbackOnly = ['127.0.0.1', 'localhost', '::1'].includes(cfg.host);
  const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
  const auth = makeAuth(cfg);
  const linkSettings = openTeeSettings(cfg);
  const apiUrl = linkSettings.url;
  // named refuel places for the export: config.local.json first, then the fuel stations from the
  // admin web's Газрууд page
  const refuelPlaces = () => [
    ...(Array.isArray(cfg.refuelPlaces) ? cfg.refuelPlaces : []),
    ...(openTee?.places() ?? []).filter((x) => x.kind === 'fuel').map(({ name, lat, lng, radiusM }) => ({ name, lat, lng, radiusM })),
  ];
  const lookup = lookupAdminWeb || ((token) => adminWebUser(apiUrl, token, cfg.ssoCompanyIds || []));
  const recheck = checkStaff || ((id) => staffStillAllowed(linkSettings, id));
  const staffChecks = new Map(); // userId -> { at, result }
  async function staffAccess(userId, now = Date.now()) {
    const hit = staffChecks.get(userId);
    if (hit && now - hit.at < STAFF_RECHECK_MS) return hit.result;
    // No answer (API down or older): keep the last answer until the next try.
    const result = (await recheck(userId)) ?? hit?.result ?? null;
    if (staffChecks.size > 5000) staffChecks.clear();
    staffChecks.set(userId, { at: now, result });
    return result;
  }
  const onServer = process.platform !== 'win32';

  function guard(req, url) {
    // Bound to this computer only: refuse other Host names (DNS-rebinding protection).
    if (loopbackOnly) {
      const host = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
      if (host && !LOCAL_HOSTS.has(host)) throw new HttpError(403, 'forbidden host');
    }
    // Changes must come from the dashboard itself, not from another web site.
    if (req.method !== 'GET' && req.method !== 'HEAD' && url.pathname.startsWith('/api/')) {
      if (req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, 'cross-site request refused');
      const origin = req.headers.origin;
      if (origin && origin !== 'null') {
        let oh = '';
        try {
          oh = new URL(origin).host.toLowerCase();
        } catch {
          /* invalid */
        }
        if (oh !== String(req.headers.host || '').toLowerCase()) throw new HttpError(403, 'cross-origin request refused');
      }
    }
  }

  async function api(req, res, url) {
    const m = req.method;
    const p = url.pathname.replace(/\/+$/, '') || '/';
    const q = url.searchParams;
    let seg; // path segments after /api
    try {
      seg = p.split('/').slice(2).map(decodeURIComponent);
    } catch {
      throw new HttpError(400, 'bad path');
    }

    let who = 'password'; // who gives a verdict: the admin web user, else the shared password
    if (auth) {
      if (m === 'POST' && p === '/api/login') {
        const body = await readJson(req, 4096);
        if (!auth.check(clientIp(req, cfg.trustProxy), body?.password)) throw new HttpError(401, 'Нууц үг буруу байна');
        return send(res, 200, { ok: true }, { 'set-cookie': auth.cookie(auth.make(), SESSION_DAYS * 86400) });
      }
      if (m === 'POST' && p === '/api/sso') {
        const body = await readJson(req, 8192);
        const user = await auth.checkAdminWeb(clientIp(req, cfg.trustProxy), body?.token, lookup);
        if (!user) throw new HttpError(401, 'Энэ хяналтад зөвхөн Опендевелопмент ХХК-ийн ажилтан нэвтэрнэ');
        return send(res, 200, { ok: true, readOnly: user.readOnly }, { 'set-cookie': auth.cookie(auth.make(Date.now(), SSO_DAYS * 86400, user.readOnly, user.id), SSO_DAYS * 86400) });
      }
      if (m === 'POST' && p === '/api/logout') return send(res, 200, { ok: true }, { 'set-cookie': auth.cookie('', 0) });
      const session = auth.session(req);
      if (!session) return send(res, 401, { error: 'login_required' });
      if (session.userId) {
        // An admin web sign-in lasts only while the API still counts the person as our staff.
        const access = await staffAccess(session.userId);
        if (access && !access.allowed) {
          return send(res, 401, { error: 'login_required' }, { 'set-cookie': auth.cookie('', 0) });
        }
        if (access) session.readOnly = access.readOnly;
      }
      if (session.readOnly && m !== 'GET' && m !== 'HEAD') throw new HttpError(403, 'Нягтлан зөвхөн харах эрхтэй');
      if (session.userId) who = String(session.userId);
    }

    if (m === 'GET' && p === '/api/meta') {
      return send(res, 200, {
        alertTypes: engine.alertTypes,
        groups: engine.groups(),
        serverTimeMs: Date.now(),
        timezone: cfg.timezone,
        tzOffsetMinutes: engine.tzOffsetMin ?? 480, // the fleet's day (UTC+8), not the browser's
        severities: ['critical', 'warning', 'info'],
        // the cloud version (api/) answers mode 'cloud' with all features false
        mode: 'local',
        auth: !!auth, // signed in with DASHBOARD_PASSWORD (server install): show "sign out"
        features: { sse: true, windowsToast: !onServer, excelFile: true, openFolder: !onServer },
      });
    }
    if (m === 'GET' && p === '/api/status') return send(res, 200, poller.statusView());
    if (m === 'GET' && p === '/api/vehicles') return send(res, 200, engine.vehiclesView());
    // named places for the map, from the admin web's Газрууд page (opentee.js)
    // every truck's path for the fleet map trails (src/tracks.js)
    if (m === 'GET' && p === '/api/tracks') return send(res, 200, engine.tracks(intParam(q.get('hours')) ?? 24, intParam(q.get('dayFrom'))));
    if (m === 'GET' && p === '/api/places') return send(res, 200, { places: openTee?.places() ?? [] });
    if (seg[0] === 'vehicles' && seg[1]) {
      const imei = seg[1];
      const rec = engine.recs.get(imei);
      if (!rec) throw new HttpError(404, 'Машин олдсонгүй');
      if (m === 'GET' && seg.length === 2) return send(res, 200, engine.vehicleView(rec, engine.db.activeCounts().get(imei)));
      if (m === 'GET' && seg[2] === 'history' && seg.length === 3) return send(res, 200, engine.history(imei, intParam(q.get('hours')) ?? 24));
      if (m === 'PUT' && seg[2] === 'settings' && seg.length === 3) {
        const r = engine.putVehicleSettings(imei, await readJson(req));
        hub.broadcast('vehicles', engine.vehiclesView());
        return send(res, 200, r);
      }
    }
    if (m === 'GET' && p === '/api/alerts') {
      const limit = Math.min(5000, Math.max(1, Math.round(intParam(q.get('limit')) ?? 200)));
      const list = engine.queryAlerts({
        ...alertFilterFromQuery(q, { intParam, listParam }),
        beforeId: intParam(q.get('beforeId')),
        limit,
      });
      // meter=1 (the Evidence view): what the fuel meter shows for each theft alert
      return send(res, 200, q.get('meter') === '1' ? engine.withMeter(list) : list);
    }
    // every alert matching the Alerts view's filter (same query parameters), as Excel
    if ((m === 'GET' || m === 'HEAD') && p === '/api/export/alerts.xlsx') {
      const now = Date.now();
      const filter = alertFilterFromQuery(q, { intParam, listParam });
      const alerts = engine.queryAlerts({ ...filter, limit: ALERTS_EXPORT_MAX + 1 });
      const limited = alerts.length > ALERTS_EXPORT_MAX;
      if (limited) alerts.length = ALERTS_EXPORT_MAX;
      const rec = filter.imei ? engine.recs.get(filter.imei) : null;
      const vehicleName = rec ? shortName(rec.v.name) : undefined;
      const info = { filter, alertTypes: engine.alertTypes, vehicleName, now, tzOffsetMinutes: engine.tzOffsetMin };
      const fillSpots = refuelFillSpots(alerts, (imei, from, to) => engine.db.samplesRange(imei, from, to));
      const { buildXlsx } = await import('./xlsx.js');
      const sheets = buildAlertSheets({ ...info, alerts, timezone: cfg.timezone, limited, fillSpots, refuelPlaces: refuelPlaces() });
      const buf = buildXlsx(sheets, alertsXlsxOpts(engine.tzOffsetMin));
      res.writeHead(200, {
        'content-type': XLSX_TYPE,
        'content-length': buf.length,
        'content-disposition': attachment(alertsXlsxName(info)),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      return res.end(m === 'HEAD' ? undefined : buf);
    }
    if (m === 'POST' && p === '/api/alerts/ack-all') {
      const body = await readJson(req);
      const imei = typeof body.imei === 'string' && body.imei ? body.imei : undefined;
      return send(res, 200, { ok: true, acked: engine.ackAll(imei) });
    }
    if (seg[0] === 'alerts' && /^\d+$/.test(seg[1] || '')) {
      const id = Number(seg[1]);
      if (m === 'GET' && seg.length === 2) {
        const row = engine.db.getAlert(id);
        if (!row) throw new HttpError(404, 'Анхааруулга олдсонгүй');
        return send(res, 200, engine.alertView(row));
      }
      // one printed page of the evidence pack (public/evidence.html)
      if (m === 'GET' && seg[2] === 'evidence' && seg.length === 3) {
        const ev = engine.evidence(id);
        if (!ev) throw new HttpError(404, 'Анхааруулга олдсонгүй');
        return send(res, 200, ev);
      }
      if (m === 'POST' && (seg[2] === 'ack' || seg[2] === 'unack') && seg.length === 3) {
        await readJson(req).catch(() => ({}));
        const view = engine.ackAlert(id, seg[2] === 'ack');
        if (!view) throw new HttpError(404, 'Анхааруулга олдсонгүй');
        return send(res, 200, view);
      }
      if (m === 'PUT' && seg[2] === 'review' && seg.length === 3) {
        const view = engine.reviewAlert(id, await readJson(req, 16 * 1024), who);
        if (!view) throw new HttpError(404, 'Анхааруулга олдсонгүй');
        return send(res, 200, view);
      }
    }
    // ---- Excel fuel ledger ----
    if ((m === 'GET' || m === 'HEAD') && p === '/api/export/fuel-events.xlsx') {
      if (!ledger) throw new HttpError(404, 'Excel түлшний бүртгэл боломжгүй');
      const now = Date.now();
      const buf = await ledger.buildBuffer(now);
      const day = new Date(now + engine.tzOffsetMin * 60e3).toISOString().slice(0, 10);
      res.writeHead(200, {
        'content-type': XLSX_TYPE,
        'content-length': buf.length,
        'content-disposition': attachment(`Түлшний бүртгэл ${day}.xlsx`),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      return res.end(m === 'HEAD' ? undefined : buf);
    }
    // ---- fuel receipts (receipts.js) ----
    if (m === 'GET' && p === '/api/receipts') return send(res, 200, engine.receiptsView());
    if (m === 'POST' && p === '/api/receipts') {
      const r = engine.addReceipts(await readJson(req, 2_100_000));
      if (r.added) hub.broadcast('vehicles', engine.vehiclesView()); // alert counts may have changed
      return send(res, 200, r);
    }
    if (m === 'DELETE' && seg[0] === 'receipts' && seg[1] && seg.length === 2) return send(res, 200, engine.deleteReceipt(seg[1]));
    if ((m === 'GET' || m === 'HEAD') && p === '/api/export/fleet-status.xlsx') {
      const now = Date.now();
      const { buildXlsx } = await import('./xlsx.js');
      const buf = buildXlsx(engine.fleetStatusSheets(now), fleetStatusXlsxOpts(engine.tzOffsetMin));
      const day = new Date(now + engine.tzOffsetMin * 60e3).toISOString().slice(0, 10);
      res.writeHead(200, {
        'content-type': XLSX_TYPE,
        'content-length': buf.length,
        'content-disposition': attachment(`Машинуудын төлөв ${day}.xlsx`),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      return res.end(m === 'HEAD' ? undefined : buf);
    }
    if (m === 'GET' && p === '/api/excel') {
      if (!ledger) throw new HttpError(404, 'Excel түлшний бүртгэл боломжгүй');
      return send(res, 200, ledger.statusView());
    }
    if (m === 'POST' && p === '/api/excel/open-folder') {
      await readJson(req).catch(() => ({})); // the body is ignored: the path is never taken from a request
      if (!ledger) throw new HttpError(404, 'Excel түлшний бүртгэл боломжгүй');
      // opens a window on this computer's screen: only for the person sitting at it
      if (!isLoopback(req.socket?.remoteAddress)) throw new HttpError(403, 'Хавтсыг зөвхөн энэ компьютерээс нээх боломжтой');
      const r = ledger.openFolder();
      if (!r.ok) throw new HttpError(409, r.error);
      return send(res, 200, r);
    }
    if (m === 'GET' && p === '/api/summary') return send(res, 200, engine.summary(intParam(q.get('hours')) ?? 24, { fresh: q.get('fresh') === '1' }));
    if (m === 'GET' && p === '/api/settings') return send(res, 200, engine.settingsView());
    if (m === 'PUT' && p === '/api/settings') {
      const r = engine.putSettings(await readJson(req));
      hub.broadcast('vehicles', engine.vehiclesView());
      return send(res, 200, r);
    }
    if (m === 'POST' && p === '/api/test-notification') {
      await readJson(req).catch(() => ({}));
      return send(res, 200, await notifier.test());
    }
    if (m === 'GET' && p === '/api/stream') {
      hub.add(req, res, [
        ['status', poller.statusView()],
        ['vehicles', engine.vehiclesView()],
      ]);
      return undefined;
    }
    throw new HttpError(404, `no such API endpoint: ${m} ${p}`);
  }

  function serveStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method not allowed');
    let rel;
    try {
      rel = decodeURIComponent(url.pathname);
    } catch {
      throw new HttpError(400, 'bad path');
    }
    if (rel === '/' || rel === '') rel = '/index.html';
    if (rel.startsWith('/public/')) rel = rel.slice('/public'.length);
    const file = path.resolve(publicDir, '.' + path.posix.normalize(rel));
    if (file !== publicDir && !file.startsWith(publicDir + path.sep)) throw new HttpError(403, 'forbidden');
    let st;
    try {
      st = fs.statSync(file);
      if (st.isDirectory()) {
        return serveStatic(req, res, new URL(url.pathname.replace(/\/?$/, '/') + 'index.html', url));
      }
    } catch {
      if (rel === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(PLACEHOLDER);
      }
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    const ext = path.extname(file).toLowerCase();
    // no-cache + ETag: the browser keeps its copy and asks; unchanged files answer 304 with no body
    const etag = `"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { etag, 'cache-control': 'no-cache' });
      return res.end();
    }
    const head = {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': 'no-cache',
      etag,
      'x-content-type-options': 'nosniff',
    };
    if (GZ_TYPES.has(ext) && st.size > 1024 && acceptsGzip(req)) {
      let gz = gzCache.get(file);
      if (!gz || gz.etag !== etag) {
        gz = { etag, data: zlib.gzipSync(fs.readFileSync(file), { level: 9 }) };
        gzCache.set(file, gz);
      }
      res.writeHead(200, { ...head, 'content-encoding': 'gzip', vary: 'Accept-Encoding', 'content-length': gz.data.length });
      return res.end(req.method === 'HEAD' ? undefined : gz.data);
    }
    res.writeHead(200, { ...head, 'content-length': st.size });
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(file);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
    return undefined;
  }

  return async function handler(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
      guard(req, url);
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) await api(req, res, url);
      else serveStatic(req, res, url);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status >= 500) log('error', `${req.method} ${req.url} failed:`, e);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      send(res, status, { error: status >= 500 ? `internal error: ${errText(e)}` : e.message });
    }
  };
}
