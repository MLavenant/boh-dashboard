#!/usr/bin/env node
'use strict';

/**
 * Pull live FourVenues Booking Settings (floor plan zones, tables, tier prices)
 * via the Channel Manager API and save to Firebase at:
 *   rdg/fvRates/byVenueDate/<venue>/<YYYY-MM-DD>
 *   rdg/fvRates/updatedAt
 *
 * Usage:
 *   node fv-rates-sync.cjs --from 2026-12-04 --to 2026-12-21
 *   node fv-rates-sync.cjs --days 14   (defaults to today -> +14 days)
 */

const fs = require('fs');
const path = require('path');

const FB_DB = 'https://rdg-dj-dashboard-default-rtdb.firebaseio.com';
const CH_BASE = 'https://channels-service.fourvenues.com';

function loadEnvFile(p) {
  try {
    if (!fs.existsSync(p)) return;
    const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch (e) {}
}

loadEnvFile(path.join(__dirname, '.env'));
loadEnvFile('C:\\Cursor\\toast-mcp-server\\.env');

const VENUES = [
  {
    name: 'MILA Lounge',
    envKey: 'FV_CH_KEY_MILA',
    pickZone: zones => zones.find(z => /mila\s*lounge/i.test(z.name || '')) || zones[0]
  },
  {
    name: 'Casa Neos Beach Club',
    envKey: 'FV_CH_KEY_CASA_NEOS_BC',
    pickZone: zones => zones.find(z => /beach\s*club/i.test(z.name || '')) || zones[0]
  },
  {
    name: 'Casa Neos Lounge',
    envKey: 'FV_CH_KEY_CASA_NEOS_LOUNGE',
    pickZone: zones => zones.find(z => /lounge/i.test(z.name || '')) || zones[0]
  }
];

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  return (i >= 0 && process.argv[i + 1]) ? process.argv[i + 1] : fallback;
}

function shiftDate(ymd, delta) {
  const d = new Date(ymd + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function miamiDateOf(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso).slice(0, 10);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(d);
}

async function chGet(urlPath, apiKey) {
  const r = await fetch(CH_BASE + urlPath, { headers: { 'X-Api-Key': apiKey } });
  if (!r.ok) throw new Error(`HTTP ${r.status} on ${urlPath}`);
  return r.json();
}

async function fbPut(fbPath, data) {
  const r = await fetch(FB_DB + fbPath + '.json', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
  if (!r.ok) throw new Error(`Firebase PUT ${fbPath} failed: HTTP ${r.status}`);
  return r.json();
}

async function main() {
  const today = miamiDateOf(new Date().toISOString());
  const days = Number(arg('days', 14)) || 14;
  const from = arg('from', today);
  const to = arg('to', shiftDate(from, days));
  const dry = process.argv.includes('--dry');

  console.log(`[fv-rates-sync] Window: ${from} -> ${to}${dry ? ' (dry)' : ''}`);
  let savedCount = 0;

  for (const v of VENUES) {
    const key = process.env[v.envKey];
    if (!key) {
      console.log(`  [skip] ${v.name}: missing ${v.envKey}`);
      continue;
    }
    const evRes = await chGet(`/events?start_date=${encodeURIComponent(from)}&end_date=${encodeURIComponent(shiftDate(to, 1))}&limit=60`, key);
    const evs = (evRes && evRes.data) || [];
    console.log(`  ${v.name}: ${evs.length} events`);
    const byDate = {};

    for (const ev of evs) {
      const ds = miamiDateOf(ev.start_date);
      if (!ds || ds < from || ds > to) continue;
      let zones = [];
      try {
        const zRes = await chGet(`/bookings/zones?event_id=${encodeURIComponent(ev._id)}`, key);
        zones = (zRes && zRes.data) || [];
      } catch (e) {
        console.log(`    [warn] ${ds} ${ev.name}: ${e.message}`);
        continue;
      }
      if (!zones.length) continue;
      const z = v.pickZone(zones);
      if (!z) continue;

      const tiers = {};
      let totalTables = 0;
      let totalSetup = 0;
      (z.spaces || []).forEach(sp => {
        if (!sp || sp.hidden) return;
        /* Skip combination spaces (e.g. "53, D3, D4") so tables are not double-counted. */
        if (String(sp.name || '').indexOf(',') >= 0) return;
        const rt = (sp.rates || [])[0];
        if (!rt || !rt.name) return;
        const tName = String(rt.name).trim();
        const price = Number(rt.price) || 0;
        if (!tiers[tName]) {
          tiers[tName] = {
            price,
            tables: 0,
            total: 0,
            included: Number(rt.included_persons) || 0,
            depositPct: rt.deposit && rt.deposit.type === 'percentage' ? Number(rt.deposit.value) : null
          };
        }
        tiers[tName].tables += 1;
        tiers[tName].total += price;
        totalTables += 1;
        totalSetup += price;
      });

      if (!totalTables) continue;
      /* If multiple events share a date, keep the one with the higher setup total (main show). */
      if (byDate[ds] && byDate[ds].totalSetup > totalSetup) continue;
      byDate[ds] = {
        eventId: ev._id,
        eventName: ev.name || '',
        zoneName: z.name || '',
        totalTables,
        totalSetup: Math.round(totalSetup),
        tiers,
        updatedAt: new Date().toISOString()
      };
    }

    const dates = Object.keys(byDate).sort();
    for (const ds of dates) {
      if (!dry) {
        await fbPut(`/rdg/fvRates/byVenueDate/${encodeURIComponent(v.name)}/${ds}`, byDate[ds]);
      }
      savedCount++;
      console.log(`    ${ds} ${byDate[ds].eventName} -> ${byDate[ds].zoneName} (${byDate[ds].totalTables} tbl, $${byDate[ds].totalSetup.toLocaleString()})`);
    }
  }

  if (!dry) {
    await fbPut('/rdg/fvRates/updatedAt', new Date().toISOString());
  }
  console.log(`[fv-rates-sync] Done: ${savedCount} event setups saved.`);
}

main().catch(e => {
  console.error('[fv-rates-sync] ERROR:', e.message);
  process.exit(1);
});
