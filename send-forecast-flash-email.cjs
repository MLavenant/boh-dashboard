/**
 * Auto-send Forecast "Send all emails" flash (Mon–Fri).
 *
 * LOCKED FORMAT (do not regress):
 *   - Capture via dashboard `_buildForecastFlashEmailPack` (same as Forecast → Send all emails)
 *   - Outlook body = HTML with cid: images + true inline JPEG Content-IDs (NOT data: URIs)
 *   - PDF attachments per venue; no hyperlinks around snaps
 *   Local path: FORECAST_EMAIL_VIA=outlook via send-forecast-flash-email-local.bat / Task Scheduler
 *
 * Gates:
 *   - America/New_York weekdays only
 *   - Only at/after 9:00 ET (primary); 9:30 ET is the final attempt
 *   - FourVenues scrapeStatus must be ok for Miami today (forecast BS Actual)
 *   - At most one flash email per Miami day (Firebase lock)
 *
 * If 9:00 cannot send (FV not ready / capture/send error), 9:30 retries.
 * If 9:30 still fails, one failure alert goes to FORECAST_EMAIL_ALERT_TO
 * (default matthias@rivieradininggroup.com).
 *
 * Env:
 *   AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET, GRAPH_MAILBOX
 *   FORECAST_EMAIL_ATTEMPT=900|930|auto  (optional; auto uses clock)
 *   FORECAST_EMAIL_ALERT_TO  (optional)
 *   FORECAST_DASHBOARD_URL   (optional; default GitHub Pages)
 *
 * Usage:
 *   node send-forecast-flash-email.cjs
 */
'use strict';

const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { chromium } = require('playwright');
const { ensureDataFresh } = require('./data-fresh.cjs');

const FB_DB = 'rdg-dj-dashboard-default-rtdb.firebaseio.com';
const DASH_URL = process.env.FORECAST_DASHBOARD_URL || 'https://mlavenant.github.io/rdg-dj/';
const ALERT_TO = (process.env.FORECAST_EMAIL_ALERT_TO || 'matthias@rivieradininggroup.com').trim();
/* graph = Azure Mail.Send | outlook = local Outlook COM (no Azure admin) | skip = no-op */
const VIA = String(process.env.FORECAST_EMAIL_VIA || 'graph').trim().toLowerCase();

const FCAST_TO = [
  /* TEST: only Matthias until Forecast flash capture is verified end-to-end */
  'matthias@rivieradininggroup.com'
];
/* No CC (Gabrielle was removed). */
const FCAST_CC = [];

/* UPDATE #2: a second flash on weekday afternoons (default 5 PM ET), same pack and same subject,
   with "UPDATE #2" in front. The 9:00 / 9:30 flash above is unchanged.
   Run with FORECAST_EMAIL_MODE=update2 (send-forecast-update2-local.ps1 does this).
   FORECAST_UPDATE2_TEST=1 sends only to ALERT_TO, skips the time/once-a-day gates, and writes no status. */
const MODE = String(process.env.FORECAST_EMAIL_MODE || '').trim().toLowerCase();
const UPDATE2_HOUR_ET = Number(process.env.FORECAST_UPDATE2_HOUR || 17);
const UPDATE2_TEST = String(process.env.FORECAST_UPDATE2_TEST || '').trim() === '1';
/* The UPDATE #2 distribution list is private (this repo is public). It lives in update2-recipients.txt next to this
   script (one address per line, gitignored) or in FORECAST_UPDATE2_TO (';' separated). */
