'use strict';
/**
 * Automated Weekly Flash email — runs every Monday at 11:00 AM ET via Windows Scheduled Task
 * (`RDG-Weekly-Flash-Email-Mon11`).
 *
 * Opens the live RDG DJ Dashboard in headless Playwright, builds the exact same Weekly Flash pack
 * as Weekly Flash -> Send all emails (`window._buildVipFlashEmailPack()`), and sends via local
 * Outlook COM with Matthias in CC.
 *
 * Env:
 *   WEEKLY_FLASH_FORCE=1   Send even if already sent this week / not Monday 11 AM
 *   WEEKLY_FLASH_TEST=1    Send only to matthias@rivieradininggroup.com, do not record sent status
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { spawnSync } = require('child_process');
const { chromium } = require('playwright');

const FB_DB = 'rdg-dj-dashboard-default-rtdb.firebaseio.com';
const DASH_URL = process.env.FORECAST_DASHBOARD_URL || 'https://mlavenant.github.io/rdg-dj/';
const ALERT_TO = (process.env.FORECAST_EMAIL_ALERT_TO || 'matthias@rivieradininggroup.com').trim();
const FORCE = String(process.env.WEEKLY_FLASH_FORCE || '').trim() === '1';
const TEST = String(process.env.WEEKLY_FLASH_TEST || '').trim() === '1';

function log(msg) {
  console.log(`[weekly-flash-email ${new Date().toISOString()}] ${msg}`);
}
function miamiNowParts() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).formatToParts(new Date());
  const get = t => (parts.find(p => p.type === t) || {}).value || '';
  return {
    weekday: get('weekday'),
    date: `${get('year')}-${get('month')}-${get('day')}`,
    hour: Number(get('hour')) % 24,
    minute: Number(get('minute'))
  };
}
function fbGet(p) {
  return new Promise(resolve => {
    https.get(`https://${FB_DB}${p}.json`, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d || 'null')); } catch (_) { resolve(null); } });
    }).on('error', () => resolve(null));
  });
}
function fbPut(p, obj) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(obj);
    const req = https.request({
      hostname: FB_DB, path: `${p}.json`, method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}
function outlookSend({ to, cc, subject, htmlBody, inlinePaths, attachmentPaths }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdg-wflash-'));
  const htmlFile = path.join(tmpDir, 'body.html');
  const cfgFile = path.join(tmpDir, 'cfg.json');
  fs.writeFileSync(htmlFile, htmlBody, 'utf8');
  fs.writeFileSync(cfgFile, JSON.stringify({
    to: (to || []).join('; '),
    cc: (cc || []).join('; '),
    subject,
    htmlFile,
    inlines: inlinePaths || [],
    attachments: attachmentPaths || []
  }), 'utf8');
  const ps = `
$ErrorActionPreference = 'Stop'
$cfg = Get-Content -Raw -Path '${cfgFile.replace(/'/g, "''")}' -Encoding UTF8 | ConvertFrom-Json
$outlook = New-Object -ComObject Outlook.Application
$mail = $outlook.CreateItem(0)
$mail.To = $cfg.to
if ($cfg.cc) { $mail.CC = $cfg.cc }
$mail.Subject = $cfg.subject
foreach ($inl in $cfg.inlines) {
  $att = $mail.Attachments.Add($inl.path)
  $att.PropertyAccessor.SetProperty("http://schemas.microsoft.com/mapi/proptag/0x3712001F", $inl.cid)
}
foreach ($fp in $cfg.attachments) {
  $mail.Attachments.Add($fp) | Out-Null
}
$mail.HTMLBody = Get-Content -Raw -Path $cfg.htmlFile -Encoding UTF8
$mail.Send()
Write-Output 'OUTLOOK_SENT_OK'
`;
  const psFile = path.join(tmpDir, 'send.ps1');
  fs.writeFileSync(psFile, ps, 'utf8');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psFile], {
    encoding: 'utf8', timeout: 120000
  });
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  if (r.status !== 0 || !String(r.stdout || '').includes('OUTLOOK_SENT_OK')) {
    throw new Error(`Outlook send failed (${r.status}): ${r.stderr || r.stdout}`);
  }
}

/* Per-table and tier detail (nightData) has no schedule of its own. Refresh the last 10 nights and wait for it.
   A failure is logged and does not stop the email: totals come from the main Toast pull. */
async function refreshNightDetail() {
  const started = Date.now() - 5000;
  try {
    const r = spawnSync('gh', ['workflow', 'run', 'RDG Night DATA', '--repo', 'MLavenant/boh-dashboard'], { encoding: 'utf8', timeout: 60000, windowsHide: true });
    if (r.status !== 0) throw new Error(String(r.stderr || r.error || 'gh failed').trim());
    log('Night detail refresh started.');
    const deadline = Date.now() + 10 * 60000;
    while (Date.now() < deadline) {
      await new Promise(res => setTimeout(res, 15000));
      const s = await fbGet('/rdg/scrapeStatus/nightData');
      if (s && Date.parse(s.at || '') >= started) {
        log(`Night detail ${s.ok ? 'OK' : 'finished with errors'}: ${s.from} to ${s.to}, ${s.toastNights} Toast nights, ${s.fvNights} FourVenues nights, ${s.failed} failed.`);
        return;
      }
    }
    log('WARNING: night detail not refreshed within 10 minutes. Continuing.');
  } catch (e) {
    log('WARNING: night detail refresh failed: ' + (e.message || e));
  }
}

