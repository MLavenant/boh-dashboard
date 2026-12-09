/**
 * Night DATA saver.
 *
 * Saves, for every night, the facts that must never move later:
 *   nightData/<Venue_YYYY-MM-DD>/toast      Toast tables sold, sales, tiers (Excel methodology)
 *   nightData/<Venue_YYYY-MM-DD>/fv         FourVenues tables sold, price, tier mix, when sold
 *   nightDetail/<Venue_YYYY-MM-DD>/toast    Toast sales for each table
 *   nightDetail/<Venue_YYYY-MM-DD>/fv       every FourVenues booking (price, tables, when sold)
 *
 * These live at the database root, outside rdg/, so the dashboard's big rdg listener never downloads them.
 *
 * The dashboard writes the target and actual side of each night (ROI target, BS target, BS actual,
 * ROI actual) into the same node, and the DATA page reads all of it.
 *
 * Usage:
 *   node night-data.cjs                          last 10 nights (through yesterday)
 *   node night-data.cjs --from 2025-01-01 --to 2026-11-30
 *   node night-data.cjs --days 45 --venues casa_neos,mm_mila
 *   node night-data.cjs --no-fv                  Toast only
 *   node night-data.cjs --no-toast               FourVenues only
 *   node night-data.cjs --force                  also re-read nights already marked final
 *   node night-data.cjs --dry                    print, do not write
 *
 * Nights older than 3 days are marked final and are never rewritten (unless --force).
 */
'use strict';

const https = require('https');
const crypto = require('crypto');
const toast = require('./toast-bs-update.cjs');
const { BS_CONFIG, getVipTierMap, isOperatingDay } = require('./bs-config.cjs');

let fvClient = null;
try { fvClient = require('./fv-api-client.cjs'); } catch (e) { /* FourVenues is optional */ }

const FB_DB = 'rdg-dj-dashboard-default-rtdb.firebaseio.com';
const FINAL_AFTER_DAYS = 3;

/* Toast venue key -> FourVenues venue key. */
const FV_KEY_FOR = { casa_neos: 'casa_neos_bc', mm_mila: 'mila_lounge', casa_neos_lounge: 'casa_neos_lounge' };

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return (v == null || String(v).startsWith('--')) ? true : v;
}
const flag = name => process.argv.includes('--' + name);

function log(m) { toast.log(m); }

function fbRequest(method, fbPath, payload) {
  return new Promise(resolve => {
    const body = payload === undefined ? null : JSON.stringify(payload);
    const req = https.request({
      hostname: FB_DB, path: fbPath + '.json', method,
      headers: body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}
    }, r => {
      let d = '';
      r.on('data', c => d += c);
      r.on('end', () => {
        let data = null;
        try { data = d ? JSON.parse(d) : null; } catch (e) { data = null; }
        resolve({ status: r.statusCode || 0, data });
      });
    });
    req.on('error', () => resolve({ status: 0, data: null }));
    if (body) req.write(body);
    req.end();
  });
}

async function fbWrite(method, fbPath, payload, tries = 4) {
  let last = { status: 0 };
  for (let i = 0; i < tries; i++) {
    last = await fbRequest(method, fbPath, payload);
    if (last.status >= 200 && last.status < 300) return last;
    await toast.sleep(400 * (i + 1));
  }
  return last;
}

function dayList(from, to) {
  const out = [];
  for (let d = from; d <= to; d = toast.shift(d, 1)) out.push(d);
  return out;
}

function nightKey(label, date) { return toast.eventKey(label, date); }

function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }

/** table name -> tier name for that date's floor plan. */
function tableTierMap(venueKey, date) {
  const out = {};
  const tm = getVipTierMap(venueKey, date) || {};
  Object.keys(tm).forEach(tier => { [...tm[tier].tables].forEach(t => { out[t] = tier; }); });
  return out;
}
function tierMins(venueKey, date) {
  const out = {};
  const tm = getVipTierMap(venueKey, date) || {};
  Object.keys(tm).forEach(tier => { out[tier] = tm[tier].minPerTable || 0; });
  return out;
}

