/**
 * Daily FourVenues Forecast via Integrations API (laptop OFF).
 *
 * Pulls bookings for MILA / Casa Neos Lounge / Beach Club, sums price for
 * accepted + not-completed, writes Firebase rdg/forecastLive + scrapeStatus.
 *
 * Required env (GitHub Actions secrets):
 *   FV_API_KEY_MILA
 *   FV_API_KEY_CASA_NEOS
 *   FV_API_KEY_CASA_NEOS_BC
 *
 * Usage:
 *   node fv-refresh-api.cjs
 *
 * Automatic pulls run only inside the 9:30 AM ET window, and only once that day.
 * FV_RUN=now pulls immediately. That is the manual path.
 */
'use strict';

const https = require('https');
const { getForecastActuals, getBaselTracker, getFvTickets, venuesWithKeys } = require('./fv-api-client.cjs');

const FB_DB = 'rdg-dj-dashboard-default-rtdb.firebaseio.com';

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function miamiToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
}

function fbPut(fbPath, payload) {
  return new Promise((res, rej) => {
    const body = JSON.stringify(payload);
    const req = https.request({
      hostname: FB_DB,
      path: fbPath + '.json',
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, r => {
      let d = '';
      r.on('data', c => d += c);
      r.on('end', () => res(r.statusCode));
    });
    req.on('error', rej);
    req.write(body);
    req.end();
  });
}

function fbGet(fbPath) {
  return new Promise((res, rej) => {
    const req = https.request({
      hostname: FB_DB,
      path: fbPath + '.json',
      method: 'GET'
    }, r => {
      let d = '';
      r.on('data', c => d += c);
      r.on('end', () => {
        if (r.statusCode < 200 || r.statusCode >= 300) {
          return rej(new Error(`Firebase GET ${fbPath} returned HTTP ${r.statusCode}`));
        }
        try {
          res(d ? JSON.parse(d) : null);
        } catch (e) {
          rej(new Error(`Firebase GET ${fbPath} returned invalid JSON: ${e.message}`));
        }
      });
    });
    req.on('error', rej);
    req.end();
  });
}

async function withFbRetry(fn, label, retries = 4) {
  let lastErr = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      const code = e && e.code;
      const transient = code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'ECONNREFUSED' || code === 'EAI_AGAIN';
      if (!transient || attempt >= retries) break;
      const wait = 300 * attempt;
      log(`Firebase ${label} retry ${attempt}/${retries} after ${code || e.message} (wait ${wait}ms)`);
      await new Promise(r => setTimeout(r, wait));
    }
  }
  throw lastErr;
}

async function fbPutRetry(fbPath, payload) {
  return withFbRetry(() => fbPut(fbPath, payload), 'PUT ' + fbPath);
}

async function fbGetRetry(fbPath) {
  return withFbRetry(() => fbGet(fbPath), 'GET ' + fbPath);
}

async function writePacingSnapshots(forecastRows) {
  const snapshotDay = miamiToday();
  const events = new Map();

  for (const r of forecastRows || []) {
    if (!r.date || !r.venue) continue;
    const key = (r.venue + '_' + r.date).replace(/[^a-zA-Z0-9_-]/g, '_');
    const revenue = Math.round(Number(r.totalRevenue) || 0);
    const existing = events.get(key);
    if (!existing || revenue > existing.revenue) {
      events.set(key, {
        key,
        venue: r.venue,
        date: r.date,
        revenue,
        tables: Number(r.bookings) || 0
      });
    }
  }

  let created = 0;
  let preserved = 0;
  let failed = 0;
  /* Sequential (not Promise.all) — parallel Firebase writes caused ECONNRESET on Actions. */
  for (const event of events.values()) {
    const fbPath = `/rdg/pacing/${event.key}/${snapshotDay}`;
    try {
      const existing = await fbGetRetry(fbPath);

      // The first accurate API read of each Miami day is the immutable
      // beginning-of-day baseline. A later backup run must not move it.
      if (existing && existing.source === 'integrations_api'
          && Number.isFinite(Number(existing.revenue))
          && Number.isFinite(Number(existing.tables))) {
        preserved++;
        continue;
      }

      const status = await fbPutRetry(fbPath, {
        tables: event.tables,
        revenue: event.revenue,
        source: 'integrations_api',
        capturedAt: new Date().toISOString()
      });
      if (status < 200 || status >= 300) {
        throw new Error(`Firebase PUT ${fbPath} returned HTTP ${status}`);
      }
      created++;
    } catch (e) {
      failed++;
      log(`Pacing skip ${event.key}: ${e.code || e.message}`);
    }
  }

  return { day: snapshotDay, events: events.size, created, preserved, failed };
}