async function capturePack() {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await page.addInitScript(() => {
      try {
        localStorage.setItem('rdg_presence_name', 'RDG Automation');
        sessionStorage.setItem('rdg_session_active', '1');
        sessionStorage.setItem('rdg_session_activity', String(Date.now()));
      } catch (_) {}
    });
    await page.goto(DASH_URL + (DASH_URL.includes('?') ? '&' : '?') + '_auto=1&t=' + Date.now(), { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction(() => (
      typeof window._buildVipFlashEmailPack === 'function'
      && window._fbReady === true
      && typeof window.renderVIP === 'function'
      && !!window._toastActuals
      && Object.keys(window._toastActuals).length > 0
      && !!window._forecastLive
      && !!window._forecastLive.events
      && Object.keys(window._forecastLive.events).length > 0
    ), { timeout: 120000 });
    await page.waitForTimeout(4000);
    const pack = await page.evaluate(() => window._buildVipFlashEmailPack());
    if (!pack || !pack.htmlBody || !(pack.attachments || []).length || !(pack.inlines || []).length) {
      throw new Error('Weekly Flash pack missing HTML, inline summaries, or PDF');
    }
    return pack;
  } finally {
    await browser.close();
  }
}

(async () => {
  const now = miamiNowParts();
  if (!FORCE && !TEST) {
    if (now.weekday !== 'Mon') {
      log(`Skip: today is ${now.weekday} (runs Monday 11:00 AM ET).`);
      return;
    }
    if (now.hour < 11) {
      log(`Skip: ${now.hour}:${String(now.minute).padStart(2, '0')} ET is before 11:00 AM ET.`);
      return;
    }
    const prev = await fbGet('/rdg/scrapeStatus/weeklyFlashEmail');
    if (prev && prev.sent && prev.miamiDay === now.date) {
      log(`Already sent today (${now.date}): ${prev.subject}`);
      return;
    }
  }

  // Data gate (same rule as the forecast email): never send unless FourVenues AND Toast were freshly pulled.
  if (!TEST) {
    const { ensureDataFresh } = require('./data-fresh.cjs');
    const fresh = await ensureDataFresh({ maxAgeMin: 45, waitMin: 12 });
    if (!fresh.ok) throw new Error(`Data not fresh, Weekly Flash NOT sent: ${fresh.reason}`);
    log(`Data gate OK (FourVenues ${fresh.fv && fresh.fv.at}, Toast ${fresh.toast && fresh.toast.at}, dispatched=${fresh.dispatched}).`);
  }

  await refreshNightDetail();
  log('Capturing Weekly Flash email pack from live dashboard...');
  const pack = await capturePack();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdg-wflash-files-'));
  const inlinePaths = [];
  for (const inl of (pack.inlines || [])) {
    const fp = path.join(tmpDir, inl.filename || `${inl.cid}.jpg`);
    const buf = Buffer.from(inl.base64 || '', 'base64');
    if (buf.length < 5000 || buf[0] !== 0xFF || buf[1] !== 0xD8) {
      throw new Error(`Invalid or empty inline JPEG (${inl.filename || inl.cid}): ${buf.length} bytes`);
    }
    fs.writeFileSync(fp, buf);
    if (!fs.existsSync(fp) || fs.statSync(fp).size < 5000) {
      throw new Error(`Inline JPEG failed to write on disk: ${fp}`);
    }
    inlinePaths.push({ cid: inl.cid, path: fp });
  }
  if (inlinePaths.length < 3) {
    throw new Error(`Expected 3 inline location summaries, got ${inlinePaths.length}`);
  }
  const attachmentPaths = [];
  for (const att of (pack.attachments || [])) {
    const fp = path.join(tmpDir, att.filename || 'Weekly-Flash.pdf');
    const buf = Buffer.from(att.base64 || '', 'base64');
    if (buf.length < 10000 || buf.slice(0, 5).toString('ascii') !== '%PDF-') {
      throw new Error(`Invalid or empty PDF attachment (${att.filename || 'Weekly-Flash.pdf'}): ${buf.length} bytes`);
    }
    fs.writeFileSync(fp, buf);
    if (!fs.existsSync(fp) || fs.statSync(fp).size < 10000) {
      throw new Error(`PDF attachment failed to write on disk: ${fp}`);
    }
    attachmentPaths.push(fp);
  }
  if (!attachmentPaths.length) {
    throw new Error('Refusing to send Weekly Flash email: no PDF attachment verified on disk');
  }
  log(`Attachments verified on disk: ${attachmentPaths.length} PDF + ${inlinePaths.length} inline JPEGs`);

  const toList = TEST ? [ALERT_TO] : (pack.to || []);
  const ccSet = new Set((pack.cc || []).map(s => s.trim()).filter(Boolean));
  if (!TEST) ccSet.add(ALERT_TO);
  const ccList = TEST ? [] : [...ccSet];
  const subject = (TEST ? '[TEST] ' : '') + pack.subject;

  log(`Sending via Outlook -> To: ${toList.join(', ')} | CC: ${ccList.join(', ')} | Subject: ${subject}`);
  outlookSend({ to: toList, cc: ccList, subject, htmlBody: pack.htmlBody, inlinePaths, attachmentPaths });
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}

  if (!TEST) {
    await fbPut('/rdg/scrapeStatus/weeklyFlashEmail', {
      ok: true,
      sent: true,
      miamiDay: now.date,
      weekKey: pack.weekKey || '',
      at: new Date().toISOString(),
      subject,
      schedule: 'Every Monday at 11:00 AM ET (local Outlook task)',
      message: `Sent: ${subject}`
    });
  }
  log('DONE');
})().catch(async (err) => {
  console.error('FAILED:', err);
  if (!TEST) {
    try {
      await fbPut('/rdg/scrapeStatus/weeklyFlashEmail', {
        ok: false, sent: false, miamiDay: miamiNowParts().date,
        at: new Date().toISOString(), error: String(err && err.message || err)
      });
    } catch (_) {}
  }
  process.exit(1);
});
