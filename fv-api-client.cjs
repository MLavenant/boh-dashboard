/**
 * FourVenues Integrations API client (Auth v2: X-Api-Key).
 * Forecast rule: sum booking.price for status accepted | not-completed.
 *
 * Env (never commit keys):
 *   FV_API_KEY_MILA
 *   FV_API_KEY_CASA_NEOS
 *   FV_API_KEY_CASA_NEOS_BC
 *   FV_API_KEY_AVA (optional)
 */
'use strict';

const BASE = process.env.FV_API_BASE || 'https://api.fourvenues.com/integrations';

const VENUES = [
  {
    key: 'mila_lounge',
    name: 'MILA Lounge',
    envKey: 'FV_API_KEY_MILA',
    slug: 'mila1',
    id: 'Mmgkyvi0903mo01cm3vxg0phrtTEPpSM'
  },
  {
    key: 'casa_neos_lounge',
    name: 'Casa Neos Lounge',
    envKey: 'FV_API_KEY_CASA_NEOS',
    slug: 'casa-neos-lounge',
    id: 'mrph20a941lojvdykvq598p0b8j3576j'
  },
  {
    key: 'casa_neos_bc',
    name: 'Casa Neos Beach Club',
    envKey: 'FV_API_KEY_CASA_NEOS_BC',
    slug: 'casa-neos1',
    id: 'lah0f2isk8qmsg0zapu016rarffvp0xz'
  },
  {
    key: 'ava_lounge',
    name: 'AVA Lounge',
    envKey: 'FV_API_KEY_AVA',
    slug: 'ava',
    id: null,
    optional: true
  }
];

function tryLoadDotenv() {
  try {
    const path = require('path');
    require('dotenv').config({ path: path.join(__dirname, '.env') });
  } catch (_) {}
}

function getApiKey(venue) {
  tryLoadDotenv();
  const key = String(process.env[venue.envKey] || '').trim();
  return key || null;
}

function venuesWithKeys({ includeOptional = false } = {}) {
  return VENUES.filter(v => {
    if (v.optional && !includeOptional) return false;
    return !!getApiKey(v);
  });
}

function resolveVenue(venueKeyOrName) {
  if (!venueKeyOrName || venueKeyOrName === 'all') return null;
  const q = String(venueKeyOrName).toLowerCase();
  return VENUES.find(v =>
    v.key === q ||
    v.name.toLowerCase() === q ||
    (v.slug && v.slug === q)
  ) || null;
}

const FV_CACHE_TTL_MS = 10 * 60 * 1000;
const _fvCache = new Map();
const _fvInFlight = new Map();
let _fvCallCount = 0;

function parseRetryAfterMs(headerVal) {
  if (!headerVal) return null;
  const secs = Number(headerVal);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 60000);
  const dt = Date.parse(headerVal);
  if (Number.isFinite(dt)) return Math.min(Math.max(dt - Date.now(), 0), 60000);
  return null;
}