function loadUpdate2Recipients() {
  let raw = String(process.env.FORECAST_UPDATE2_TO || '').trim();
  if (!raw) {
    try { raw = fs.readFileSync(path.join(__dirname, 'update2-recipients.txt'), 'utf8'); } catch (_) { raw = ''; }
  }
  const seen = new Set();
  return raw.split(/[;\r\n,]+/).map(s => s.trim()).filter(s => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s))
    .filter(s => { const k = s.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
}
const UPDATE2_TO = MODE === 'update2' ? loadUpdate2Recipients() : [];
/* The same list gets the morning flash. Both go live on LIVE_FROM (Miami date); before that the morning flash
   keeps its old Matthias-only copy and the 5 PM update does not send. */
const LIVE_FROM = String(process.env.FORECAST_LIVE_FROM || '2026-12-03').trim();
const FLASH_LIST = MODE === 'update2' ? UPDATE2_TO : loadUpdate2Recipients();

function log(msg) {
  console.log(`[forecast-email ${new Date().toISOString()}] ${msg}`);
}

function miamiToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
}

function etParts() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date());
  const get = t => (parts.find(p => p.type === t) || {}).value;
  const weekday = get('weekday');
  const dowMap = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
  const hour = Number(get('hour'));
  const minute = Number(get('minute'));
  return {
    weekday,
    dow: dowMap[weekday] || 0,
    hour,
    minute,
    mins: hour * 60 + minute,
    date: miamiToday()
  };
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
      r.resume();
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
          return rej(new Error(`Firebase GET ${fbPath} → HTTP ${r.statusCode}`));
        }
        try { res(d ? JSON.parse(d) : null); }
        catch (e) { rej(e); }
      });
    });
    req.on('error', rej);
    req.end();
  });
}

/** Keep cid: references (Send-all emails style). Append test footer if needed. */
function htmlForOutlookCid(html, live) {
  let out = String(html || '');
  if (!live && !/TEST send/i.test(out)) {
    out = out.replace(
      /<\/div>\s*$/,
      '<p style="margin-top:8px;font-size:11px;color:#8e8e93">Sent automatically after FourVenues Forecast BS Actual refreshed for today. <b>TEST send — Matthias only.</b></p></div>'
    );
  }
  return out;
}

async function passSessionGate(page) {
  /* Name gate blocks the dashboard until localStorage/sessionStorage are set. */
  await page.addInitScript(() => {
    try {
      localStorage.setItem('rdg_presence_name', 'RDG Automation');
      sessionStorage.setItem('rdg_session_active', '1');
      sessionStorage.setItem('rdg_session_activity', String(Date.now()));
    } catch (_) {}
  });
}

async function ensureSessionUnlocked(page) {
  const locked = await page.evaluate(() => {
    return document.body.classList.contains('session-locked')
      || !!(document.getElementById('sessionGate') && !document.getElementById('sessionGate').classList.contains('hidden'));
  });
  if (!locked) return;
  log('Session gate visible — submitting automation name…');
  await page.fill('#sessionGateName', 'RDG Automation');
  await page.click('#sessionGate .btn-save');
  await page.waitForFunction(() => {
    const gate = document.getElementById('sessionGate');
    return !document.body.classList.contains('session-locked')
      && (!gate || gate.classList.contains('hidden'));
  }, { timeout: 60000 });
  await page.waitForTimeout(1500);
}

/**
 * Drive the same path as Forecast → "Send all emails" (prepareForecastFlashEmail /
 * _buildForecastFlashEmailPack): html2canvas page1+page2, jsPDF PDFs, HTML body.
 */