/* ---------- Toast ---------- */
function toastRecord(venueKey, date, night, today) {
  const byTable = (night && night._byTable) || {};
  const tierOf = tableTierMap(venueKey, date);
  const tables = {};
  const tableTier = {};
  Object.keys(byTable).forEach(t => {
    const v = round2(byTable[t]);
    if (!(v > 0)) return;
    tables[t] = v;
    tableTier[t] = tierOf[t] || 'Other';
  });
  const final = date <= toast.shift(today, -FINAL_AFTER_DAYS);
  const capturedAt = new Date().toISOString();
  return {
    summary: {
      source: 'toast_api',
      capturedAt,
      final,
      bsTotal: round2(night.totalRevenue != null ? night.totalRevenue : 0),
      tablesSold: night.bsTablesSold != null ? night.bsTablesSold : Object.keys(tables).length,
      ticketSales: round2(night.ticketSales || 0),
      ticketCount: night.ticketCount || 0,
      vipSold: night.vipSoldTables || 0,
      vipTotal: night.totalTables || 0,
      tiers: night.tierSummary || {}
    },
    detail: { capturedAt, tables, tableTier }
  };
}

/* ---------- FourVenues ---------- */
const CREATED_KEYS = ['created_at', 'createdAt', 'created', 'date_created', 'creation_date', 'inserted_at', 'booked_at', 'booking_date', 'timestamp'];
const PII_KEY = /name|email|phone|mail|tel|mobile|address|birth|document|dni|passport|instagram|note|comment|guest|client|user|customer|member|owner|code|token|url|link/i;

function looksLikeDate(v) {
  if (typeof v === 'number') return v > 1e9 && v < 4e12;
  if (typeof v !== 'string') return false;
  return /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2})?/.test(v);
}
function isoOf(v) {
  if (typeof v === 'number') return new Date(v < 1e12 ? v * 1000 : v).toISOString();
  const d = new Date(v);
  return isNaN(d) ? String(v) : d.toISOString();
}

function ownerHash(b) {
  const raw = String(b.name || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const key = (raw && raw.length >= 2 && !/^(walk\s*-?\s*in|guest|vip|table|tbd|n\/a|unknown)$/i.test(raw))
    ? 'n:' + raw
    : (b.client_id ? 'c:' + String(b.client_id).trim() : '');
  if (!key) return '';
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 10);
}

function compactBooking(b, tierOf) {
  const spaces = String(b.space_name || '').split(',').map(s => s.trim()).filter(Boolean);
  const price = Number(b.price) || 0;
  let created = null;
  for (const k of CREATED_KEYS) {
    if (b[k] != null && looksLikeDate(b[k])) { created = isoOf(b[k]); break; }
  }
  /* Everything else numeric / yes-no / date-like is kept (no names, no contact details). */
  const x = {};
  Object.keys(b).forEach(k => {
    if (k === 'price' || k === 'status' || k === 'space_name' || k === '_id' || k === 'id') return;
    if (PII_KEY.test(k) && !/created|updated|paid/i.test(k)) return;
    const v = b[k];
    if (typeof v === 'number' || typeof v === 'boolean') x[k] = v;
    else if (looksLikeDate(v)) x[k] = isoOf(v);
  });
  const per = spaces.length ? price / spaces.length : price;
  return {
    id: String(b._id || b.id || ''),
    ownerKey: ownerHash(b),
    status: String(b.status || b.state || ''),
    price: round2(price),
    spaces,
    perTable: round2(per),
    tiers: spaces.map(s => tierOf[s] || 'Other'),
    event: String(b.event_name || ''),
    zone: String(b.zone_name || ''),
    rate: String(b.rate_slug || ''),
    channel: String(b.source || ''),
    hasRef: !!b.referral_id,
    created,
    x
  };
}

