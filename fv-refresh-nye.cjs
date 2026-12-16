/**
 * FourVenues → Firebase rdg/nyeTracker only.
 * Does not write forecastLive or the daily FourVenues status.
 *
 *   node fv-refresh-nye.cjs
 */
'use strict';

const https = require('https');
const { getNyeTracker, venuesWithKeys } = require('./fv-api-client.cjs');

const FB_DB = 'rdg-dj-dashboard-default-rtdb.firebaseio.com';

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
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
      r.on('end', () => {
        if (r.statusCode < 200 || r.statusCode >= 300) {
          return rej(new Error(`Firebase PUT ${fbPath} HTTP ${r.statusCode} ${d.slice(0, 180)}`));
        }
        res(r.statusCode);
      });
    });
    req.on('error', rej);
    req.write(body);
    req.end();
  });
}

function fbGet(fbPath) {
  return new Promise((res, rej) => {
    https.get({ hostname: FB_DB, path: fbPath + '.json' }, r => {
      let d = '';
      r.on('data', c => d += c);
      r.on('end', () => {
        if (r.statusCode < 200 || r.statusCode >= 300) {
          return rej(new Error(`Firebase GET ${fbPath} HTTP ${r.statusCode}`));
        }
        try { res(JSON.parse(d)); } catch (e) { rej(e); }
      });
    }).on('error', rej);
  });
}

const VENUE_KEY_BY_NAME = {
  'Casa Neos Beach Club': 'casa_neos_bc',
  'Casa Neos Lounge': 'casa_neos_lounge',
  'MILA Lounge': 'mila_lounge'
};
const round2 = n => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Align NYE tracker dollars and bookings to the Forecast snapshot (rdg/forecastLive),
 * per venue and night, so the NYE tracker and the Forecast show the same numbers.
 * Referrer and channel breakdowns keep the live FourVenues pull.
 */
async function alignToForecast(basel, cfg) {
  const live = await fbGet('/rdg/forecastLive/events');
  if (!live || typeof live !== 'object') throw new Error('forecastLive has no events; NYE tracker not aligned');

  // Forecast stores each booking under a venue-date key and a venue-date-DJ key. Dedupe by DJ.
  const agg = new Map();
  for (const ev of Object.values(live)) {
    const venueKey = ev && VENUE_KEY_BY_NAME[ev.venue];
    if (!venueKey || !ev.date) continue;
    const id = `${venueKey}|${ev.date}`;
    if (!agg.has(id)) agg.set(id, new Map());
    const djs = agg.get(id);
    const dj = String(ev.dj || 'TBD');
    djs.set(dj, { revenue: round2(ev.totalRevenue), bookings: Number(ev.bookedTables) || 0 });
  }
  const snapshot = (venueKey, date) => {
    const djs = agg.get(`${venueKey}|${date}`);
    const out = { revenue: 0, bookings: 0, dj: 'TBD' };
    if (!djs) return out;
    const names = [];
    for (const [dj, c] of djs) {
      out.revenue += c.revenue;
      out.bookings += c.bookings;
      if (c.revenue || c.bookings) names.push(dj);
    }
    out.revenue = round2(out.revenue);
    out.dj = names.join(' / ') || 'TBD';
    return out;
  };

  let changed = 0;
  for (const v of basel.venues) {
    const dates = (cfg.venueDates && cfg.venueDates[v.key]) || [];
    for (const date of dates) {
      const s = snapshot(v.key, date);
      let n = v.nights.find(x => x.date === date);
      if (!n) { n = { date, dj: 'TBD', totalRevenue: 0, bookings: 0 }; v.nights.push(n); }
      if (n.totalRevenue !== s.revenue || n.bookings !== s.bookings) changed++;
      n.dj = s.dj;
      n.totalRevenue = s.revenue;
      n.bookings = s.bookings;
    }
    v.nights.sort((a, b) => a.date.localeCompare(b.date));
    v.totalRevenue = round2(v.nights.reduce((t, n) => t + n.totalRevenue, 0));
    v.totalBookings = v.nights.reduce((t, n) => t + n.bookings, 0);
  }

  // Rebuild the all-venue rollup from the aligned venues.
  basel.nights = cfg.dates.map(date => {
    const byVenue = {};
    let revenue = 0, bookings = 0;
    for (const v of basel.venues) {
      const n = v.nights.find(x => x.date === date);
      if (!n) continue;
      byVenue[v.key] = { dj: n.dj, revenue: n.totalRevenue, bookings: n.bookings };
      revenue += n.totalRevenue;
      bookings += n.bookings;
    }
    return { date, totalRevenue: round2(revenue), bookings, byVenue };
  });
  basel.totalRevenue = round2(basel.venues.reduce((t, v) => t + v.totalRevenue, 0));
  basel.totalBookings = basel.venues.reduce((t, v) => t + v.totalBookings, 0);
  basel.alignedTo = { source: 'rdg/forecastLive', nightsChanged: changed, at: new Date().toISOString() };
  return basel;
}

(async () => {
  log('=== FourVenues NYE tracker only ===');
  const ready = venuesWithKeys({ includeOptional: false });
  log(`API keys present: ${ready.map(v => v.key).join(', ') || '(none)'}`);
  if (!ready.length) {
    throw new Error('Missing FV_API_KEY_MILA / FV_API_KEY_CASA_NEOS / FV_API_KEY_CASA_NEOS_BC');
  }

  const basel = await getNyeTracker();
  for (const err of basel.errors || []) log(`ERROR ${err.name}: ${err.error}`);
  if ((basel.errors || []).length) {
    throw new Error('NYE tracker left a venue out, so Firebase was not updated');
  }
  for (const v of basel.venues || []) {
    log(`${v.name}: ${v.totalBookings} tables · $${Math.round(v.totalRevenue).toLocaleString()} · ${(v.nights || []).length} nights`);
  }

  const { NYE_TRACKER } = require('./fv-api-client.cjs');
  await alignToForecast(basel, NYE_TRACKER);
  log(`Aligned to forecastLive · ${basel.alignedTo.nightsChanged} venue-nights changed · $${Math.round(basel.totalRevenue).toLocaleString()}`);

  const code = await fbPut('/rdg/nyeTracker', basel);
  log(`Firebase nyeTracker HTTP ${code} · ${basel.dates[0]}–${basel.dates[basel.dates.length - 1]} · $${Math.round(basel.totalRevenue).toLocaleString()} · ${basel.referrers.length} referrers`);
  log('Done.');
})().catch(err => {
  console.error(err);
  process.exit(1);
});