async function apiGet(apiKey, pathAndQuery, { retries = 3, bypassCache = false } = {}) {
  const url = pathAndQuery.startsWith('http') ? pathAndQuery : `${BASE}${pathAndQuery}`;
  const cacheKey = `${String(apiKey || '').slice(-8)}|${url}`;
  const now = Date.now();
  if (!bypassCache) {
    const hit = _fvCache.get(cacheKey);
    if (hit && hit.exp > now) return hit.data;
    if (_fvInFlight.has(cacheKey)) return _fvInFlight.get(cacheKey);
  }
  const job = (async () => {
    let lastErr = null;
    for (let attempt = 1; attempt <= retries; attempt++) {
      _fvCallCount++;
      const callNum = _fvCallCount;
      const ts = new Date().toISOString();
      try {
        const res = await fetch(url, {
          headers: {
            'X-Api-Key': apiKey,
            Accept: 'application/json'
          }
        });
        console.log(`[FV-API] ${ts} GET ${pathAndQuery} -> ${res.status} (#${callNum})`);
        const text = await res.text();
        let data = null;
        try { data = JSON.parse(text); } catch (_) { data = { raw: text }; }
        if (!res.ok) {
          const msg = (data && (data.error || data.message)) || text.slice(0, 200);
          const err = new Error(`FourVenues API ${res.status} ${pathAndQuery}: ${msg}`);
          err.status = res.status;
          /* Retry only 429 or 5xx with exponential backoff (respecting Retry-After); max 3 attempts. */
          if ((res.status === 429 || res.status >= 500) && attempt < retries) {
            const raMs = parseRetryAfterMs(res.headers && res.headers.get && res.headers.get('retry-after'));
            const waitMs = raMs != null ? raMs : (1000 * Math.pow(2, attempt - 1));
            await new Promise(r => setTimeout(r, waitMs));
            lastErr = err;
            continue;
          }
          throw err;
        }
        _fvCache.set(cacheKey, { data, exp: Date.now() + FV_CACHE_TTL_MS });
        return data;
      } catch (e) {
        lastErr = e;
        /* Do not retry 4xx client errors (other than 429 handled above). */
        if (e && e.status && e.status >= 400 && e.status < 500 && e.status !== 429) throw e;
        if (attempt >= retries) throw e;
        await new Promise(r => setTimeout(r, 1000 * Math.pow(2, attempt - 1)));
      }
    }
    throw lastErr || new Error('FourVenues API failed');
  })();
  if (!bypassCache) _fvInFlight.set(cacheKey, job);
  try {
    return await job;
  } finally {
    if (!bypassCache) _fvInFlight.delete(cacheKey);
  }
}

function isoDate(d) {
  if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}/.test(d)) return d.slice(0, 10);
  const x = d instanceof Date ? d : new Date(d);
  return x.toISOString().slice(0, 10);
}

/** Default window: last 7 days through +30 days (morning-stable; was +40 then +21). */
function defaultDateRange(now = new Date()) {
  const start = new Date(now);
  start.setDate(start.getDate() - 7);
  const end = new Date(now);
  end.setDate(end.getDate() + 30);
  return { start: isoDate(start), end: isoDate(end) };
}

async function listEvents(venue, { start, end } = {}) {
  const range = { start: start || defaultDateRange().start, end: end || defaultDateRange().end };
  const apiKey = getApiKey(venue);
  if (!apiKey) throw new Error(`Missing ${venue.envKey} for ${venue.name}`);
  const data = await apiGet(apiKey, `/events/?start=${encodeURIComponent(range.start)}&end=${encodeURIComponent(range.end)}`);
  return { venue: venue.name, venueKey: venue.key, ...range, events: data.data || [] };
}