function fvRecord(venueKey, date, bookings, today) {
  const tierOf = tableTierMap(venueKey, date);
  const mins = tierMins(venueKey, date);
  const list = (bookings || []).map(b => compactBooking(b, tierOf));
  const countable = list.filter(b => fvClient.isCountableStatus(b.status));

  /* Join multiple tables owned by the same guest (same ownerKey) or booked together on one booking
     so one table never skews FV or Toast averages while its sibling table carries $0. */
  const groupsByKey = {};
  countable.forEach(b => {
    const gk = b.ownerKey ? ('o:' + b.ownerKey) : ('b:' + b.id);
    if (!groupsByKey[gk]) groupsByKey[gk] = { bookings: [], tables: [], price: 0 };
    groupsByKey[gk].bookings.push(b);
    groupsByKey[gk].price += b.price;
    b.spaces.forEach(s => { if (groupsByKey[gk].tables.indexOf(s) < 0) groupsByKey[gk].tables.push(s); });
  });
  const joinedGroups = [];
  Object.keys(groupsByKey).forEach(gk => {
    const g = groupsByKey[gk];
    if (g.tables.length > 1) {
      const per = round2(g.price / g.tables.length);
      g.bookings.forEach(b => {
        b.perTable = per;
        b.joinedTables = g.tables.slice();
      });
      joinedGroups.push({ tables: g.tables.slice(), fvTotal: round2(g.price), fvPerTable: per });
    }
  });

  const byTier = {};
  countable.forEach(b => {
    b.spaces.forEach((s, i) => {
      const tier = b.tiers[i] || 'Other';
      if (!byTier[tier]) byTier[tier] = { tables: 0, price: 0, min: mins[tier] || 0, below: 0, comp: 0 };
      byTier[tier].tables += 1;
      byTier[tier].price += b.perTable;
      /* A table with no price is a comp or a hold. It is not counted as sold below the minimum. */
      if (!(b.perTable > 0)) byTier[tier].comp += 1;
      else if (mins[tier] && b.perTable < mins[tier]) byTier[tier].below += 1;
    });
  });
  Object.keys(byTier).forEach(t => { byTier[t].price = round2(byTier[t].price); });
  const stamps = countable.map(b => b.created).filter(Boolean).sort();
  const capturedAt = new Date().toISOString();
  return {
    summary: {
      source: 'fourvenues_api',
      capturedAt,
      final: date <= toast.shift(today, -FINAL_AFTER_DAYS),
      count: countable.length,
      tables: countable.reduce((s, b) => s + (b.spaces.length || 1), 0),
      price: round2(countable.reduce((s, b) => s + b.price, 0)),
      cancelled: list.length - countable.length,
      firstSold: stamps[0] || null,
      lastSold: stamps[stamps.length - 1] || null,
      joinedOwners: joinedGroups.length,
      byTier
    },
    detail: { capturedAt, bookings: list, joinedGroups }
  };
}

function applyJoinedToastAllocation(toastSummary, toastDetail, joinedGroups, venueKey, date) {
  if (!toastSummary || !toastDetail || !toastDetail.tables || !joinedGroups || !joinedGroups.length) return null;
  const rawTables = toastDetail.rawTables || Object.assign({}, toastDetail.tables);
  const newTables = Object.assign({}, rawTables);
  const tableTier = Object.assign({}, toastDetail.tableTier || {});
  const tierOf = tableTierMap(venueKey, date);
  let changed = false;
  joinedGroups.forEach(g => {
    const tbls = (g.tables || []).filter(Boolean);
    if (tbls.length < 2) return;
    let sum = 0;
    let anyToast = false;
    tbls.forEach(t => {
      if (rawTables[t] != null && Number(rawTables[t]) > 0) {
        sum += Number(rawTables[t]);
        anyToast = true;
      }
    });
    if (!anyToast) return;
    const per = round2(sum / tbls.length);
    tbls.forEach(t => {
      newTables[t] = per;
      if (!tableTier[t]) tableTier[t] = tierOf[t] || 'Other';
    });
    g.toastTotal = round2(sum);
    g.toastPerTable = per;
    changed = true;
  });
  if (!changed) return null;
  /* Recompute toastSummary.tiers from newTables so tier averages reflect joined-owner allocation. */
  const newTiers = {};
  const oldTiers = toastSummary.tiers || {};
  Object.keys(oldTiers).forEach(tn => {
    newTiers[tn] = Object.assign({}, oldTiers[tn], { sales: 0, totalSales: 0, sold: 0, soldTables: 0, avgPerTable: 0 });
  });
  Object.keys(newTables).forEach(t => {
    const val = Number(newTables[t]) || 0;
    if (!(val > 0)) return;
    const tn = tableTier[t] || tierOf[t] || 'Other';
    if (!newTiers[tn]) newTiers[tn] = { sales: 0, totalSales: 0, sold: 0, soldTables: 0, total: 0, totalTables: 0, minPerTable: 0, avgPerTable: 0 };
    newTiers[tn].sales += val;
    newTiers[tn].totalSales += val;
    newTiers[tn].sold += 1;
    newTiers[tn].soldTables += 1;
  });
  Object.keys(newTiers).forEach(tn => {
    const o = newTiers[tn];
    o.sales = Math.round(o.sales);
    o.totalSales = Math.round(o.totalSales);
    o.avgPerTable = o.sold > 0 ? Math.round(o.sales / o.sold) : 0;
  });
  return {
    summary: Object.assign({}, toastSummary, { tiers: newTiers, joinedOwners: joinedGroups.length }),
    detail: Object.assign({}, toastDetail, { tables: newTables, rawTables, tableTier, joinedOwners: joinedGroups.length })
  };
}