async function captureAllVenues(toList, ccList, mode) {
  /* mode 'pm' = afternoon pack (one BASEL Tracker page: now vs morning vs yesterday); default = morning pack. */
  const packFn = mode === 'pm' ? '_buildForecastAfternoonPack' : '_buildForecastFlashEmailPack';
  const minResults = mode === 'pm' ? 1 : 3;
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 1100 } });
    page.setDefaultTimeout(300000);
    await passSessionGate(page);
    const sep = DASH_URL.includes('?') ? '&' : '?';
    const url = `${DASH_URL}${sep}_auto=1&t=${Date.now()}`;
    log(`Opening ${url}`);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await ensureSessionUnlocked(page);
    await page.waitForFunction((fn) => {
      if (typeof window[fn] !== 'function') return false;
      if (!window._fbReady) return false;
      const fl = window._forecastLive;
      if (!fl || !fl.events || typeof fl.events !== 'object') return false;
      const evs = Object.values(fl.events);
      if (!evs.length) return false;
      const revSum = evs.reduce((s, e) => s + Number((e && (e.totalRevenue || e.revenue || e.price)) || 0), 0);
      if (!(revSum > 0)) return false;
      if (!window._toastActuals || !Object.keys(window._toastActuals).length) return false;
      if (!window._fvTickets || !window._fvTickets.byVenueDate) return false;
      return true;
    }, packFn, { timeout: 120000 });
    await page.waitForTimeout(3000);
    await ensureSessionUnlocked(page);

    const loadedCheck = await page.evaluate(() => {
      const fl = window._forecastLive || {};
      const pv = fl.perVenue || {};
      const perVenueSum = Object.values(pv).reduce((s, v) => s + Number((v && v.revenueSum) || 0), 0);
      const evs = Object.values(fl.events || {});
      const evSum = evs.reduce((s, e) => s + Number((e && (e.totalRevenue || e.revenue || e.price)) || 0), 0);
      return {
        updatedAt: fl.updatedAt || '',
        miamiDay: fl.miamiDay || '',
        eventCount: evs.length,
        perVenueSum,
        evSum,
        toastKeys: Object.keys(window._toastActuals || {}).length
      };
    });
    log(`Loaded data verified: events=${loadedCheck.eventCount}, fvSum=$${loadedCheck.perVenueSum || loadedCheck.evSum}, toastKeys=${loadedCheck.toastKeys}, updatedAt=${loadedCheck.updatedAt}`);
    if (!((loadedCheck.perVenueSum || loadedCheck.evSum) > 0)) {
      throw new Error('Refusing to send Forecast email: FourVenues revenue sum is $0 after page load');
    }

    log(`Running dashboard pack (${packFn})…`);
    const pack = await page.evaluate(async ({ fn, opts }) => {
      if (typeof window[fn] !== 'function') {
        throw new Error(fn + ' missing — deploy dashboard with the forecast pack API');
      }
      return await window[fn](opts);
    }, { fn: packFn, opts: { to: toList || FCAST_TO, cc: ccList || FCAST_CC } });

    if (!pack || !Array.isArray(pack.results) || pack.results.length < minResults) {
      const n = pack && pack.results ? pack.results.length : 0;
      throw new Error(`Incomplete forecast pack from Send-all path (${n} venues)`);
    }
    const renderedTotalActual = pack.results.reduce((s, r) => s + Number((r && (r.actual || r.bsActual || r.totalActual)) || 0), 0);
    const hasNumericActualField = pack.results.some(r => r && (r.actual != null || r.bsActual != null || r.totalActual != null));
    if (hasNumericActualField && !(renderedTotalActual > 0)) {
      throw new Error('Refusing to send Forecast email: all venues rendered $0 BS Actual');
    }
    for (const r of pack.results) {
      if (!r.snapB64 || !r.pdfB64) {
        throw new Error(`Missing snap/PDF for ${r.venue || '?'}`);
      }
    }
    log(`Pack ready: ${pack.results.map(r => r.short || r.venue).join(', ')}`);
    return pack;
  } finally {
    await browser.close();
  }
}

function outlookSend({ to, cc, subject, htmlBody, attachmentPaths, inlinePaths, alertOnly }) {
  const ps1 = path.join(__dirname, 'outlook-send-mail.ps1');
  if (!fs.existsSync(ps1)) throw new Error(`Missing ${ps1}`);
  const args = [
    '-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-File', ps1,
    '-To', to.join(';'),
    '-Subject', subject,
    '-HtmlBodyPath', htmlBody
  ];
  if (cc && cc.length) args.push('-Cc', cc.join(';'));
  if (inlinePaths && inlinePaths.length) {
    args.push('-Inlines', inlinePaths.join(';'));
  }
  if (attachmentPaths && attachmentPaths.length) {
    args.push('-Attachments', attachmentPaths.join('|'));
  }
  if (alertOnly) args.push('-AlertOnly');
  const r = spawnSync('powershell.exe', args, { encoding: 'utf8' });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.status !== 0) {
    throw new Error(`Outlook send failed (exit ${r.status}): ${(r.stderr || r.stdout || '').slice(0, 400)}`);
  }
}

