/**
 * Shared gate: no email goes out unless FourVenues AND Toast are freshly pulled.
 *
 *   const { ensureDataFresh } = require('./data-fresh.cjs');
 *   const r = await ensureDataFresh({ maxAgeMin: 45 });   // { ok, reason, fv, toast, dispatched }
 *
 * "Fresh" = scrapeStatus/fourvenues and scrapeStatus/toast are ok=true, the FourVenues status is for today (Miami),
 * and both were written within maxAgeMin minutes. If not, it starts the cloud pull (both jobs, fv=now) through
 * `gh workflow run` and waits (max waitMin) until both statuses are fresh again. Never throws.
 *
 * CLI (refresh only, no email):   node data-fresh.cjs --force      (always pull, then wait)
 *                                 node data-fresh.cjs              (pull only when stale)
 */
'use strict';
const https = require('https');
const { execFileSync } = require('child_process');

const FB_DB = 'rdg-dj-dashboard-default-rtdb.firebaseio.com';
const REPO = process.env.BOH_REPO || 'MLavenant/boh-dashboard';
const WORKFLOW = process.env.BOH_DAILY_WORKFLOW || 'RDG Daily Forecast + Toast';

const log = (m) => console.log(`[data-fresh ${new Date().toISOString()}] ${m}`);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const miamiDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

function readStatus(key) {
  return new Promise((resolve) => {
    const req = https.get({ host: FB_DB, path: `/rdg/scrapeStatus/${key}.json?_=${Date.now()}`, timeout: 20000 }, (res) => {
      let b = '';
      res.on('data', d => { b += d; });
      res.on('end', () => { try { resolve(res.statusCode === 200 ? JSON.parse(b) : null); } catch (_) { resolve(null); } });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

/* The NYE tracker has no scrapeStatus entry; its own updatedAt is the pull time. Checked until NYE week is over. */
const NYE_LAST_DAY = '2027-01-03';
function readNye() {
  if (miamiDay() > NYE_LAST_DAY) return Promise.resolve(null);
  return new Promise((resolve) => {
    const req = https.get({ host: FB_DB, path: `/rdg/nyeTracker/updatedAt.json?_=${Date.now()}`, timeout: 20000 }, (res) => {
      let b = '';
      res.on('data', d => { b += d; });
      res.on('end', () => { try { const at = JSON.parse(b); resolve(at ? { ok: true, at } : null); } catch (_) { resolve(null); } });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

function check(name, s, maxAgeMin, needToday) {
  if (!s) return `${name} status missing`;
  if (s.ok === false) return `${name} failed: ${s.error || s.message || 'ok=false'}`;
  if (s.ok !== true) return `${name} status not ok`;
  if (needToday && s.miamiDay !== miamiDay()) return `${name} not refreshed for today (status day ${s.miamiDay || 'n/a'})`;
  const t = Date.parse(s.at || '');
  if (!isFinite(t)) return `${name} has no timestamp`;
  const age = (Date.now() - t) / 60000;
  if (age > maxAgeMin) return `${name} is ${Math.round(age)} min old (limit ${maxAgeMin})`;
  return '';
}

async function snapshot(maxAgeMin, since) {
  const [fv, fvCh, toast, nye] = await Promise.all([
    readStatus('fourvenues'),
    readStatus('fourvenuesChannel'),
    readStatus('toast'),
    readNye()
  ]);
  const probs = [
    check('FourVenues', fv, maxAgeMin, true),
    check('FourVenues Channel API', fvCh, maxAgeMin, true),
    check('Toast', toast, maxAgeMin, false),
    miamiDay() > NYE_LAST_DAY ? '' : check('NYE Tracker', nye, maxAgeMin, false)
  ];
  if (since) {
    if (fv && Date.parse(fv.at || '') < since) probs[0] = probs[0] || 'FourVenues not updated since the refresh started';
    if (fvCh && Date.parse(fvCh.at || '') < since) probs[1] = probs[1] || 'FourVenues Channel API not updated since the refresh started';
    if (toast && Date.parse(toast.at || '') < since) probs[2] = probs[2] || 'Toast not updated since the refresh started';
    if (nye && Date.parse(nye.at || '') < since) probs[3] = probs[3] || 'NYE Tracker not updated since the refresh started';
  }
  return { fv, fvCh, toast, problems: probs.filter(Boolean) };
}

function dispatch() {
  execFileSync('gh', ['workflow', 'run', WORKFLOW, '--repo', REPO, '-f', 'job=both', '-f', 'fv=now'], { stdio: 'pipe', windowsHide: true });
}

async function ensureDataFresh(opts) {
  const o = Object.assign({ maxAgeMin: 45, waitMin: 12, force: false }, opts || {});
  let snap = await snapshot(o.maxAgeMin);
  if (!o.force && !snap.problems.length) {
    log(`FourVenues (${snap.fv.at}) and Toast (${snap.toast.at}) are fresh.`);
    return { ok: true, reason: '', fv: snap.fv, toast: snap.toast, dispatched: false };
  }
  log(o.force ? 'Forced refresh requested.' : `Stale: ${snap.problems.join(' | ')}`);
  if (o.dispatch === false && !o.force) {
    /* Read-only check: no cloud pull is started. Callers decide what to do with stale data. */
    return { ok: false, reason: `Stale (no pull started): ${snap.problems.join(' | ')}`, fv: snap.fv, toast: snap.toast, dispatched: false };
  }
  const started = Date.now() - 5000;
  try {
    dispatch();
    log('Cloud pull started (FourVenues + Toast, fv=now). Waiting for it to finish.');
  } catch (e) {
    const reason = `Could not start the FourVenues + Toast refresh: ${String(e.message || e).split('\n')[0]}`;
    log(reason);
    snap = await snapshot(o.maxAgeMin);
    return { ok: !snap.problems.length && !o.force, reason: snap.problems.length ? `${reason}. ${snap.problems.join(' | ')}` : '', fv: snap.fv, toast: snap.toast, dispatched: false };
  }
  const deadline = Date.now() + o.waitMin * 60000;
  const pollAge = o.force ? Math.max(o.maxAgeMin, 120) : o.maxAgeMin; // 'since' already proves the new pull landed
  await sleep(45000);
  while (Date.now() < deadline) {
    snap = await snapshot(pollAge, started);
    if (!snap.problems.length) {
      log(`Refreshed: FourVenues ${snap.fv.at}, Toast ${snap.toast.at}.`);
      return { ok: true, reason: '', fv: snap.fv, toast: snap.toast, dispatched: true };
    }
    await sleep(15000);
  }
  snap = await snapshot(pollAge, started);
  const reason = `FourVenues + Toast were not both refreshed within ${o.waitMin} minutes: ${snap.problems.join(' | ')}`;
  log(reason);
  return { ok: false, reason, fv: snap.fv, toast: snap.toast, dispatched: true };
}

module.exports = { ensureDataFresh };

if (require.main === module) {
  const force = process.argv.includes('--force');
  ensureDataFresh({ force, maxAgeMin: 45 }).then(r => { process.exitCode = r.ok ? 0 : 1; });
}
