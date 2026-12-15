/**
 * Weekly "Live Entertainment App : Approval as of Week NN" email for Takuma.
 *
 * Opens the live dashboard, reads how many performances are pending Finance Approval for each month and
 * location (window.faPendingSummary, the same rules as the Finance Approval page), and sends one email via
 * local Outlook. Every count links straight to that location and month on the Finance Approval page.
 * When nothing is pending the email says everything is clear and approved.
 *
 * Env:
 *   APPROVAL_NEWSLETTER_TO   default takuma@rivieradininggroup.com
 *   APPROVAL_NEWSLETTER_CC   optional, ';' separated. matthias@rivieradininggroup.com is always copied unless he is already a recipient.
 *   APPROVAL_NEWSLETTER_NAME optional greeting (tests). Default Takuma, or Greg for the Super Owner email.
 *   APPROVAL_NEWSLETTER_CADENCE  weekly (Monday, always) or daily (only while this audience still has something pending)
 *   APPROVAL_NEWSLETTER_TEST=1   send, but do not mark the production week as already sent
 *   APPROVAL_NEWSLETTER_FORCE=1   send even if this week's email already went out
 *   FORECAST_DASHBOARD_URL   default https://mlavenant.github.io/rdg-dj/
 *   ALERT_TO                 failures go here (default matthias@rivieradininggroup.com)
 *
 * Usage: node send-approval-newsletter.cjs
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
/* AUDIENCE=owner (Takuma, default) or super (the Super Owner version: only the nights above $30K / 5% of an over-budget month). */
const AUDIENCE = String(process.env.APPROVAL_NEWSLETTER_AUDIENCE || 'owner').trim().toLowerCase() === 'super' ? 'super' : 'owner';
const CADENCE = String(process.env.APPROVAL_NEWSLETTER_CADENCE || 'weekly').trim().toLowerCase() === 'daily' ? 'daily' : 'weekly';
const STATUS_PATH = (CADENCE === 'daily'
  ? (AUDIENCE === 'super' ? '/rdg/scrapeStatus/approvalNewsletterSuperDaily' : '/rdg/scrapeStatus/approvalNewsletterDaily')
  : (AUDIENCE === 'super' ? '/rdg/scrapeStatus/approvalNewsletterSuper' : '/rdg/scrapeStatus/approvalNewsletter'));
const DASH_URL = (process.env.FORECAST_DASHBOARD_URL || 'https://mlavenant.github.io/rdg-dj/').replace(/\/?$/, '/');
const ALERT_TO = (process.env.ALERT_TO || 'matthias@rivieradininggroup.com').trim();
const COPY_ALWAYS = 'matthias@rivieradininggroup.com';
const TO = String(process.env.APPROVAL_NEWSLETTER_TO || 'takuma@rivieradininggroup.com').split(/[;,]/).map(s => s.trim()).filter(Boolean);
const CC = String(process.env.APPROVAL_NEWSLETTER_CC || '').split(/[;,]/).map(s => s.trim()).filter(Boolean);
if (!TO.concat(CC).some(s => s.toLowerCase() === COPY_ALWAYS)) CC.push(COPY_ALWAYS);
const FORCE = String(process.env.APPROVAL_NEWSLETTER_FORCE || '').trim() === '1';
const DRY = String(process.env.APPROVAL_NEWSLETTER_DRY || '').trim() === '1';
const TEST = String(process.env.APPROVAL_NEWSLETTER_TEST || '').trim() === '1';
const GREET_NAME = String(process.env.APPROVAL_NEWSLETTER_NAME || '').trim();
const SUPER_NAME = 'Greg';

function log(msg) { console.log(`[approval-newsletter ${new Date().toISOString()}] ${msg}`); }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

function miamiToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
/* ISO week number of the Miami date (matches the "Week 49" in the Forecast flash subject). */
function isoWeek(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - dow);
  const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  return { week: Math.ceil(((dt - yearStart) / 86400000 + 1) / 7), year: dt.getUTCFullYear() };
}