async function sendViaGraph(opts) {
  const { sendMail } = require('./ms-graph-mail.cjs');
  try {
    await sendMail(opts);
  } catch (e) {
    if (e.status === 403 || /Mail\.Send/i.test(e.message || '')) {
      const err = new Error('Azure Mail.Send not granted — use local Outlook path (FORECAST_EMAIL_VIA=outlook) until IT enables Mail.Send');
      err.code = 'NO_MAIL_SEND';
      throw err;
    }
    throw e;
  }
}

/* o (optional, UPDATE #2): { to, cc, subject, html } override the 9:00 defaults and skip the TEST footer. */
async function sendFlashEmail(pack, o) {
  o = o || {};
  const subject = o.subject || pack.subject || `DJ Booking Performance Flash : Week ${pack.weekNum}`;
  const baseHtml = o.html || pack.htmlBody || '';
  const toList = o.to || FCAST_TO;
  const ccList = o.cc !== undefined ? o.cc : FCAST_CC;

  if (VIA === 'outlook') {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rdg-fcast-'));
    const htmlPath = path.join(tmp, 'body.html');
    /* Same as Send all emails: HTML keeps cid:… ; JPEGs attached as true inline CIDs.
       Never rewrite cid: to data:image — that breaks the clickable Outlook picture. */
    if (/data:image\//i.test(baseHtml)) {
      throw new Error('Forecast HTML must use cid: inline images (Send-all style), not data URIs');
    }
    fs.writeFileSync(htmlPath, o.html ? baseHtml : htmlForOutlookCid(baseHtml), 'utf8');
    const attachmentPaths = [];
    const inlinePaths = [];
    pack.results.forEach(r => {
      if (!r.cid || !r.snapB64) throw new Error('Missing CID snap for ' + (r.venue || '?'));
      const snapName = `${r.short || 'venue'}-snap.jpg`;
      const snapPath = path.join(tmp, snapName);
      const snapBuf = Buffer.from(r.snapB64, 'base64');
      if (snapBuf.length < 5000 || snapBuf[0] !== 0xFF || snapBuf[1] !== 0xD8) {
        throw new Error(`Invalid or empty inline JPEG for ${r.venue || '?'}: ${snapBuf.length} bytes`);
      }
      fs.writeFileSync(snapPath, snapBuf);
      if (!fs.existsSync(snapPath) || fs.statSync(snapPath).size < 5000) {
        throw new Error(`Inline JPEG failed to write on disk for ${r.venue || '?'}`);
      }
      inlinePaths.push(`${snapPath}|${r.cid}`);
      const pdfPath = path.join(tmp, r.pdfName);
      const pdfBuf = Buffer.from(r.pdfB64, 'base64');
      if (pdfBuf.length < 10000 || pdfBuf.slice(0, 5).toString('ascii') !== '%PDF-') {
        throw new Error(`Invalid or empty PDF attachment for ${r.venue || '?'}: ${pdfBuf.length} bytes`);
      }
      fs.writeFileSync(pdfPath, pdfBuf);
      if (!fs.existsSync(pdfPath) || fs.statSync(pdfPath).size < 10000) {
        throw new Error(`PDF attachment failed to write on disk for ${r.venue || '?'}`);
      }
      attachmentPaths.push(pdfPath);
    });
    if (inlinePaths.length !== pack.results.length || attachmentPaths.length !== pack.results.length) {
      throw new Error(`Attachment count mismatch: ${inlinePaths.length} snaps, ${attachmentPaths.length} PDFs for ${pack.results.length} venues`);
    }
    log(`Attachments verified on disk: ${attachmentPaths.length} PDFs + ${inlinePaths.length} inline JPEGs`);
    if (!inlinePaths.length) throw new Error('No inline CID images — refusing send');
    outlookSend({
      to: toList,
      cc: ccList,
      subject,
      htmlBody: htmlPath,
      inlinePaths,
      attachmentPaths
    });
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    return subject;
  }

  let htmlBody = baseHtml;
  if (!o.live && !/TEST send/i.test(htmlBody)) {
    htmlBody = htmlBody.replace(
      /<\/div>\s*$/,
      '<p style="margin-top:8px;font-size:11px;color:#8e8e93">Sent automatically after FourVenues Forecast BS Actual refreshed for today. <b>TEST send — Matthias only.</b></p></div>'
    );
  }
  const attachments = [];
  pack.results.forEach(r => {
    attachments.push({
      name: `${r.short}-snap.jpg`,
      contentType: 'image/jpeg',
      contentBytesBase64: r.snapB64,
      contentId: r.cid,
      isInline: true
    });
    attachments.push({
      name: r.pdfName,
      contentType: 'application/pdf',
      contentBytesBase64: r.pdfB64
    });
  });
  await sendViaGraph({
    to: toList,
    cc: ccList,
    subject,
    htmlBody,
    attachments,
    saveToSentItems: true
  });
  return subject;
}