function buildLivePayload(forecastRows, period) {
  const today = miamiToday();
  const livePayload = {
    updatedAt: new Date().toISOString(),
    miamiDay: today,
    source: 'integrations_api',
    period: period || { label: 'Integrations API bookings (accepted + not-completed price)' },
    events: {},
    perVenue: {}
  };

  for (const r of forecastRows || []) {
    if (!r.date || !r.venue) continue;
    const totalRevenue = Math.round(Number(r.totalRevenue) || 0);
    const payload = {
      venue: r.venue,
      date: r.date,
      dj: r.dj,
      totalRevenue,
      bookedTables: r.bookings || 0,
      hasData: true,
      _source: 'integrations_api'
    };
    const keyDate = (r.venue + '_' + r.date).replace(/[^a-zA-Z0-9_-]/g, '_');
    const keyDj = (r.venue + '_' + r.date + '_' + String(r.dj || '')).replace(/[^a-zA-Z0-9_-]/g, '_');
    livePayload.events[keyDj] = payload;
    const prev = livePayload.events[keyDate];
    if (!prev || (prev.totalRevenue || 0) < totalRevenue) {
      livePayload.events[keyDate] = payload;
    }
  }

  const seen = new Set();
  let eventCount = 0;
  let revenueSum = 0;
  for (const e of Object.values(livePayload.events)) {
    const id = `${e.venue}|${e.date}|${e.dj}`;
    if (seen.has(id)) continue;
    seen.add(id);
    eventCount++;
    revenueSum += e.totalRevenue || 0;
  }
  return { livePayload, eventCount, revenueSum };
}

function miamiMinutes() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date());
  const hour = Number(parts.find(p => p.type === 'hour').value);
  const minute = Number(parts.find(p => p.type === 'minute').value);
  return hour * 60 + minute;
}