/** Inclusive YYYY-MM-DD day list (UTC date math on calendar strings). */
function eachDateInclusive(start, end) {
  const out = [];
  const s = isoDate(start);
  const e = isoDate(end);
  const cur = new Date(s + 'T12:00:00Z');
  const last = new Date(e + 'T12:00:00Z');
  while (cur <= last) {
    out.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return out;
}

/**
 * List bookings for a venue.
 * Prefer per-day `?date=` — FourVenues `start_date`/`end_date` often returns a
 * truncated/incomplete set (e.g. Marian 7/25 showed ~$3k instead of $13.5k accepted).
 */
async function listBookings(venue, { start, end, date } = {}) {
  const apiKey = getApiKey(venue);
  if (!apiKey) throw new Error(`Missing ${venue.envKey} for ${venue.name}`);

  if (date) {
    const data = await apiGet(apiKey, `/bookings/?date=${encodeURIComponent(isoDate(date))}`);
    return { venue: venue.name, venueKey: venue.key, bookings: data.data || [] };
  }

  const range = { start: start || defaultDateRange().start, end: end || defaultDateRange().end };
  const days = eachDateInclusive(range.start, range.end);
  const byId = new Map();
  for (const day of days) {
    const data = await apiGet(apiKey, `/bookings/?date=${encodeURIComponent(day)}`);
    for (const b of data.data || []) {
      const id = b._id || b.id || `${b.event_id}|${b.date}|${b.price}|${b.status}|${b.local_date}`;
      byId.set(id, b);
    }
  }
  return { venue: venue.name, venueKey: venue.key, bookings: [...byId.values()] };
}

function isCountableStatus(status) {
  const e = String(status || '').toLowerCase().trim().replace(/_/g, '-');
  return e === 'accepted' || e === 'not-completed' || e === 'not completed';
}

function bookingEventDate(b) {
  if (b.date) return isoDate(b.date);
  if (b.local_date && /^\d{4}-\d{2}-\d{2}/.test(b.local_date)) return b.local_date.slice(0, 10);
  return null;
}

/**
 * Export-equivalent forecast rows from bookings.
 * Metric: sum(price) where status in accepted | not-completed.
 */
function forecastFromBookings(venue, bookings) {
  const map = new Map();
  for (const b of bookings || []) {
    if (!isCountableStatus(b.status || b.state)) continue;
    const date = bookingEventDate(b);
    if (!date) continue;
    const dj = String(b.event_name || '').trim() || 'Event';
    const key = `${date}|${dj}`;
    if (!map.has(key)) {
      map.set(key, {
        venue: venue.name,
        venueKey: venue.key,
        date,
        dj,
        totalRevenue: 0,
        bookings: 0,
        eventId: b.event_id || null
      });
    }
    const g = map.get(key);
    g.totalRevenue += Number(b.price) || 0;
    g.bookings += 1;
    if (!g.eventId && b.event_id) g.eventId = b.event_id;
  }
  return [...map.values()]
    .map(g => ({
      ...g,
      totalRevenue: Math.round(g.totalRevenue * 100) / 100,
      source: 'fourvenues_integrations_api',
      hasData: true
    }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.dj.localeCompare(b.dj));
}

async function getForecastActuals({ venue = 'all', start, end } = {}) {
  const range = {
    start: start || defaultDateRange().start,
    end: end || defaultDateRange().end
  };
  const want = venue && venue !== 'all'
    ? [resolveVenue(venue)].filter(Boolean)
    : venuesWithKeys({ includeOptional: false });

  if (!want.length) {
    throw new Error('No FourVenues API keys configured (set FV_API_KEY_MILA / FV_API_KEY_CASA_NEOS / FV_API_KEY_CASA_NEOS_BC)');
  }

  const perVenue = [];
  const forecastRows = [];
  const errors = [];

  for (const v of want) {
    try {
      const { bookings } = await listBookings(v, range);
      const rows = forecastFromBookings(v, bookings);
      perVenue.push({
        venue: v.name,
        venueKey: v.key,
        bookingCount: bookings.length,
        eventCount: rows.length,
        revenueSum: rows.reduce((s, r) => s + r.totalRevenue, 0)
      });
      forecastRows.push(...rows);
    } catch (e) {
      errors.push({ venue: v.name, venueKey: v.key, error: e.message });
    }
  }

  return {
    pulledAt: new Date().toISOString(),
    period: { ...range, label: 'Integrations API bookings (accepted + not-completed price)' },
    perVenue,
    forecastRows,
    errors
  };
}

/** Art Basel. Beach Club and CN Lounge are Friday–Sunday. MILA Lounge is Tuesday–Sunday. */
const BASEL_WEEKEND = ['2026-12-04', '2026-12-05', '2026-12-06'];
const BASEL_TRACKER = {
  venueKeys: ['casa_neos_bc', 'mila_lounge', 'casa_neos_lounge'],
  label: 'Art Basel',
  dates: BASEL_WEEKEND,
  venueDates: {
    casa_neos_bc: BASEL_WEEKEND,
    casa_neos_lounge: BASEL_WEEKEND,
    mila_lounge: ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06']
  }
};

function baselDatesFor(venue, cfg = BASEL_TRACKER) {
  const custom = cfg.venueDates && cfg.venueDates[venue.key];
  return (custom && custom.length) ? custom : cfg.dates;
}

function baselUnionDates(cfg = BASEL_TRACKER) {
  const set = new Set();
  for (const key of cfg.venueKeys) {
    for (const date of (cfg.venueDates && cfg.venueDates[key]) || cfg.dates) set.add(date);
  }
  return [...set].sort();
}

function referrerDisplayName(user) {
  const profile = (user && user.profile) || {};
  const first = String(profile.name || '').trim();
  const last = String(profile.last_name || '').trim();
  if (first && last && first.toLowerCase().indexOf(last.toLowerCase()) === -1) return (first + ' ' + last).trim();
  return first || last || '';
}

function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }

/** One reservation can hold several spaces, named in space_name and separated by commas ("51, 52, 53" = 3 tables). Dollars stay the reservation price. */
function bookingTables(b) {
  const parts = String((b && b.space_name) || '').split(',').map(s => s.trim()).filter(Boolean);
  return parts.length || 1;
}

/**
 * Sales channel from FourVenues' booking.source (web | pro) and whether a referrer is credited.
 *   direct   = web, no referrer (guest booked online on their own)
 *   webRef   = web, with a referrer
 *   pro      = created in FourVenues PRO, with a referrer
 *   proNoRef = created in FourVenues PRO, no referrer
 *   other    = source missing or unknown
 */
function bookingChannel(b) {
  const src = String((b && b.source) || '').toLowerCase().trim();
  const hasRef = !!(b && b.referral_id);
  if (src === 'web') return hasRef ? 'webRef' : 'direct';
  if (src === 'pro') return hasRef ? 'pro' : 'proNoRef';
  return 'other';
}

function addCell(map, key, price, tables) {
  if (!map[key]) map[key] = { revenue: 0, bookings: 0 };
  map[key].revenue += price;
  map[key].bookings += tables;
}

function roundCells(map) {
  return Object.fromEntries(Object.entries(map).map(([k, c]) => [k, { revenue: round2(c.revenue), bookings: c.bookings }]));
}

async function baselVenue(venue, cfg = BASEL_TRACKER) {
  const apiKey = getApiKey(venue);
  if (!apiKey) throw new Error(`Missing ${venue.envKey}`);
  const names = new Map();
  try {
    const usersData = await apiGet(apiKey, '/users/');
    for (const user of (usersData && usersData.data) || []) {
      const label = referrerDisplayName(user);
      if (user && user._id && label) names.set(user._id, label);
    }
  } catch (e) { /* names fall back to "Unknown referrer" */ }
  const nights = [];
  const channels = {};
  const refMap = new Map();
  const dates = baselDatesFor(venue, cfg);
  // Forecast rule (same as getForecastActuals): one range pull, deduped by booking id,
  // bucketed by the booking's own event date. Keeps NYE tracker dollars equal to the forecast.
  let bookingsByDate = null;
  if (cfg.bucketByEventDate && dates.length) {
    const { bookings } = await listBookings(venue, { start: dates[0], end: dates[dates.length - 1] });
    bookingsByDate = new Map(dates.map(d => [d, []]));
    for (const b of bookings || []) {
      const d = bookingEventDate(b);
      if (bookingsByDate.has(d)) bookingsByDate.get(d).push(b);
    }
  }
  for (const date of dates) {
    let bookings;
    if (bookingsByDate) bookings = bookingsByDate.get(date) || [];
    else ({ bookings } = await listBookings(venue, { date }));
    const keep = (bookings || []).filter(b => isCountableStatus(b.status || b.state));
    const djs = [...new Set(keep.map(b => String(b.event_name || '').trim()).filter(Boolean))];
    let revenue = 0;
    let tables = 0;
    for (const b of keep) {
      const price = Number(b.price) || 0;
      const nTables = bookingTables(b);
      revenue += price;
      tables += nTables;
      const name = b.referral_id ? (names.get(b.referral_id) || 'Unknown referrer') : 'No referrer';
      if (!refMap.has(name)) refMap.set(name, { name, totalRevenue: 0, bookings: 0, byDate: {} });
      const group = refMap.get(name);
      group.totalRevenue += price;
      group.bookings += nTables;
      addCell(group.byDate, date, price, nTables);
      addCell(channels, bookingChannel(b), price, nTables);
    }
    nights.push({ date, dj: djs.join(' / ') || 'TBD', totalRevenue: round2(revenue), bookings: tables });
  }
  const referrers = [...refMap.values()].map(g => ({
    name: g.name, totalRevenue: round2(g.totalRevenue), bookings: g.bookings, byDate: roundCells(g.byDate)
  })).sort((a, b) => (b.totalRevenue - a.totalRevenue) || a.name.localeCompare(b.name));
  return {
    key: venue.key,
    name: venue.name,
    totalRevenue: round2(nights.reduce((s, n) => s + n.totalRevenue, 0)),
    totalBookings: nights.reduce((s, n) => s + n.bookings, 0),
    nights,
    referrers,
    channels: roundCells(channels)
  };
}

/** NYE 2026-2027: MILA Mon Dec 28 - Sat Jan 2, Casa Neos Lounge Tue Dec 29 - Sun Jan 3, Beach Club NYE (Dec 30 - Jan 3). */
const NYE_TRACKER = {
  venueKeys: ['mila_lounge', 'casa_neos_lounge', 'casa_neos_bc'],
  label: 'NYE 2026-2027',
  venueName: 'All NYE venues',
  bucketByEventDate: true,
  dates: ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03'],
  venueDates: {
    mila_lounge: ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02'],
    casa_neos_lounge: ['2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03'],
    casa_neos_bc: ['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03']
  }
};

async function getNyeTracker() { return buildReferralTracker(NYE_TRACKER); }


/**
 * Basel sales per venue, same rule as forecast (accepted + not-completed price),
 * plus a breakdown by FourVenues referrer (referral_id → user name). Top-level fields
 * are the all-venue rollup; `venues` holds each venue's own nights and referrers.
 * MILA Lounge covers Tuesday–Sunday. Beach Club and CN Lounge stay Friday–Sunday.
 */
async function buildReferralTracker(cfg) {
  const venues = [];
  const errors = [];
  for (const key of cfg.venueKeys) {
    const venue = VENUES.find(v => v.key === key);
    if (!venue) continue;
    try {
      venues.push(await baselVenue(venue, cfg));
    } catch (e) {
      errors.push({ key: venue.key, name: venue.name, error: e.message });
    }
  }
  if (!venues.length) throw new Error(`${cfg.label} tracker: no venue could be pulled`);

  const dates = baselUnionDates(cfg);
  const nights = dates.map(date => {
    const byVenue = {};
    let revenue = 0, bookings = 0;
    for (const v of venues) {
      const n = v.nights.find(x => x.date === date);
      if (!n) continue;
      byVenue[v.key] = { dj: n.dj, revenue: n.totalRevenue, bookings: n.bookings };
      revenue += n.totalRevenue;
      bookings += n.bookings;
    }
    return { date, totalRevenue: round2(revenue), bookings, byVenue };
  });

  const refMap = new Map();
  for (const v of venues) {
    for (const r of v.referrers) {
      if (!refMap.has(r.name)) refMap.set(r.name, { name: r.name, totalRevenue: 0, bookings: 0, byDate: {}, byVenue: {} });
      const g = refMap.get(r.name);
      g.totalRevenue += r.totalRevenue;
      g.bookings += r.bookings;
      g.byVenue[v.key] = { revenue: r.totalRevenue, bookings: r.bookings };
      for (const [date, c] of Object.entries(r.byDate || {})) {
        if (!g.byDate[date]) g.byDate[date] = { revenue: 0, bookings: 0 };
        g.byDate[date].revenue += c.revenue;
        g.byDate[date].bookings += c.bookings;
      }
    }
  }
  const referrers = [...refMap.values()].map(g => ({
    name: g.name, totalRevenue: round2(g.totalRevenue), bookings: g.bookings,
    byDate: roundCells(g.byDate), byVenue: roundCells(g.byVenue)
  })).sort((a, b) => (b.totalRevenue - a.totalRevenue) || a.name.localeCompare(b.name));

  const channelMap = {};
  for (const v of venues) {
    for (const [k, c] of Object.entries(v.channels || {})) {
      if (!channelMap[k]) channelMap[k] = { revenue: 0, bookings: 0 };
      channelMap[k].revenue += c.revenue;
      channelMap[k].bookings += c.bookings;
    }
  }

  return {
    updatedAt: new Date().toISOString(),
    venue: cfg.venueName || 'All venues',
    label: cfg.label,
    dates: dates,
    methodology: 'FourVenues price · accepted + not completed',
    totalRevenue: round2(venues.reduce((s, v) => s + v.totalRevenue, 0)),
    totalBookings: venues.reduce((s, v) => s + v.totalBookings, 0),
    nights,
    referrers,
    channels: roundCells(channelMap),
    venues,
    errors
  };
}

async function getBaselTracker() { return buildReferralTracker(BASEL_TRACKER); }

/** Ticket statuses that are not a sale (cancelled, refunded, never paid). */
const TICKET_DEAD = new Set(['cancelled', 'canceled', 'refunded', 'expired', 'rejected', 'pending', 'failed', 'deleted']);

/** All tickets of one FourVenues event, de-duplicated; follows pages when the API paginates. */
async function listEventTickets(apiKey, eventId) {
  const seen = new Map();
  for (let page = 1; page <= 30; page++) {
    const qs = page === 1 ? '' : `&page=${page}`;
    let data;
    try { data = await apiGet(apiKey, `/tickets/?event_id=${encodeURIComponent(eventId)}${qs}`); }
    catch (e) { if (page === 1) throw e; break; }
    const rows = (data && data.data) || [];
    let added = 0;
    for (const t of rows) {
      const id = t._id || t.id || t.code;
      if (id && !seen.has(id)) { seen.set(id, t); added++; }
    }
    if (!rows.length || !added) break;
  }
  return [...seen.values()];
}

/**
 * Ticket sales per venue night, straight from FourVenues (what was sold online and at the box office), net of refunds.
 * Returns { venueName: { 'YYYY-MM-DD': { sales, count, events } } } for events in [start, end].
 */
async function getFvTickets({ start, end } = {}) {
  const out = {};
  const errors = [];
  for (const venue of venuesWithKeys()) {
    const apiKey = getApiKey(venue);
    const byDate = {};
    try {
      const ev = await listEvents(venue, { start, end });
      for (const e of ev.events || []) {
        const id = e._id || e.id;
        if (!id || e.date == null) continue;
        const date = new Date(Number(e.date) * 1000).toISOString().slice(0, 10);
        let sales = 0, count = 0;
        try {
          for (const t of await listEventTickets(apiKey, id)) {
            if (TICKET_DEAD.has(String(t.status || '').toLowerCase())) continue;
            const gross = Number(t.raised != null ? t.raised : t.price) || 0;
            const net = gross - (Number(t.refunded) || 0);
            if (net <= 0) continue;
            sales += net;
            count += Number(t.for) || 1;
          }
        } catch (err) { errors.push(`${venue.name} ${date}: ${err.message}`); continue; }
        const cell = byDate[date] || (byDate[date] = { sales: 0, count: 0, events: 0 });
        cell.sales = Math.round((cell.sales + sales) * 100) / 100;
        cell.count += count;
        cell.events += 1;
      }
    } catch (err) { errors.push(`${venue.name}: ${err.message}`); }
    out[venue.name] = byDate;
  }
  return { byVenueDate: out, errors };
}

module.exports = {
  listEventTickets,
  getFvTickets,
  BASE,
  VENUES,
  getApiKey,
  venuesWithKeys,
  resolveVenue,
  listEvents,
  listBookings,
  forecastFromBookings,
  getForecastActuals,
  getBaselTracker,
  getNyeTracker,
  NYE_TRACKER,
  isCountableStatus,
  defaultDateRange,
  isoDate,
  eachDateInclusive
};