async function sendFailureAlert(reason, which) {
  const day = miamiToday();
  const upd = which === 'update2';
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#1c1c1e;line-height:1.5">
    <p>Forecast flash ${upd ? '<b>UPDATE #2</b> ' : ''}email did <b>not</b> send for <b>${day}</b>.</p>
    <p><b>Reason:</b> ${String(reason || 'unknown').replace(/[<>&]/g, s => ({'<':'&lt;','>':'&gt;','&':'&amp;'}[s]))}</p>
    <p>${upd
      ? `UPDATE #2 is checked Mon–Fri at ${UPDATE2_HOUR_ET}:00 ET. Only one is sent per day when FourVenues (Forecast BS Actual) is OK.`
      : 'Checked Mon–Fri at 9:00 ET, then again at 9:30 ET. Only one flash email is sent per day when FourVenues (Forecast BS Actual) is OK.'}</p>
    <p>Dashboard System page → FourVenues / Forecast email status for details.</p>
  </div>`;
  const alertSubject = upd ? `ALERT: Forecast flash UPDATE #2 failed · ${day}` : `ALERT: Forecast flash email failed · ${day}`;

  if (VIA === 'outlook') {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rdg-fcast-alert-'));
    const htmlPath = path.join(tmp, 'alert.html');
    fs.writeFileSync(htmlPath, html, 'utf8');
    outlookSend({
      to: [ALERT_TO],
      subject: alertSubject,
      htmlBody: htmlPath,
      attachmentPaths: [],
      alertOnly: true
    });
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    return;
  }

  await sendViaGraph({
    to: [ALERT_TO],
    subject: alertSubject,
    htmlBody: html,
    saveToSentItems: true
  });
}

function resolveAttempt(et) {
  const raw = String(process.env.FORECAST_EMAIL_ATTEMPT || 'auto').trim().toLowerCase();
  if (raw === '900' || raw === '9:00' || raw === '0900') return '900';
  if (raw === '930' || raw === '9:30' || raw === '0930') return '930';
  /* auto from clock */
  if (et.mins >= 9 * 60 + 30) return '930';
  return '900';
}

/**
 * UPDATE #2: weekday afternoon re-send of the same flash to the wider list.
 * Gates: Mon–Fri, at/after UPDATE2_HOUR_ET, FourVenues OK for today, at most one per Miami day.
 * Returns the process exit code.
 */