function pullMode() {
  const raw = String(process.env.FV_RUN || 'auto').trim().toLowerCase();
  if (raw === 'now' || raw === 'force' || raw === '1') return 'now';
  return 'auto';
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function allowPull() {
  if (pullMode() === 'now') return { ok: true, why: 'manual' };
  const mins = miamiMinutes();
  if (mins < (9 * 60 + 25) || mins > (9 * 60 + 50)) {
    return { ok: false, why: 'Outside 9:30 ET. No Fourvenues call.' };
  }
  try {
    const today = miamiToday();
    const [st, lock] = await Promise.all([
      fbGetRetry('/rdg/scrapeStatus/fourvenues'),
      fbGetRetry('/rdg/scrapeStatus/fourvenuesLock')
    ]);
    if (lock && lock.miamiDay === today) {
      return { ok: false, why: 'Fourvenues already pulled today. No second call.' };
    }
    if (st && st.miamiDay === today && st.ok === true) {
      return { ok: false, why: 'Fourvenues already pulled today. No second call.' };
    }
  } catch (e) {
    log('Could not read the last pull status. Continuing the 9:30 pull. ' + (e.message || e));
  }
  return { ok: true, why: '9:30' };
}

async function claimPull(why) {
  const token = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  await fbPutRetry('/rdg/scrapeStatus/fourvenuesLock', {
    token,
    miamiDay: miamiToday(),
    startedAt: new Date().toISOString(),
    why
  });
  await sleep(2000);
  const lock = await fbGetRetry('/rdg/scrapeStatus/fourvenuesLock');
  return !!(lock && lock.token === token);
}

(async () => {
  log('=== FourVenues Forecast via Integrations API ===');
  const gate = await allowPull();
  if (!gate.ok) {
    log(gate.why);
    return;
  }
  log('Pull reason: ' + gate.why);
  if (gate.why !== 'manual') {
    const won = await claimPull(gate.why);
    if (!won) {
      log('Another 9:30 pull already started. No second Fourvenues call.');
      return;
    }
  }
  const ready = venuesWithKeys({ includeOptional: false });
  log(`API keys present: ${ready.map(v => v.key).join(', ') || '(none)'}`);
  if (!ready.length) {
    throw new Error('Missing FV_API_KEY_MILA / FV_API_KEY_CASA_NEOS / FV_API_KEY_CASA_NEOS_BC');
  }

  let pulled;
  try {
    pulled = await getForecastActuals({ venue: 'all' });
  } catch (e) {
    await fbPutRetry('/rdg/scrapeStatus/fourvenues', {
      ok: false,
      at: new Date().toISOString(),
      miamiDay: miamiToday(),
      error: e.message,
      what: 'FourVenues Integrations API → Firebase forecastLive'
    });
    throw e;
  }

  for (const err of pulled.errors || []) {
    log(`ERROR ${err.venue}: ${err.error}`);
  }
  for (const pv of pulled.perVenue || []) {
    log(`${pv.venue}: ${pv.bookingCount} bookings → ${pv.eventCount} events · $${Math.round(pv.revenueSum).toLocaleString()}`);
  }

  const { livePayload, eventCount, revenueSum } = buildLivePayload(pulled.forecastRows, pulled.period);
  for (const pv of pulled.perVenue || []) {
    livePayload.perVenue[pv.venueKey] = pv;
  }

  const hardFail = (pulled.errors || []).length >= ready.length;
  if (hardFail) {
    await fbPutRetry('/rdg/scrapeStatus/fourvenues', {
      ok: false,
      at: new Date().toISOString(),
      miamiDay: miamiToday(),
      error: pulled.errors.map(e => `${e.venue}: ${e.error}`).join(' | '),
      what: 'FourVenues Integrations API → Firebase forecastLive'
    });
    throw new Error('All venue API pulls failed');
  }

  let pacing = { day: miamiToday(), events: 0, created: 0, preserved: 0, failed: 0 };
  try {
    pacing = await writePacingSnapshots(pulled.forecastRows);
    log(`Firebase pacing ${pacing.day}: ${pacing.created} created · ${pacing.preserved} preserved · ${pacing.failed || 0} failed · ${pacing.events} events`);
  } catch (e) {
    log(`Pacing non-fatal: ${e.code || e.message}`);
  }

  const code = await fbPutRetry('/rdg/forecastLive', livePayload);
  log(`Firebase forecastLive HTTP ${code} · ${eventCount} events · $${Math.round(revenueSum).toLocaleString()}`);

  try {
    const basel = await getBaselTracker();
    const baselCode = await fbPutRetry('/rdg/baselTracker', basel);
    log(`Firebase baselTracker HTTP ${baselCode} · ${basel.dates[0]}–${basel.dates[basel.dates.length - 1]} · $${Math.round(basel.totalRevenue).toLocaleString()} · ${basel.referrers.length} referrers`);
  } catch (e) {
    log(`Basel tracker non-fatal: ${e.code || e.message}`);
  }

  /* Ticket sales per night straight from FourVenues (feeds the Ticket Sales columns and the ROI total in the emails).
     Merged over what is already saved so older nights are kept. */
  try {
    const back = Math.max(3, Number(process.env.FV_TICKETS_BACK || 40) || 40);
    const fwd = Math.max(14, Number(process.env.FV_TICKETS_FWD || 30) || 30);
    const now = new Date();
    const s = new Date(now); s.setDate(s.getDate() - back);
    const e = new Date(now); e.setDate(e.getDate() + fwd);
    const iso = d => d.toISOString().slice(0, 10);
    const t = await getFvTickets({ start: iso(s), end: iso(e) });
    const prev = (await fbGetRetry('/rdg/fvTickets')) || {};
    const merged = Object.assign({}, prev.byVenueDate || {});
    Object.keys(t.byVenueDate).forEach(v => { merged[v] = Object.assign({}, merged[v] || {}, t.byVenueDate[v]); });
    const tc = await fbPutRetry('/rdg/fvTickets', { updatedAt: new Date().toISOString(), byVenueDate: merged, errors: t.errors || [] });
    log(`Firebase fvTickets HTTP ${tc} - ${Object.values(t.byVenueDate).reduce((n, m) => n + Object.keys(m).length, 0)} nights${(t.errors || []).length ? ' - errors: ' + t.errors.join(' | ') : ''}`);
  } catch (err) {
    log(`FV tickets non-fatal: ${err.code || err.message}`);
  }

  const statusCode = await fbPutRetry('/rdg/scrapeStatus/fourvenues', {
    ok: true,
    at: new Date().toISOString(),
    miamiDay: miamiToday(),
    eventCount,
    revenueSum: Math.round(revenueSum),
    pacing,
    period: pulled.period,
    errors: pulled.errors || [],
    schedule: 'One automatic pull at 9:30 ET. Any other pull is manual.',
    what: 'FourVenues Integrations API (accepted + not-completed price) → Firebase forecastLive'
  });
  log(`Firebase scrapeStatus/fourvenues HTTP ${statusCode}`);
  log('Done.');
})().catch(err => {
  console.error(err);
  process.exit(1);
});