function fb(method, fbPath, payload) {
  return new Promise((res, rej) => {
    const body = payload === undefined ? null : JSON.stringify(payload);
    const req = https.request({
      hostname: FB_DB, path: fbPath + '.json', method,
      headers: body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}
    }, r => {
      let d = '';
      r.on('data', c => d += c);
      r.on('end', () => {
        if (r.statusCode < 200 || r.statusCode >= 300) return rej(new Error(`Firebase ${method} ${fbPath} HTTP ${r.statusCode}`));
        try { res(d ? JSON.parse(d) : null); } catch (e) { rej(e); }
      });
    });
    req.on('error', rej);
    if (body) req.write(body);
    req.end();
  });
}

function outlookSend({ to, cc, subject, html }) {
  const ps1 = path.join(__dirname, 'outlook-send-mail.ps1');
  if (!fs.existsSync(ps1)) throw new Error(`Missing ${ps1}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rdg-approval-'));
  const htmlPath = path.join(tmp, 'body.html');
  fs.writeFileSync(htmlPath, html, 'utf8');
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-To', to.join(';'), '-Subject', subject, '-HtmlBodyPath', htmlPath];
  if (cc && cc.length) args.push('-Cc', cc.join(';'));
  const r = spawnSync('powershell.exe', args, { encoding: 'utf8' });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  if (r.status !== 0) throw new Error(`Outlook send failed (exit ${r.status}): ${(r.stderr || r.stdout || '').slice(0, 400)}`);
}

async function passSessionGate(page) {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('rdg_presence_name', 'RDG Automation');
      sessionStorage.setItem('rdg_session_active', '1');
      sessionStorage.setItem('rdg_session_activity', String(Date.now()));
    } catch (_) {}
  });
}
async function ensureSessionUnlocked(page) {
  const locked = await page.evaluate(() => document.body.classList.contains('session-locked')
    || !!(document.getElementById('sessionGate') && !document.getElementById('sessionGate').classList.contains('hidden')));
  if (!locked) return;
  log('Session gate visible, submitting automation name…');
  await page.fill('#sessionGateName', 'RDG Automation');
  await page.click('#sessionGate .btn-save');
  await page.waitForFunction(() => {
    const gate = document.getElementById('sessionGate');
    return !document.body.classList.contains('session-locked') && (!gate || gate.classList.contains('hidden'));
  }, { timeout: 60000 });
  await page.waitForTimeout(1500);
}

/** Pending approvals by month and location, read from the live dashboard. */
async function readSummary() {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    page.setDefaultTimeout(180000);
    await passSessionGate(page);
    const url = `${DASH_URL}?_auto=1&t=${Date.now()}`;
    log(`Opening ${url}`);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await ensureSessionUnlocked(page);
    await page.waitForFunction(() => typeof window.faPendingSummary === 'function'
      && window._financeSnapReady && window._fbSchedLiveReady
      && typeof SCHED !== 'undefined' && SCHED.length > 50, { timeout: 150000 });
    await page.waitForTimeout(2500);
    const s = await page.evaluate(() => window.faPendingSummary(undefined, true));
    s.list = await page.evaluate(() => (typeof window.faPendingList === 'function' ? window.faPendingList(undefined, true) : []));
    const version = await page.evaluate(() => window.RDG_APP_VERSION || '');
    log(`Dashboard v${version}: ${s.total} pending (${s.owner} Owner, ${s.superOwner} Super Owner)`);
    return s;
  } finally {
    await browser.close();
  }
}

function link(params) {
  const q = Object.keys(params).map(k => `${k}=${encodeURIComponent(params[k])}`).join('&');
  return `${DASH_URL}?${q}`;
}

function buildEmail(s, et) {
  const SHORT = { 'Casa Neos Beach Club': 'Beach Club', 'Casa Neos Lounge': 'CN Lounge', 'MILA Lounge': 'MILA', 'HONO Lounge': 'HONO' };
  const isSuper = AUDIENCE === 'super';
  const key = isSuper ? 'superOwner' : 'owner';
  const mine = s[key] || 0;
  const otherN = isSuper ? s.owner : s.superOwner;
  const otherName = isSuper ? 'Owner' : `Super Owner (${SUPER_NAME})`;
  const wk = isoWeek(et);
  const subject = `Live Entertainment App : Approval as of Week ${wk.week}${isSuper ? ' : Super Owner' : ''}`;
  const label = new Date(`${et}T12:00:00`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  const months = s.months.filter(m => (m[key] || 0) > 0);
  const font = 'font-family:Segoe UI,Arial,sans-serif;color:#1c1c1e;font-size:14px;line-height:1.5';
  const money = n => (n == null || !isFinite(n)) ? '&ndash;' : '$' + Math.round(n).toLocaleString('en-US');
  const day = ds => new Date(`${ds}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  let h = `<div style="${font}">`;
  h += `<p style="margin:0 0 4px;font-size:12px;color:#8e8e93;text-transform:uppercase;letter-spacing:.06em">Live Entertainment App &middot; Finance Approval${isSuper ? ' &middot; Super Owner' : ''}</p>`;
  h += `<p style="margin:0 0 14px;font-size:18px;font-weight:800">Approval as of Week ${wk.week} <span style="font-weight:600;color:#8e8e93;font-size:13px">&middot; ${esc(label)}</span></p>`;
  const greet = GREET_NAME || (isSuper ? SUPER_NAME : 'Takuma');
  h += `<p>Hi ${esc(greet)},</p>`;

  const summaryLink = link({ view: 'finance' });
  if (s.owner === 0 && s.superOwner === 0) {
    h += `<p style="padding:14px 16px;background:#ecfdf5;border-left:4px solid #059669;border-radius:4px;font-weight:700;color:#065f46">Everything is clear. All performances are approved.</p>`;
  } else if (mine === 0) {
    h += `<p style="padding:14px 16px;background:#ecfdf5;border-left:4px solid #059669;border-radius:4px;font-weight:700;color:#065f46">Nothing is waiting for you. All of your performances are approved.</p>`;
    h += `<p>${otherN} performance${otherN === 1 ? ' is' : 's are'} with the ${otherName}${isSuper ? '' : ' because the fee is above $30K or above 5% of an over-budget month'}.</p>`;
    h += `<p style="margin:16px 0"><a href="${esc(summaryLink)}" style="display:inline-block;padding:11px 22px;background:#0b2e40;color:#ffffff;font-weight:800;border-radius:8px;text-decoration:none">Open Summary</a></p>`;
  } else {
    const monthsWord = months.length === 1 ? 'month' : 'months';
    h += `<p><b style="font-size:16px">${mine} performance${mine === 1 ? '' : 's'}</b> waiting for your approval across <b>${months.length} ${monthsWord}</b>. Click any number to go straight to that location and month in Finance Approval.</p>`;
    const th = 'padding:8px 10px;text-align:center;font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:#6b7280;border-bottom:2px solid #e5e7eb;background:#f9fafb';
    const td = 'padding:9px 10px;text-align:center;border-bottom:1px solid #eef0f2;font-size:14px';
    h += '<table cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:10px 0 6px;border:1px solid #e5e7eb;border-radius:8px">';
    h += `<tr><th style="${th};text-align:left">Month</th>`;
    s.venues.forEach(v => { h += `<th style="${th}">${esc(SHORT[v] || v)}</th>`; });
    h += `<th style="${th}">Total</th></tr>`;
    months.forEach(m => {
      const top = s.venues.map(v => ({ v, n: (m.venues[v] || {})[key] || 0 })).sort((a, b) => b.n - a.n)[0].v;
      const monthLink = link({ view: 'finance', venue: top, year: s.year, month: m.index });
      h += `<tr><td style="${td};text-align:left;font-weight:700"><a href="${esc(monthLink)}" style="color:#0f172a;text-decoration:none">${esc(m.name)} ${s.year}</a></td>`;
      s.venues.forEach(v => {
        const n = (m.venues[v] || {})[key] || 0;
        if (!n) { h += `<td style="${td};color:#c7cbd1">&ndash;</td>`; return; }
        const href = link({ view: 'finance', venue: v, year: s.year, month: m.index });
        h += `<td style="${td}"><a href="${esc(href)}" style="display:inline-block;min-width:28px;padding:3px 9px;border-radius:12px;background:#fef3c7;color:#92400e;font-weight:800;text-decoration:none">${n}</a></td>`;
      });
      h += `<td style="${td};font-weight:800"><a href="${esc(monthLink)}" style="color:#0f172a;text-decoration:none">${m[key]}</a></td></tr>`;
    });
    const tot = (v) => months.reduce((a, m) => a + ((m.venues[v] || {})[key] || 0), 0);
    h += `<tr><td style="${td};text-align:left;font-weight:800;background:#f9fafb;border-bottom:0">Total</td>`;
    s.venues.forEach(v => { h += `<td style="${td};font-weight:800;background:#f9fafb;border-bottom:0">${tot(v) || '&ndash;'}</td>`; });
    h += `<td style="${td};font-weight:900;background:#f9fafb;border-bottom:0">${mine}</td></tr></table>`;

    /* The nights themselves: fee against the return they are expected to bring. */
    const list = (s.list || []).filter(x => x.lane === (isSuper ? 'super' : 'owner'));
    if (list.length && list.length <= 40) {
      const lth = 'padding:6px 9px;text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:#6b7280;border-bottom:2px solid #e5e7eb;background:#f9fafb';
      const ltd = 'padding:7px 9px;border-bottom:1px solid #eef0f2;font-size:13px;vertical-align:top';
      h += `<p style="margin:16px 0 6px;font-size:12px;font-weight:800;letter-spacing:.05em;text-transform:uppercase;color:#48484a">Performances waiting</p>`;
      h += '<table cellpadding="0" cellspacing="0" style="border-collapse:collapse;border:1px solid #e5e7eb">';
      h += `<tr><th style="${lth}">Date</th><th style="${lth}">Location</th><th style="${lth}">Performance</th><th style="${lth};text-align:right">Fee</th><th style="${lth};text-align:right">Expected return<br><span style="text-transform:none;font-weight:600">BS Target</span></th><th style="${lth};text-align:right">ROI target</th><th style="${lth}">Why</th></tr>`;
      list.forEach(x => {
        const rowLink = link({ view: 'finance', venue: x.venue, year: s.year, month: x.mi });
        h += `<tr><td style="${ltd};white-space:nowrap"><a href="${esc(rowLink)}" style="color:#0f172a;text-decoration:none">${esc(day(x.d))}</a></td>`
          + `<td style="${ltd};white-space:nowrap">${esc(SHORT[x.venue] || x.venue)}</td>`
          + `<td style="${ltd};font-weight:700">${esc(x.dj)}</td>`
          + `<td style="${ltd};text-align:right;white-space:nowrap">${money(x.fee)}</td>`
          + `<td style="${ltd};text-align:right;white-space:nowrap;font-weight:700">${money(x.bsT)}</td>`
          + `<td style="${ltd};text-align:right;white-space:nowrap">${x.roiT ? (Math.round(x.roiT * 10) / 10) + 'x' : '&ndash;'}</td>`
          + `<td style="${ltd};white-space:nowrap;color:#92400e">${esc(x.why)}</td></tr>`;
      });
      h += '</table>';
    }

    h += `<p style="margin:16px 0"><a href="${esc(summaryLink)}" style="display:inline-block;padding:11px 22px;background:#047857;color:#ffffff;font-weight:800;border-radius:8px;text-decoration:none">Open Finance Approval</a></p>`;
    h += `<p style="font-size:13px;color:#4b5563">It opens on the Summary (Scheduled, Budget and Pending approval for each location). Click a location to see each performance with its fee, the BS Target it should return, and the previous performance, then approve one by one${isSuper ? '' : ', or use <b>Approve all</b> to approve every performance waiting for you in one click'}.</p>`;
    if (otherN > 0) {
      h += `<p style="font-size:12px;color:#6b7280">Not in the table: ${otherN} performance${otherN === 1 ? '' : 's'} with the ${otherName}${isSuper ? '' : ', above $30K or above 5% of an over-budget month'}.</p>`;
    }
  }
  if (isSuper && s.tbdHeld > 0) {
    h += `<p style="font-size:12px;color:#6b7280">Not counted: ${s.tbdHeld} performance${s.tbdHeld === 1 ? '' : 's'} with the DJ still TBD. ${s.tbdHeld === 1 ? 'It stays' : 'They stay'} pending in the app and will show up here as soon as a DJ is named.</p>`;
  }
  const cadenceNote = CADENCE === 'daily'
    ? 'Sent each morning while performances are waiting for your approval. The weekly email still goes out every Monday.'
    : 'Sent every Monday at 10:00 AM ET.';
  h += `<p style="margin-top:22px;font-size:11px;color:#8e8e93">${cadenceNote} Fees under $5,000 are approved on their own and are not counted.</p>`;
  h += '</div>';
  return { subject, html: h, week: wk.week };
}

async function sendAlert(reason) {
  try {
    outlookSend({
      to: [ALERT_TO],
      subject: `ALERT: Approval email failed · ${miamiToday()}`,
      html: `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px"><p>The weekly Approval email to Takuma did <b>not</b> send.</p><p><b>Reason:</b> ${esc(reason)}</p></div>`
    });
  } catch (e) { console.error('Alert send failed:', e.message); }
}

(async () => {
  const et = miamiToday();
  const wk = isoWeek(et);
  const weekKey = `${wk.year}-W${String(wk.week).padStart(2, '0')}`;
  log(`Miami ${et} · ${weekKey} · to=${TO.join(';')}${CC.length ? ' · cc=' + CC.join(';') : ''}`);

  let prev = null;
  try { prev = await fb('GET', STATUS_PATH); } catch (e) { log(`Status read warn: ${e.message}`); }
  if (!TEST && !FORCE && CADENCE === 'daily' && prev && prev.miamiDay === et && prev.sent === true) {
    log('Today\'s reminder already sent — skip (APPROVAL_NEWSLETTER_FORCE=1 to resend)');
    process.exit(0);
  }
  if (!TEST && !FORCE && CADENCE !== 'daily' && prev && prev.weekKey === weekKey && prev.sent === true) {
    log('This week\'s email already sent — skip (APPROVAL_NEWSLETTER_FORCE=1 to resend)');
    process.exit(0);
  }

  try {
    /* Reads the latest saved data only. No cloud pull is started here; the morning schedule owns the Toast and FourVenues pulls. */
    if (!DRY) {
      const gate = await ensureDataFresh({ maxAgeMin: 45, dispatch: false });
      if (!gate.ok) log(`Data older than 45 min (${gate.reason}). Sending the latest saved data; no pull started.`);
    }
    const summary = await readSummary();
    const mine = AUDIENCE === 'super' ? summary.superOwner : summary.owner;
    if (CADENCE === 'daily' && !(mine > 0)) {
      log(`Nothing pending for the ${AUDIENCE} — daily reminder not sent`);
      process.exit(0);
    }
    const mail = buildEmail(summary, et);
    if (DRY) {
      const out = path.join(__dirname, 'logs', 'approval-newsletter-preview.html');
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, `<!doctype html><meta charset="utf-8"><title>${esc(mail.subject)}</title>${mail.html}`, 'utf8');
      log(`DRY RUN: nothing sent. Subject "${mail.subject}". Preview: ${out}`);
      process.exit(0);
    }
    outlookSend({ to: TO, cc: CC, subject: mail.subject, html: mail.html });
    if (TEST) {
      log(`TEST send OK (production schedule not marked): ${mail.subject}`);
      process.exit(0);
    }
    await fb('PUT', STATUS_PATH, {
      sent: true, weekKey, miamiDay: et, at: new Date().toISOString(),
      atLocal: new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }),
      to: TO, subject: mail.subject, pendingOwner: summary.owner, pendingSuperOwner: summary.superOwner,
      message: `Sent: ${mail.subject}`
    });
    log(`Sent OK: ${mail.subject}`);
    process.exit(0);
  } catch (e) {
    console.error(e);
    try { await fb('PUT', STATUS_PATH, { sent: false, weekKey, miamiDay: et, at: new Date().toISOString(), error: e.message }); } catch (_) {}
    await sendAlert(e.message);
    process.exit(1);
  }
})();