async function runUpdate2() {
  log('Afternoon flash is retired. Nothing sent.');
  return 0;
  const et = etParts();
  const day = et.date;
  const force = String(process.env.FORECAST_EMAIL_FORCE || '').trim() === '1';
  const hhmm = `${String(et.hour).padStart(2, '0')}:${String(et.minute).padStart(2, '0')}`;
  log(`UPDATE #2 · ET ${et.weekday} ${day} ${hhmm} · via=${VIA}${UPDATE2_TEST ? ' · TEST (Matthias only)' : ''}`);

  if (VIA !== 'outlook') { log('UPDATE #2 needs FORECAST_EMAIL_VIA=outlook — skip'); return 0; }
  if (!UPDATE2_TEST && !force && day < LIVE_FROM) { log(`Goes live ${LIVE_FROM} — no send today`); return 0; }
  if (!UPDATE2_TEST && !UPDATE2_TO.length) {
    const why = 'No UPDATE #2 recipients: update2-recipients.txt is missing or empty on this PC';
    console.error(why);
    try { await sendFailureAlert(why, 'update2'); } catch (_) {}
    return 1;
  }
  if (!UPDATE2_TEST && !force) {
    if (et.dow < 1 || et.dow > 5) { log('Weekend — skip'); return 0; }
    if (et.mins < UPDATE2_HOUR_ET * 60) { log(`Before ${UPDATE2_HOUR_ET}:00 ET — skip`); return 0; }
  }

  const statusPath = '/rdg/scrapeStatus/forecastEmailUpdate2';
  let prev = null;
  try { prev = await fbGet(statusPath); } catch (e) { log(`Status read warn: ${e.message}`); }
  if (!UPDATE2_TEST && !force && prev && prev.miamiDay === day && (prev.sent === true || prev.failedAlertSent === true)) {
    log('UPDATE #2 already handled today — one max, skip');
    return 0;
  }

  const statusBase = {
    schedule: `Mon–Fri ${UPDATE2_HOUR_ET}:00 ET · UPDATE #2 · only if FourVenues OK · max 1/day`,
    what: 'Forecast flash UPDATE #2 via local Outlook',
    via: VIA,
    miamiDay: day,
    at: new Date().toISOString(),
    atLocal: new Date().toLocaleString('en-US', { timeZone: 'America/New_York' })
  };

  /* Gate: only send when FourVenues AND Toast were both pulled in the last 45 minutes (pull started here if older). */
  let fvOk = false;
  let gateReason = '';
  if (!UPDATE2_TEST) {
    const gate = await ensureDataFresh({ maxAgeMin: 45, waitMin: 12 });
    fvOk = gate.ok;
    gateReason = gate.reason;
  }
  log(`Data fresh (FourVenues + Toast) ok=${fvOk || UPDATE2_TEST}${gateReason ? ' - ' + gateReason : ''}`);

  async function failed(reason) {
    console.error(reason);
    if (UPDATE2_TEST) return 1;
    try {
      await sendFailureAlert(reason, 'update2');
      await fbPut(statusPath, { ...statusBase, ok: false, sent: false, failedAlertSent: true, message: reason, error: reason });
    } catch (e2) {
      await fbPut(statusPath, { ...statusBase, ok: false, sent: false, failedAlertSent: false, error: `${reason} | alert: ${e2.message}` });
      return 1;
    }
    return 0;
  }

  if (!fvOk && !UPDATE2_TEST) {
    return await failed(gateReason || 'FourVenues / Toast not refreshed');
  }

  try {
    const to = UPDATE2_TEST ? [ALERT_TO] : UPDATE2_TO;
    const pack = await captureAllVenues(to, [], 'pm');
    const base = pack.subject || 'LATE NIGHT BASEL TRACKER FLASH';
    const subject = `${UPDATE2_TEST ? 'TEST - ' : ''}${base}`;
    /* Exactly the email the app builds under Forecast, with nothing added. */
    const html = String(pack.htmlBody || '');
    if (!html.includes('<p>Hi team,</p>')) throw new Error('Unexpected flash body (no greeting) — refusing to send');
    const u2Cc = UPDATE2_TEST ? [] : [ALERT_TO];
    const u2To = UPDATE2_TEST ? to : to.filter(s => s.toLowerCase() !== ALERT_TO.toLowerCase());
    await sendFlashEmail(pack, { to: u2To, cc: u2Cc, subject, html, live: !UPDATE2_TEST });
    if (!UPDATE2_TEST) {
      await fbPut(statusPath, { ...statusBase, ok: true, sent: true, subject, recipients: to.length, message: `Sent: ${subject}` });
    }
    log(`UPDATE #2 sent OK: ${subject} → ${to.length} recipient(s)`);
    return 0;
  } catch (e) {
    return await failed(e.message);
  }
}