async function sampleKeysOnce(venueKey, bookings) {
  if (!bookings || !bookings.length || sampleKeysOnce.done) return;
  sampleKeysOnce.done = true;
  await fbWrite('PUT', '/nightDataMeta/fvKeys', {
    venue: venueKey,
    at: new Date().toISOString(),
    keys: Object.keys(bookings[0]).sort()
  });
}

/* ---------- main ---------- */
async function main() {
  const today = toast.miamiToday();
  const days = Number(arg('days', process.env.NIGHTDATA_DAYS || 10)) || 10;
  const to = String(arg('to', process.env.NIGHTDATA_TO || toast.shift(today, -1)));
  const from = String(arg('from', process.env.NIGHTDATA_FROM || toast.shift(to, -(days - 1))));
  const force = flag('force');
  const dry = flag('dry');
  const wantFv = !flag('no-fv');
  const wantToast = !flag('no-toast');
  const reqVenues = String(arg('venues', process.env.NIGHTDATA_VENUES || '')).split(',').map(s => s.trim()).filter(k => BS_CONFIG[k]);
  const venueKeys = reqVenues.length ? reqVenues : ['casa_neos', 'mm_mila', 'casa_neos_lounge'];
  const dates = dayList(from, to).filter(d => d < today);
  log(`=== Night DATA: ${from} -> ${to} (${dates.length} days) · venues ${venueKeys.join(', ')}${force ? ' · force' : ''}${dry ? ' · dry' : ''}`);

  /* Nights with a scheduled show (also off the usual operating days). */
  let showDates = new Set();
  try { showDates = toast.loadScheduledShowDates(dates); } catch (e) { /* baked sched file is local-only */ }
  try { showDates = await toast.loadFirebaseShowDates(dates, showDates); } catch (e) { /* ignore */ }

  const fvVenues = (wantFv && fvClient) ? fvClient.venuesWithKeys({ includeOptional: false }) : [];
  log(`FourVenues keys: ${fvVenues.map(v => v.key).join(', ') || '(none, Toast only)'}`);

  const stat = { toast: 0, fv: 0, skippedFinal: 0, failed: 0 };

  /* One Toast error (500, timeout, DNS) must not stop a long backfill: retry the nights one by one. */
  async function readNights(vk, part) {
    try {
      return await toast.fetchBsSales(vk, part, showDates);
    } catch (e) {
      log(`  chunk failed (${e.message}), retrying night by night`);
      const nights = {};
      for (const d of part) {
        let ok = false;
        for (let a = 1; a <= 3 && !ok; a++) {
          try {
            const one = await toast.fetchBsSales(vk, [d], showDates);
            Object.assign(nights, one.nights);
            ok = true;
          } catch (e2) {
            log(`  ${d} attempt ${a}: ${e2.message}`);
            await toast.sleep(4000 * a);
          }
        }
        if (!ok) { stat.failed++; log(`  ${d} skipped after 3 tries`); }
      }
      return { nights };
    }
  }

  for (const vk of venueKeys) {
    const label = BS_CONFIG[vk].label;
    /* Which nights still need Toast? */
    const needToast = [];
    for (const d of dates) {
      if (!wantToast) continue;
      if (!toast.shouldFetchToastDay(vk, d, showDates)) {
        /* A night off the usual days still counts when FourVenues has bookings for it (e.g. a Basel Tuesday). */
        const fvc = await fbRequest('GET', `/nightData/${nightKey(label, d)}/fv/count`);
        if (!(Number(fvc.data) > 0)) continue;
        showDates.add(label + '|' + d);
      }
      if (!force) {
        const cur = await fbRequest('GET', `/nightData/${nightKey(label, d)}/toast/final`);
        if (cur.data === true) { stat.skippedFinal++; continue; }
      }
      needToast.push(d);
    }
    log(`${label}: ${needToast.length} nights for Toast`);
    if (needToast.length) {
      try {
        /* Fetch in chunks so a long backfill saves as it goes. */
        const CHUNK = 10;
        for (let i = 0; i < needToast.length; i += CHUNK) {
          const part = needToast.slice(i, i + CHUNK);
          const pack = await readNights(vk, part);
          for (const d of Object.keys(pack.nights)) {
            const night = pack.nights[d];
            const sold = (night.bsTablesSold || 0) > 0 || (night.totalRevenue || 0) > 0;
            const isShow = showDates.has(label + '|' + d);
            if (!sold && !isShow) continue;
            const rec = toastRecord(vk, d, night, today);
            const k = nightKey(label, d);
            if (!dry) {
              const a = await fbWrite('PUT', `/nightData/${k}/toast`, rec.summary);
              await fbWrite('PUT', `/nightDetail/${k}/toast`, rec.detail);
              const b = await fbWrite('PATCH', `/nightData/${k}`, { venue: label, date: d });
              if (a.status >= 300 || a.status === 0 || b.status >= 300 || b.status === 0) { stat.failed++; log(`  write failed ${k}`); continue; }
            }
            stat.toast++;
            /* Off-day show nights: also fill the calendar overlay (Toast actuals) when it has no total for the night yet. */
            if (!dry && !isOperatingDay(vk, d) && Number(rec.summary.bsTotal) > 0) {
              const ap = `/rdg/toastActuals/byVenueDate/${encodeURIComponent(label)}/${d}`;
              const cur = await fbRequest('GET', ap);
              if (cur.data == null) { await fbWrite('PUT', ap, Math.round(Number(rec.summary.bsTotal) * 100) / 100); log(`  ${label} ${d}: calendar actual saved ${Math.round(rec.summary.bsTotal)}`); }
            }
          }
          log(`  ${label}: ${Math.min(i + CHUNK, needToast.length)}/${needToast.length} nights read`);
        }
      } catch (e) {
        stat.failed++;
        log(`  Toast ERROR ${label}: ${e.message}`);
      }
    }

    /* FourVenues */
    const fvv = fvVenues.find(v => v.key === FV_KEY_FOR[vk]);
    if (fvv) {
      for (const d of dates) {
        try {
          const k = nightKey(label, d);
          if (!force) {
            const cur = await fbRequest('GET', `/nightData/${k}/fv/final`);
            if (cur.data === true) continue;
          }
          const { bookings } = await fvClient.listBookings(fvv, { date: d });
          if (!bookings || !bookings.length) continue;
          await sampleKeysOnce(vk, bookings);
          const rec = fvRecord(vk, d, bookings, today);
          if (!rec.summary.count && !rec.summary.cancelled) continue;
          if (!dry) {
            if (rec.detail.joinedGroups && rec.detail.joinedGroups.length) {
              const tSum = await fbRequest('GET', `/nightData/${k}/toast`);
              const tDet = await fbRequest('GET', `/nightDetail/${k}/toast`);
              const joined = applyJoinedToastAllocation(tSum.data, tDet.data, rec.detail.joinedGroups, vk, d);
              if (joined) {
                await fbWrite('PUT', `/nightData/${k}/toast`, joined.summary);
                await fbWrite('PUT', `/nightDetail/${k}/toast`, joined.detail);
              }
            }
            const a = await fbWrite('PUT', `/nightData/${k}/fv`, rec.summary);
            await fbWrite('PUT', `/nightDetail/${k}/fv`, rec.detail);
            await fbWrite('PATCH', `/nightData/${k}`, { venue: label, date: d });
            if (a.status >= 300 || a.status === 0) { stat.failed++; log(`  FV write failed ${k}`); continue; }
          }
          stat.fv++;
          await toast.sleep(150);
        } catch (e) {
          stat.failed++;
          log(`  FV ERROR ${label} ${d}: ${e.message}`);
        }
      }
    }
  }

  if (!dry) {
    await fbWrite('PUT', '/rdg/scrapeStatus/nightData', {
      ok: stat.failed === 0,
      at: new Date().toISOString(),
      from, to,
      toastNights: stat.toast,
      fvNights: stat.fv,
      skippedFinal: stat.skippedFinal,
      failed: stat.failed,
      what: 'Toast per-table sales + FourVenues bookings saved per night (rdg/nightData)'
    });
  }
  log(`=== Night DATA done: Toast ${stat.toast} nights · FourVenues ${stat.fv} nights · already final ${stat.skippedFinal} · failed ${stat.failed}`);
  if (stat.failed) process.exitCode = 1;
}

main().catch(e => { console.error(e); process.exit(1); });
