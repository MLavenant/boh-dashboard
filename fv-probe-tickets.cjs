/* Temporary probe: find where FourVenues exposes ticket sales for a night. Result goes to Firebase scratch path. */
const https = require('https');
const fv = require('./fv-api-client.cjs');
const BASE = 'https://api.fourvenues.com/integrations';
async function apiGet(key, p) {
  const r = await fetch(BASE + p, { headers: { 'X-Api-Key': key, Accept: 'application/json' } });
  const t = await r.text();
  if (!r.ok) throw new Error(r.status + ' ' + t.slice(0, 120));
  try { return JSON.parse(t); } catch (e) { return { raw: t }; }
}
function put(path, obj) {
  return new Promise((res, rej) => {
    const body = JSON.stringify(obj);
    const r = https.request({ method: 'PUT', hostname: 'rdg-dj-dashboard-default-rtdb.firebaseio.com', path, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, x => { x.resume(); x.on('end', res); });
    r.on('error', rej); r.write(body); r.end();
  });
}
(async () => {
  const out = {};
  const venue = fv.resolveVenue('MILA Lounge');
  const key = fv.getApiKey(venue);
  const date = process.env.PROBE_DATE || '2026-12-02';
  const ev = await apiGet(key, `/events/?start=${date}&end=${date}`);
  const arr = Array.isArray(ev) ? ev : (ev.data || ev.events || []);
  out.eventsRaw = JSON.stringify(ev).slice(0, 3500);
  const e0 = arr[0];
  if (e0) {
    const id = e0._id || e0.id;
    out.id = id;
    out.keys = Object.keys(e0);
    const paths = ['/events/' + id + '/', '/events/' + id + '/tickets/', '/events/' + id + '/sales/', '/tickets/?event_id=' + id, '/tickets/?date=' + date, '/events/' + id + '/rates/', '/rates/?event_id=' + id, '/entries/?event_id=' + id, '/stats/?event_id=' + id];
    out.probes = {};
    for (const p of paths) {
      try { const r = await apiGet(key, p); out.probes[p.replace(/[.#$\[\]\/?=&]/g, '_')] = JSON.stringify(r).slice(0, 3500); }
      catch (err) { out.probes[p.replace(/[.#$\[\]\/?=&]/g, '_')] = 'ERR ' + String(err.message || err).slice(0, 150); }
    }
  }
  await put('/_probe/fvtickets.json', out);
  console.log('probe written');
  process.exitCode = 0;
})().catch(e => { console.error('fail', e.message); process.exitCode = 1; });