(async () => {
  if (VIA === 'skip') {
    log('FORECAST_EMAIL_VIA=skip — cloud Graph send disabled (use local Outlook)');
    process.exit(0);
  }
  if (MODE === 'update2') {
    process.exit(await runUpdate2());
  }

  const et = etParts();
  const day = et.date;
  log(`ET ${et.weekday} ${day} ${String(et.hour).padStart(2, '0')}:${String(et.minute).padStart(2, '0')} · via=${VIA} · attempt env=${process.env.FORECAST_EMAIL_ATTEMPT || 'auto'}`);

  if (et.dow < 1 || et.dow > 5) {
    log('Weekend — skip');
    process.exit(0);
  }
  if (day < LIVE_FROM && String(process.env.FORECAST_EMAIL_FORCE || '').trim() !== '1') {
    log(`Morning flash goes live ${LIVE_FROM} — no send today`);
    process.exit(0);
  }
  if (et.mins < 9 * 60) {
    log('Before 9:00 ET — skip (flash email window is 9:00 / 9:30 only)');
    process.exit(0);
  }

  const attempt = resolveAttempt(et);
  const isFinal = attempt === '930';
  log(`Attempt=${attempt} final=${isFinal}`);

  let prev = null;
  try { prev = await fbGet('/rdg/scrapeStatus/forecastEmail'); }
  catch (e) { log(`Status read warn: ${e.message}`); }

  if (prev && prev.miamiDay === day && prev.sent === true) {
    if (String(process.env.FORECAST_EMAIL_FORCE || '').trim() === '1') {
      log('FORECAST_EMAIL_FORCE=1 — re-sending even though already marked sent today');
    } else {
      log('Already sent today — one email max, skip');
      process.exit(0);
    }
  }
  if (prev && prev.miamiDay === day && prev.failedAlertSent === true && isFinal) {
    if (String(process.env.FORECAST_EMAIL_FORCE || '').trim() === '1') {
      log('FORECAST_EMAIL_FORCE=1 — re-sending even though failure alert already marked today');
    } else {
      log('Failure alert already sent today — skip');
      process.exit(0);
    }
  }

  /* Gate: the flash only goes out when FourVenues AND Toast were both pulled in the last 45 minutes.
     If they are older, the cloud pull is started here and awaited (max 12 min). */
  let fv = null;
  let gateReason = '';
  let fvOk = false;
  {
    const gate = await ensureDataFresh({ maxAgeMin: 45, waitMin: 12 });
    fv = gate.fv;
    fvOk = gate.ok;
    gateReason = gate.reason;
    log(`Data fresh (FourVenues + Toast) ok=${fvOk}${gateReason ? ' - ' + gateReason : ''}`);
  }

  const statusBase = {
    schedule: 'Mon–Fri 9:00 ET · retry 9:30 · only if FourVenues Forecast BS Actual OK · max 1/day',
    what: VIA === 'outlook'
      ? 'Auto Forecast flash email via local Outlook (no Azure Mail.Send needed)'
      : 'Auto Forecast flash email via Microsoft Graph Mail.Send',
    via: VIA,
    miamiDay: day,
    at: new Date().toISOString(),
    atLocal: new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }),
    attempt
  };

  const fvOkNow = fvOk;

  if (!fvOkNow) {
    const reason = gateReason || 'FourVenues / Toast not refreshed';
    if (!isFinal) {
      await fbPut('/rdg/scrapeStatus/forecastEmail', {
        ...statusBase,
        ok: false,
        pending: true,
        sent: false,
        message: `${reason} — will retry at 9:30 ET`
      });
      log(`Pending until 9:30: ${reason}`);
      process.exit(0);
    }
    try {
      await sendFailureAlert(reason);
      await fbPut('/rdg/scrapeStatus/forecastEmail', {
        ...statusBase,
        ok: false,
        sent: false,
        failedAlertSent: true,
        message: reason,
        error: reason
      });
      log('Failure alert sent');
    } catch (e) {
      await fbPut('/rdg/scrapeStatus/forecastEmail', {
        ...statusBase,
        ok: false,
        sent: false,
        failedAlertSent: false,
        message: reason,
        error: `Alert send failed: ${e.message}`
      });
      console.error(e);
      process.exit(1);
    }
    process.exit(0);
  }

  try {
    const live = day >= LIVE_FROM && FLASH_LIST.length > 0;
    if (day >= LIVE_FROM && !FLASH_LIST.length) throw new Error('No flash recipients: update2-recipients.txt is missing or empty on this PC');
    /* Always CC Matthias on Forecast emails, plus any extra FORECAST_EMAIL_CC addresses. Anyone in CC is taken out of To. */
    const rawCc = [ALERT_TO].concat(String(process.env.FORECAST_EMAIL_CC || '').split(/[;\r\n,]+/));
    const ccSeen = new Set();
    const FLASH_CC = rawCc.map(s => s.trim()).filter(s => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)).filter(s => { const k = s.toLowerCase(); if (ccSeen.has(k)) return false; ccSeen.add(k); return true; });
    const ccLow = new Set(FLASH_CC.map(s => s.toLowerCase()));
    const toList = FLASH_LIST.filter(s => !ccLow.has(s.toLowerCase()));
    const pack = await captureAllVenues(live ? toList : undefined, live ? FLASH_CC : undefined);
    /* Live: the same email as Forecast > Send all emails, to the full list, nothing added.
       Before LIVE_FROM: the old Matthias-only copy. */
    const subject = live
      ? await sendFlashEmail(pack, { to: toList, cc: FLASH_CC, html: String(pack.htmlBody || ''), live: true })
      : await sendFlashEmail(pack);
    await fbPut('/rdg/scrapeStatus/forecastEmail', {
      ...statusBase,
      ok: true,
      sent: true,
      pending: false,
      subject,
      venues: pack.results.map(r => r.venue),
      message: `Sent: ${subject}`
    });
    log(`Sent OK: ${subject}`);
    process.exit(0);
  } catch (e) {
    console.error(e);
    if (!isFinal) {
      await fbPut('/rdg/scrapeStatus/forecastEmail', {
        ...statusBase,
        ok: false,
        pending: true,
        sent: false,
        message: `9:00 attempt failed — will retry at 9:30: ${e.message}`,
        error: e.message
      });
      process.exit(0);
    }
    try {
      await sendFailureAlert(e.message);
      await fbPut('/rdg/scrapeStatus/forecastEmail', {
        ...statusBase,
        ok: false,
        sent: false,
        failedAlertSent: true,
        message: e.message,
        error: e.message
      });
    } catch (e2) {
      await fbPut('/rdg/scrapeStatus/forecastEmail', {
        ...statusBase,
        ok: false,
        sent: false,
        failedAlertSent: false,
        error: `${e.message} | alert: ${e2.message}`
      });
      process.exit(1);
    }
    process.exit(0);
  }
})().catch(err => {
  console.error(err);
  process.exit(1);
});
