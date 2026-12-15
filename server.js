// קו שירים - מתקשרים, אומרים שם של שיר, והוא נמשך מיוטיוב.
//
// הזרימה בשיחה (שלוחת API בימות, ברירת מחדל 7):
//   1. המתקשר אומר את שם השיר ומקיש סולמית (הקלטה).
//   2. ג'מיני מתמלל (כמה מודלים במקביל, כדי שעומס על אחד לא יפיל שיחה).
//      אם ג'מיני לא זמין - זיהוי הדיבור המובנה של ימות כגיבוי.
//   3. חיפוש ביוטיוב (InnerTube, בלי מפתח). ברגע שנמצא שיר הוא מתחיל לרדת
//      ברקע (הורדה מראש), בזמן שהמתקשר שומע את התפריט:
//        1 = להשמיע עכשיו (בדרך כלל כבר מוכן - מתחיל מיד, כקובץ שלם אחד)
//        2 = רק לשמור בספרייה (יורד ברקע, אפשר להמשיך או לנתק)
//        3 = התוצאה הבאה   4 = חיפוש אחר
//   4. ההורדה: yt-dlp חם (ytworker.py) -> ffmpeg (8kHz מונו, 2 מעברים) -> קובץ
//      אחד בשלוחת הספרייה. אין פיצול לחלקים, ולכן אין שום תפר באמצע השיר.
//
// הספרייה (ברירת מחדל שלוחה 6) היא שלוחת השמעת קבצים רגילה של ימות. הקבצים
// ממוספרים 000, 001, ... כמו שימות מצפה, ולכן נכנסים לשלוחה ושומעים את כל
// המאגר עם מקשי הדפדוף הרגילים. האינדקס (איזה סרטון הוא איזה מספר) נשמר
// כקובץ טקסט בשלוחת העבודה, כך ששיר שכבר ירד מתנגן מיד בפעם הבאה.
//
// הכול רץ על Render חינמי (0.1 מעבד, 512MB): הורדה אחת בכל פעם, בלי הזרמה.

'use strict';

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// ======================================================================
// הגדרות
// ======================================================================
const env = process.env;
const int = (v, d, lo, hi) => Math.min(hi, Math.max(lo, parseInt(v, 10) || d));
const clean = v => String(v || '').replace(/^\/+|\/+$/g, '');
const list = v => String(v || '').split(',').map(s => s.trim()).filter(Boolean);

const TOKEN = String(env.YEMOT_TOKEN || '').trim();
const YM = env.YEMOT_BASE || 'https://www.call2all.co.il/ym/api/';
const WORK = clean(env.EXT_PATH || '8');          // הקלטות, קובץ שקט, אינדקס
const LIB = clean(env.LIB_PATH || '6');           // ספריית השירים
const INDEX_FILE = 'kavlib.txt';

const KEYS = list(env.GEMINI_API_KEYS);
const GBASE = (env.GEMINI_BASE || 'https://generativelanguage.googleapis.com/v1beta/models/').replace(/\/*$/, '/');
// סדר עדיפות למודלים. lite קודם: פחות עומס, מהיר יותר, ומתמלל עברית היטב.
// בעלייה השרת שואל את גוגל אילו מודלים קיימים ומשלים את הרשימה לבד.
const STT_PREF = list(env.STT_MODELS || 'gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-3.5-flash');
const STT_MS = int(env.STT_MS, 28000, 8000, 90000);       // תקציב כולל לתמלול
const STT_REQ_MS = int(env.STT_REQ_MS, 15000, 4000, 60000); // בקשה בודדת
const STT_HEDGE_MS = int(env.STT_HEDGE_MS, 4000, 1000, 20000); // אחרי כמה זמן לשלוח במקביל למודל נוסף
// גיבוי: זיהוי הדיבור של ימות (צורך יחידות במערכת). 0 = כבוי.
const YEMOT_STT = env.YEMOT_STT !== '0';

const YTDLP = env.YTDLP_PATH || 'yt-dlp';
const FFMPEG = env.FFMPEG_PATH || 'ffmpeg';
const POT = env.POT_BASE_URL === undefined ? 'http://127.0.0.1:4416' : String(env.POT_BASE_URL).trim();
const YT_CLIENTS = env.YT_CLIENTS || 'tv,web_safari,mweb';
// האיכות הכי טובה מיוטיוב: שמע בלבד (opus כ-160k). בלי גרסאות DRC (דחיסת עוצמה של
// יוטיוב - בדיוק ה"הנמכות" שאסור לנו). 18 = סאונד מתוך סרטון 360p (AAC כ-96k), גיבוי בלבד.
const YT_FORMAT = env.YT_FORMAT || 'bestaudio[format_id!*=drc]/bestaudio/18/best';
// ----- שמע לטלפון: נקי, חלק, בלי שום שינוי עוצמה באמצע השיר -----
// כללי ברזל (נלמדו בדרך הקשה, 19.11.2026):
//   * אסור compressor/limiter רגיל: כל אחד מהם מנמיך ומעלה תוך כדי השיר,
//     וזה נשמע בטלפון כ"קטיעות" ו"הנמכות". גרסאות 2-4 עשו את זה.
//   * העוצמה נקבעת פעם אחת לכל השיר: מודדים את השיא, ומגבירים בהגברה קבועה
//     עד ש-השיא יגיע ל--1dB. השיר כולו עולה יחד, בלי שום תנועה.
// השלבים:
//   0. המרה ל-8kHz מונו עם soxr (הממיר הכי איכותי ב-ffmpeg; מונע צלצולים
//      ו"מתכתיות" שממיר רגיל משאיר בהורדה כזאת חדה).
//   1. EQ עדין: חיתוך בס עמוק מתחת 90Hz (הקו לא מעביר אותו, והוא רק "גונב"
//      עוצמה מכל השאר), והבלטה קלה של 2.8kHz - בהירות ו"חיות" בקול.
//   2. מדידת שיא, 3. הגברה קבועה + dither משולש ל-16 ביט (צליל נקי בקטעים שקטים).
// AUDIO_FILTER=off = המרה בלבד. AUDIO_PEAK = יעד השיא ב-dB (ברירת מחדל -1).
const AUDIO_EQ = env.AUDIO_EQ || 'highpass=f=90:p=2,equalizer=f=2800:t=q:w=0.8:g=2';
const AUDIO_ON = env.AUDIO_FILTER !== 'off';
const AUDIO_PEAK = Math.min(-0.1, Math.max(-12, parseFloat(env.AUDIO_PEAK) || -1));
const RESAMPLE = 'aresample=8000:resampler=soxr:precision=28';
const DITHER = 'aresample=osf=s16:dither_method=triangular';
// גרסת העיבוד. שירים שעובדו בגרסה אחרת מעובדים מחדש ברקע (AUDIO_UPGRADE=0 מכבה)
const AUDIO_VER = AUDIO_ON ? 5 : 1;
const AUDIO_FILTER = AUDIO_ON;   // לתאימות עם שאר הקוד: "האם מעבדים"

const REC_MAX = int(env.REC_MAX, 10, 3, 30);
const MAX_SEC = int(env.SONG_MAX_MIN, 12, 1, 30) * 60;
const DL_MS = int(env.DL_MS, 300000, 60000, 900000);     // תקרה להורדה+המרה+העלאה
const WAIT_MS = int(env.WAIT_MS, 420000, 60000, 900000); // כמה זמן מתקשר ממתין לשיר
const PORT = env.PORT || 3000;

// ----- בלי המתנה, ובלי שום חיתוך -----
// השיר תמיד מתנגן כקובץ שלם אחד (אין פיצול לחלקים, ולכן אין שום תפר).
// ההמתנה נחסכת אחרת: ברגע שהחיפוש מוצא שיר, מתחילים להוריד אותו ברקע
// (PREFETCH), בזמן שהמתקשר עוד שומע את התפריט. השיר מועלה לקובץ זמני בשלוחת
// העבודה, וכשהמתקשר מקיש 1 הוא מתחיל מיד. שיר שלא נבחר - ההורדה שלו מבוטלת
// והוא לא נכנס לספרייה. PREFETCH=0 מכבה.
const PREFETCH = env.PREFETCH !== '0';
const SPEC_TTL = int(env.SPEC_TTL_MIN, 30, 5, 180) * 60000;  // כמה זמן שומרים שיר שהורד מראש ולא נבחר
const PRE = 'kavpre_';    // שם הקבצים הזמניים בשלוחת העבודה

// ======================================================================
// עוזרים
// ======================================================================
const enc = encodeURIComponent;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n || 200);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// טקסט להקראה: ימות לא מקריאה סימנים, ופסיק/שווה/נקודה שוברים את התחביר.
// משאירים אותיות (עברית ולועזית), ספרות ורווחים.
const say = s => String(s || '')
  .replace(/[^\p{L}\p{N}\s]/gu, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, 160);

async function http(url, opt, ms) {
  return fetch(url, { ...(opt || {}), signal: AbortSignal.timeout(ms || 15000) });
}

// ======================================================================
// ימות: API
// ======================================================================
const ivr = p => 'ivr2:/' + clean(p);

async function ymGet(method, params, ms) {
  const qs = Object.entries({ token: TOKEN, ...params }).map(([k, v]) => k + '=' + enc(v)).join('&');
  const r = await http(YM + method + '?' + qs, {}, ms || 15000);
  const j = await r.json().catch(() => ({}));
  if (j.responseStatus !== 'OK') {
    const e = new Error(method + ': ' + short(j.message || JSON.stringify(j), 160));
    e.yemot = j;
    throw e;
  }
  return j;
}

async function ymPostForm(method, fields, ms) {
  const f = new FormData();
  f.append('token', TOKEN);
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  const r = await http(YM + method, { method: 'POST', body: f }, ms || 20000);
  const j = await r.json().catch(() => ({}));
  if (j.responseStatus !== 'OK') throw new Error(method + ': ' + short(j.message || JSON.stringify(j), 160));
  return j;
}

const listDir = p => ymGet('GetIVR2Dir', { path: ivr(p) }, 12000);

async function uploadAudio(p, buf, ms) {
  // הצורה הראשונה היא זו שעבדה בייצור; האחרות גיבוי לשינויים בצד של ימות
  const tries = [{ q: true, field: 'file' }, { q: true, field: 'upload' }, { q: false, field: 'file' }];
  let last = '';
  for (const a of tries) {
    try {
      const f = new FormData();
      let url = YM + 'UploadFile';
      if (a.q) url += '?token=' + enc(TOKEN) + '&path=' + enc(ivr(p)) + '&convertAudio=1';
      else { f.append('token', TOKEN); f.append('path', ivr(p)); f.append('convertAudio', '1'); }
      f.append(a.field, new Blob([buf], { type: 'audio/wav' }), path.basename(p));
      const r = await http(url, { method: 'POST', body: f }, ms || 30000);
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.responseStatus === 'OK') return;
      last = short(j.message || JSON.stringify(j), 160);
    } catch (e) { last = e.message; }
  }
  throw new Error('העלאה לימות נכשלה: ' + last);
}

async function downloadAudio(p) {
  let last = '';
  for (let i = 0; i < 5; i++) {
    try {
      const r = await http(YM + 'DownloadFile?token=' + enc(TOKEN) + '&path=' + enc(ivr(p)), {}, 12000);
      const b = Buffer.from(await r.arrayBuffer());
      if (r.ok && b.length > 100 && b.subarray(0, 4).toString() === 'RIFF') return b;
      last = r.status + ' ' + short(b.subarray(0, 100).toString('utf8'), 100);
    } catch (e) { last = e.message; }
    await sleep(400 + i * 300);
  }
  throw new Error('הורדת ההקלטה מימות נכשלה: ' + last);
}

// מחיקה היא "כמה שיוצא": לעולם לא מעכבת שיחה. מוחקים רק קבצים שהשרת יצר.
function del(p) {
  http(YM + 'FileAction?token=' + enc(TOKEN) + '&action=delete&what=' + enc(ivr(p)), {}, 8000).catch(() => {});
}

// קובץ טקסט: מחזיר null אם הקובץ לא קיים
async function readText(p) {
  try {
    const j = await ymGet('GetTextFile', { what: ivr(p) }, 12000);
    return typeof j.contents === 'string' ? j.contents : '';
  } catch (e) {
    // אולי הקובץ פשוט לא קיים: בודקים ברשימת התיקייה, ורק אז מחזירים null
    const dir = path.posix.dirname('/' + clean(p));
    const name = path.posix.basename(p);
    const d = await listDir(dir); // אם גם זה נכשל - זורק, וזה נכון
    // ימות מחזירה כמה רשימות (קבצי שמע, ini, טקסט...). בודקים בכולן.
    const all = Object.values(d).filter(Array.isArray).flat();
    if (!all.some(f => f && (f.name === name || f.fileName === name || f === name))) return null;
    throw e;
  }
}
const writeText = (p, contents) => ymPostForm('UploadTextFile', { what: ivr(p), contents }, 20000);

// ======================================================================
// קובץ שקט (שנייה), להמתנות. נוצר ומועלה פעם אחת.
// ======================================================================
function wav(pcm, rate) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
const SIL = 'kavsil';
let silP = null;
function ensureSilence() {
  if (!TOKEN) return Promise.resolve(false);
  if (!silP) {
    silP = uploadAudio(WORK + '/' + SIL + '.wav', wav(Buffer.alloc(8000 * 2), 8000), 15000)
      .then(() => true)
      .catch(e => { log('קובץ שקט: נכשל -', e.message); silP = null; return false; });
  }
  return silP;
}

// ======================================================================
// הספרייה: קבצים ממוספרים בשלוחת הספרייה + אינדקס בשלוחת העבודה
// ======================================================================
const lib = {
  loaded: false,
  items: {},           // videoId -> { n: '007', t: 'שם', d: 1700000000 }
  files: new Set(),    // שמות הקבצים בשלוחה (בלי סיומת), מתוך ימות
  filesAt: 0,
  reserved: new Set(), // מספרים שהוקצו להורדות שעוד רצות
  saving: Promise.resolve()
};
const num3 = n => String(n).padStart(3, '0');

async function libFiles(force) {
  if (!force && lib.filesAt && Date.now() - lib.filesAt < 60000) return lib.files;
  const j = await listDir(LIB);
  const s = new Set();
  for (const f of (j.files || [])) if (f && f.name) s.add(String(f.name).replace(/\.[^.]+$/, ''));
  lib.files = s;
  lib.filesAt = Date.now();
  return s;
}

async function libLoad() {
  if (lib.loaded) return;
  const txt = await readText(WORK + '/' + INDEX_FILE);
  let items = {};
  if (txt) {
    try { items = JSON.parse(txt).items || {}; }
    catch (e) { throw new Error('האינדקס פגום, לא דורסים אותו: ' + e.message); }
  }
  lib.items = items;
  lib.loaded = true;
  log('ספרייה: האינדקס נטען,', Object.keys(items).length, 'שירים');
}

// שיר שקיים גם באינדקס וגם כקובץ בשלוחה. אם מישהו מחק את הקובץ - לא בספרייה.
async function libHas(vid) {
  await libLoad();
  const it = lib.items[vid];
  if (!it) return null;
  const files = await libFiles(false);
  if (files.has(it.n)) return it;
  // אולי הרשימה במטמון ישנה (השיר רק עכשיו עלה) - בודקים שוב
  if ((await libFiles(true)).has(it.n)) return it;
  return null;
}

async function libReserve() {
  await libLoad();
  const files = await libFiles(true);
  let max = -1;
  const bump = n => { if (/^\d+$/.test(n)) max = Math.max(max, parseInt(n, 10)); };
  files.forEach(bump);
  Object.values(lib.items).forEach(it => bump(it.n));
  lib.reserved.forEach(bump);
  const n = num3(max + 1);
  lib.reserved.add(n);
  return n;
}

// שמירות האינדקס רצות בתור, אחת אחרי השנייה
function libAdd(vid, n, title) {
  const prev = lib.items[vid];
  lib.items[vid] = { n, t: short(title, 120), d: prev ? prev.d : Math.floor(Date.now() / 1000), a: AUDIO_VER };
  lib.files.add(n);
  lib.reserved.delete(n);
  lib.saving = lib.saving.then(async () => {
    const body = JSON.stringify({ v: 1, items: lib.items });
    for (let i = 0; i < 3; i++) {
      try { await writeText(WORK + '/' + INDEX_FILE, body); return; }
      catch (e) { log('אינדקס: שמירה נכשלה (' + (i + 1) + ')', e.message); await sleep(2000 * (i + 1)); }
    }
  });
  return lib.saving;
}

// הגדרת שלוחת הספרייה. ברירת המחדל: שלוחת API של השרת (/library), עם תפריט
// "שיר חדש / שירים קודמים" ודפדוף עם שמות השירים. LIB_MODE=playfile = השמעת
// קבצים רגילה של ימות. נוגעים רק בשלוחה ריקה, playfile, או API שלנו.
const SELF_URL = String(env.RENDER_EXTERNAL_URL || env.SELF_URL || '').replace(/\/$/, '');
const API_EXT = clean(env.API_EXT || '7');
async function libSetupExt() {
  if (env.LIB_AUTOSETUP === '0') return 'כבוי (LIB_AUTOSETUP=0)';
  const p = LIB + '/ext.ini';
  const cur = await readText(p);
  const type = ((cur || '').match(/^\s*type\s*=\s*(\S+)/m) || [])[1] || '';
  const link = ((cur || '').match(/^\s*api_link\s*=\s*(\S+)/m) || [])[1] || '';
  const mine = type === 'api' && /\/library$/.test(link);
  if (type && type !== 'playfile' && !mine) {
    return 'אזהרה: השלוחה מוגדרת כ-' + type + ' ולכן לא נגעתי בה';
  }
  if (env.LIB_MODE === 'playfile' || !SELF_URL) {
    if (type === 'playfile') return 'השמעת קבצים רגילה';
    await writeText(p, 'type=playfile\n');
    return 'הוגדרה כהשמעת קבצים';
  }
  const want = SELF_URL + '/library';
  if (mine && link === want) return 'תפריט ספרייה (API) פעיל';
  await writeText(p, 'type=api\napi_link=' + want + '\n');
  return 'הוגדרה עכשיו כתפריט ספרייה: ' + want;
}

// כל השירים שבספרייה, החדש ביותר ראשון
async function libSongs() {
  await libLoad();
  const files = await libFiles(true);
  const out = Object.values(lib.items).filter(it => files.has(it.n)).map(it => ({ n: it.n, t: it.t }));
  const known = new Set(out.map(x => x.n));
  for (const f of files) if (/^\d+$/.test(f) && !known.has(f)) out.push({ n: f, t: '' });
  return out.sort((a, b) => parseInt(b.n, 10) - parseInt(a.n, 10));
}

// ======================================================================
// עוגיות יוטיוב (COOKIES_B64): חובה מכתובת ענן, אחרת יוטיוב חוסמת כבוט
// ======================================================================
let COOKIE_FILE = '';
let cookieInfo = 'לא הוגדרו';
function setupCookies() {
  const raw = String(env.COOKIES_B64 || '').trim();
  if (!raw) { cookieInfo = 'לא הוגדרו (COOKIES_B64 ריק)'; return; }
  try {
    let text;
    if (raw.includes('\t') || /^#\s*(Netscape\s+)?HTTP Cookie File/i.test(raw)) text = raw;
    else {
      const buf = Buffer.from(raw.replace(/-----(BEGIN|END)[^-]*-----/g, '').replace(/\s+/g, ''), 'base64');
      const utf16 = (buf[0] === 0xff && buf[1] === 0xfe) || (buf.length > 1 && buf[1] === 0);
      text = buf.toString(utf16 ? 'utf16le' : 'utf8');
    }
    const body = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').trim();
    const header = /^#\s*(Netscape\s+)?HTTP Cookie File/i.test(body) ? '' : '# Netscape HTTP Cookie File\n';
    COOKIE_FILE = path.join(os.tmpdir(), 'yt-cookies.txt');
    fs.writeFileSync(COOKIE_FILE, header + body + '\n');
    const lines = body.split('\n').filter(l => l && (!l.startsWith('#') || l.startsWith('#HttpOnly_')));
    const login = /__Secure-3PSID|__Secure-1PSID|\tSID\t/.test(body);
    cookieInfo = lines.length + ' עוגיות' + (login ? ', כולל התחברות' : ', בלי עוגיית התחברות!');
    cookieEnvHash = sha(raw);
    cookieEnvText = header + body + '\n';
    cookieSaved = sha(fs.readFileSync(COOKIE_FILE, 'utf8'));
  } catch (e) {
    COOKIE_FILE = '';
    cookieInfo = 'פענוח נכשל: ' + e.message;
  }
}

// ----- שמירת העוגיות בחיים -----
// yt-dlp כותב חזרה לקובץ העוגיות כל עדכון שיוטיוב שולחת. שומרים את הגרסה
// המעודכנת בשלוחת העבודה בימות, ובעלייה הבאה טוענים אותה במקום הישנה שב-Render.
// אם הודבקו ב-Render עוגיות חדשות (טביעה שונה) - הן גוברות.
const sha = s => crypto.createHash('sha1').update(String(s)).digest('hex');
const COOKIE_STORE = 'kavcookies.txt';
let cookieEnvHash = '', cookieSaved = '', cookieStore = 'לא נבדק';
// העותק השמור הוא גיבוי בלבד: קודם תמיד העוגיות שב-Render, ורק אם יוטיוב
// חוסמת אותן מנסים את העותק (ראו tryWays). כך עותק פגום לא יכול להפיל את הקו.
let cookieEnvText = '', cookieAlt = null, cookieActive = 'env', altFailAt = 0;
// ימות מוחקת את התו \ מקבצי טקסט, ולכן JSON עם \n ו-\t חוזר בלי שורות ובלי
// טאבים (נמצא 10.12: העותק השמור היה פגום תמיד). שומרים את העוגיות כ-base64,
// שאין בו \, ומחזירים טקסט רק אם הוא באמת קובץ עוגיות (יש בו טאבים).
const b64 = s => Buffer.from(String(s), 'utf8').toString('base64');
const cookieText = j => {
  const t = typeof j.b === 'string' ? Buffer.from(j.b, 'base64').toString('utf8') : (typeof j.c === 'string' ? j.c : '');
  return t.includes('\t') ? t : '';
};
async function cookiesFromStore() {
  if (!COOKIE_FILE || !TOKEN) return (cookieStore = 'אין');
  try {
    const txt = await readText(WORK + '/' + COOKIE_STORE);
    if (!txt) return (cookieStore = 'אין עותק שמור עדיין');
    const j = JSON.parse(txt);
    if (j.h !== cookieEnvHash) return (cookieStore = 'העותק השמור הוא של עוגיות קודמות, לא בשימוש');
    const c = cookieText(j);
    if (!c) return (cookieStore = 'העותק השמור פגום (פורמט ישן), לא בשימוש');
    cookieAlt = c;
    return (cookieStore = 'יש עותק גיבוי מ-' + new Date(j.t * 1000).toISOString().slice(0, 16));
  } catch (e) { return (cookieStore = 'קריאת העותק נכשלה: ' + e.message); }
}
// מחליף בין העוגיות של Render לעותק השמור. מחזיר false אם אין למה להחליף.
function cookiesSwap() {
  if (!COOKIE_FILE || !cookieAlt || !cookieEnvText) return false;
  if (Date.now() - altFailAt < 30 * 60000) return false;  // שתיהן נכשלו לאחרונה
  cookieActive = cookieActive === 'env' ? 'store' : 'env';
  fs.writeFileSync(COOKIE_FILE, cookieActive === 'env' ? cookieEnvText : cookieAlt);
  log('עוגיות: עוברים ל' + (cookieActive === 'env' ? 'עוגיות של Render' : 'עותק השמור בימות'));
  return true;
}
async function cookiesPersist() {
  if (!COOKIE_FILE || !TOKEN) return;
  const c = fs.readFileSync(COOKIE_FILE, 'utf8');
  if (!/__Secure-1PSID|__Secure-3PSID|\tSID\t/.test(c)) return; // לא שומרים קובץ בלי התחברות
  const h = sha(c);
  if (h === cookieSaved) return;
  await writeText(WORK + '/' + COOKIE_STORE, JSON.stringify({ h: cookieEnvHash, b: b64(c), t: Math.floor(Date.now() / 1000) }));
  cookieSaved = h;
  log('עוגיות: עודכנו ונשמרו בימות');
}

// ----- עוגיות מהמחשב: סנכרון אוטומטי -----
// משימה מתוזמנת במחשב (kav-cookies.py --auto) מרעננת כל יום את פרופיל ה-Firefox
// של הקו ומעלה את העוגיות לקובץ הזה בשלוחת העבודה. הרענון מסובב את העוגיות
// הקודמות, ולכן עוברים לעותק החדש מיד, בלי לעלות מחדש: בבדיקה כל רבע שעה וגם
// כשיוטיוב חוסמת. העותק מהמחשב גובר על COOKIES_B64, ש-Render שומר רק כגיבוי
// לעלייה לפני שהמחשב העלה משהו.
const COOKIE_PC = 'kavcookies-pc.txt';
const hasLogin = s => /__Secure-1PSID|__Secure-3PSID|\tSID\t/.test(s);
let pcT = 0, cookiePc = 'לא נבדק', cookieN = 0;
async function cookiesFromPc() {
  if (!TOKEN) { cookiePc = 'אין YEMOT_TOKEN'; return false; }
  try {
    const txt = await readText(WORK + '/' + COOKIE_PC);
    if (!txt) { cookiePc = 'המחשב עוד לא העלה'; return false; }
    const j = JSON.parse(txt);
    const when = new Date((j.t || 0) * 1000).toISOString().slice(0, 16);
    const c = cookieText(j);
    if (!c || !hasLogin(c)) { cookiePc = 'בקובץ מ-' + when + ' אין עוגיות התחברות תקינות, לא בשימוש'; return false; }
    if (!(j.t > pcT)) return false;   // כבר בשימוש
    const body = c.replace(/\r\n?/g, '\n').trim();
    const text = (/^#\s*(Netscape\s+)?HTTP Cookie File/i.test(body) ? '' : '# Netscape HTTP Cookie File\n') + body + '\n';
    // קובץ חדש בכל החלפה: הורדה שרצה עכשיו שומרת בסיומה את העוגיות הישנות
    // לקובץ שלה, ולא דורסת את החדשות
    COOKIE_FILE = path.join(os.tmpdir(), 'yt-cookies-pc' + (++cookieN) + '.txt');
    fs.writeFileSync(COOKIE_FILE, text);
    pcT = j.t;
    cookieEnvText = text; cookieEnvHash = sha(c); cookieSaved = sha(text);
    cookieActive = 'env'; cookieAlt = null; altFailAt = 0;
    cookieStore = 'אין עדיין עותק של העוגיות האלה';
    const n = body.split('\n').filter(l => l && (!l.startsWith('#') || l.startsWith('#HttpOnly_'))).length;
    cookieInfo = n + ' עוגיות מהמחשב, כולל התחברות';
    cookiePc = 'בשימוש, הועלו ב-' + when;
    log('עוגיות: עוברים לעותק שהמחשב העלה ב-' + when);
    return true;
  } catch (e) { cookiePc = 'קריאה נכשלה: ' + e.message; return false; }
}

// ======================================================================
// ג'מיני: תמלול שם השיר
// ======================================================================
const STT_PROMPT = 'זו הקלטה טלפונית של אדם שמבקש שיר. כתוב רק את שם השיר ואת שם הזמר אם נאמר, ' +
  'בדיוק כפי שנאמרו, בלי מילים כמו "תשמיע לי" או "אני רוצה", בלי הסבר ובלי מרכאות. ' +
  'אם לא נשמע דיבור ברור, כתוב רק: ריק';

const verOf = n => { const m = String(n).match(/(\d+(?:\.\d+)?)/); return m ? parseFloat(m[1]) : 0; };
let modelsP = null;
const deadModels = new Set();   // 404 - לא קיים
const noThink = new Set();      // דוחה הגדרת thinking
function sttModels() {
  if (modelsP) return modelsP;
  modelsP = (async () => {
    const out = [...STT_PREF];
    try {
      const r = await http(GBASE.replace(/\/$/, '') + '?pageSize=300', { headers: keyHeaders(KEYS[0]) }, 12000);
      if (r.ok) {
        const j = await r.json();
        const have = new Set();
        const found = (j.models || [])
          .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
          .map(m => String(m.name || '').replace(/^models\//, ''))
          .filter(n => { have.add(n); return /flash/i.test(n) && !/(tts|image|live|embed|native|thinking|robotics|computer)/i.test(n); })
          .sort((a, b) => (/lite/.test(b) - /lite/.test(a)) || (verOf(b) - verOf(a)) || (a.length - b.length));
        // מודל מועדף שלא קיים אצל גוגל - מסירים מראש
        for (let i = out.length - 1; i >= 0; i--) if (!have.has(out[i])) out.splice(i, 1);
        for (const n of found) if (!out.includes(n)) out.push(n);
      } else {
        log('רשימת מודלים: ' + r.status + ' ' + short(await r.text(), 120));
      }
    } catch (e) { log('רשימת מודלים נכשלה:', e.message); }
    if (!out.length) out.push(...STT_PREF);
    const top = out.slice(0, 5);
    log('מודלים לתמלול:', top.join(' > '));
    return top;
  })();
  return modelsP;
}

// מפתחות: AIza... נשלח ככותרת x-goog-api-key. אם גוגל דוחה (למשל מפתח מסוג
// אחר כמו AQ...), מנסים אותו כ-Bearer. האופן שעבד נזכר לכל מפתח.
const keyMode = {};
const keyHeaders = key => (keyMode[key] === 'bearer' ? { Authorization: 'Bearer ' + key } : { 'x-goog-api-key': key });
const mask = k => '...' + String(k).slice(-4);
async function checkKeys() {
  const good = [], bad = [];
  for (const key of [...KEYS]) {
    let ok = false, why = '';
    for (const mode of ['header', 'bearer']) {
      keyMode[key] = mode;
      try {
        const r = await http(GBASE.replace(/\/$/, '') + '?pageSize=1', { headers: keyHeaders(key) }, 10000);
        if (r.ok) { ok = true; break; }
        why = r.status + ' ' + short(await r.text(), 80);
      } catch (e) { why = e.message; }
    }
    if (ok) good.push(mask(key) + (keyMode[key] === 'bearer' ? ' (Bearer)' : ''));
    else { bad.push(mask(key) + ': ' + why); delete keyMode[key]; }
  }
  // מוציאים מהסבב מפתחות פסולים, אבל לא נשארים בלי כלום
  if (good.length) for (let i = KEYS.length - 1; i >= 0; i--) if (!keyMode[KEYS[i]]) KEYS.splice(i, 1);
  return { good, bad };
}

let keyRot = 0;
async function geminiOnce(model, key, audioB64) {
  const gen = { temperature: 0, maxOutputTokens: 80 };
  if (!noThink.has(model)) gen.thinkingConfig = { thinkingBudget: 0 };
  const r = await http(GBASE + model + ':generateContent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...keyHeaders(key) },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: STT_PROMPT }, { inlineData: { mimeType: 'audio/wav', data: audioB64 } }] }],
      generationConfig: gen
    })
  }, STT_REQ_MS);
  if (!r.ok) {
    const body = short(await r.text(), 300);
    // 400 כשנשלחה הגדרת thinking: חלק מהמודלים דוחים אותה ("invalid argument"
    // בלי לפרט). מנסים שוב בלעדיה, ומאז לא שולחים אותה למודל הזה.
    if (r.status === 400 && gen.thinkingConfig && !noThink.has(model)) {
      noThink.add(model);
      return geminiOnce(model, key, audioB64);
    }
    const e = new Error(model + ' ' + r.status + ' ' + body.slice(0, 120));
    e.status = r.status;
    throw e;
  }
  const j = await r.json();
  const parts = (((j.candidates || [])[0] || {}).content || {}).parts || [];
  return parts.map(p => p.text || '').join('').trim();
}

// תמלול "מגודר": שולחים למודל הראשון, ואם הוא לא ענה תוך כמה שניות - שולחים
// במקביל גם לבא אחריו. הראשון שעונה מנצח. כך מודל עמוס לא מעכב את השיחה.
async function transcribe(buf) {
  if (!KEYS.length) throw new Error('GEMINI_API_KEYS ריק');
  const models = (await sttModels()).filter(m => !deadModels.has(m));
  const b64 = buf.toString('base64');
  const plan = [];
  for (let round = 0; round < 2; round++) for (const m of models) plan.push(m);

  return new Promise((resolve, reject) => {
    let idx = 0, pending = 0, done = false, lastErr = new Error('אין מודל זמין');
    const t0 = Date.now();
    const finish = (fn, v) => { if (!done) { done = true; clearInterval(hedge); clearTimeout(cap); fn(v); } };
    const launch = () => {
      if (done) return;
      while (idx < plan.length && deadModels.has(plan[idx])) idx++;
      if (idx >= plan.length) { if (!pending) finish(reject, lastErr); return; }
      const model = plan[idx++];
      const key = KEYS[keyRot++ % KEYS.length];
      pending++;
      geminiOnce(model, key, b64)
        .then(text => {
          log('תמלול:', model, (Date.now() - t0) + 'ms');
          finish(resolve, text);
        })
        .catch(e => {
          lastErr = e;
          if (e.status === 404) deadModels.add(model);
          log('תמלול נכשל:', e.name === 'TimeoutError' ? model + ' timeout' : e.message);
        })
        .finally(() => { pending--; if (!done) setTimeout(launch, 300); });
    };
    const hedge = setInterval(() => { if (pending < 3) launch(); }, STT_HEDGE_MS);
    const cap = setTimeout(() => finish(reject, new Error('תמלול: אזל הזמן. אחרון: ' + lastErr.message)), STT_MS);
    launch();
  });
}

function cleanSaid(t) {
  const s = String(t || '').replace(/["'`״׳«»]/g, '').replace(/\s+/g, ' ').trim();
  if (!s || /^ריק\.?$/.test(s) || s.length < 2) return '';
  return s.slice(0, 100);
}

// ======================================================================
// חיפוש ביוטיוב (InnerTube - בלי מפתח ובלי מכסה)
// ======================================================================
const YT_BASE = env.YT_BASE || 'https://www.youtube.com';
const INNERTUBE_KEY = env.INNERTUBE_KEY || 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

const runs = n => !n ? '' : n.simpleText ? n.simpleText : Array.isArray(n.runs) ? n.runs.map(r => r.text).join('') : '';
const secsOf = s => String(s || '').split(':').reduce((a, x) => a * 60 + (parseInt(x, 10) || 0), 0);
function collectVideos(node, out, seen) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const x of node) collectVideos(x, out, seen); return; }
  const v = node.videoRenderer;
  if (v && v.videoId && !seen.has(v.videoId)) {
    seen.add(v.videoId);
    out.push({ id: v.videoId, title: runs(v.title), channel: runs(v.ownerText) || runs(v.longBylineText), secs: secsOf(v.lengthText && v.lengthText.simpleText) });
  }
  for (const k in node) collectVideos(node[k], out, seen);
}
async function ytSearch(q) {
  const r = await http(YT_BASE + '/youtubei/v1/search?key=' + INNERTUBE_KEY + '&prettyPrint=false', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': UA },
    body: JSON.stringify({ context: { client: { clientName: 'WEB', clientVersion: '2.20250101.00.00', hl: 'he', gl: 'IL' } }, query: q })
  }, 15000);
  if (r.status === 418 || (r.headers.get('content-type') || '').includes('text/html')) throw new Error('יוטיוב חסום מהשרת (' + r.status + ')');
  if (!r.ok) throw new Error('חיפוש יוטיוב ' + r.status);
  const items = [];
  collectVideos(await r.json(), items, new Set());
  // בלי שידורים חיים (אין אורך), בלי קטעים קצרצרים ובלי סרטונים ארוכים מדי
  return items.filter(x => x.secs >= 20 && x.secs <= MAX_SEC).slice(0, 6);
}

// ======================================================================
// הורדה: yt-dlp -> ffmpeg -> ימות
// ======================================================================
// ----- זיכרון -----
// Render מפיל את המכולה מעל 512MB, וזה מה שהרג שיחות בעבר: ספק ה-PO Token,
// yt-dlp ו-Deno רצו יחד. לכן: נעילה אחת לכל פעולת יוטיוב, ספק ה-PO Token
// עולה רק כשצריך ונכבה כשאין שימוש, ומדידת זיכרון בלוג.
function cgroupMem() {
  for (const f of ['/sys/fs/cgroup/memory.current', '/sys/fs/cgroup/memory/memory.usage_in_bytes']) {
    try { return parseInt(fs.readFileSync(f, 'utf8'), 10); } catch (e) {}
  }
  return 0;
}
function cgroupPeak() {
  for (const f of ['/sys/fs/cgroup/memory.peak', '/sys/fs/cgroup/memory/memory.max_usage_in_bytes']) {
    try { return parseInt(fs.readFileSync(f, 'utf8'), 10); } catch (e) {}
  }
  return 0;
}
const MB = n => Math.round(n / 1048576) + 'MB';
function memWatch() {
  let peak = cgroupMem();
  const t = setInterval(() => { peak = Math.max(peak, cgroupMem()); }, 500);
  return () => { clearInterval(t); return peak; };
}

let ytChain = Promise.resolve();
function ytLock(fn) {
  const p = ytChain.then(fn, fn);
  ytChain = p.catch(() => {});
  return p;
}

// ----- ספק ה-PO Token: עולה לפי דרישה -----
const POT_SCRIPT = env.POT_SCRIPT || '/opt/bgutil/build/main.js';
const POT_IDLE_MS = int(env.POT_IDLE_MS, 240000, 30000, 3600000);
let potProc = null, potReady = null, potTimer = null;
function potStop() {
  if (potProc) { try { potProc.kill('SIGTERM'); } catch (e) {} log('PO Token: נכבה (חוסך זיכרון)'); }
  potProc = null; potReady = null;
}
async function potUp() {
  if (!POT) return false;
  clearTimeout(potTimer);
  potTimer = setTimeout(potStop, POT_IDLE_MS);
  const ping = () => http(POT + '/ping', {}, 3000).then(r => r.ok).catch(() => false);
  if (potReady) return potReady;
  potReady = (async () => {
    if (await ping()) return true;              // רץ כבר (למשל הופעל מבחוץ)
    if (!fs.existsSync(POT_SCRIPT)) { log('PO Token: אין', POT_SCRIPT); return false; }
    const port = (POT.match(/:(\d+)/) || [])[1] || '4416';
    potProc = spawn(process.execPath, ['--max-old-space-size=' + (env.POT_HEAP_MB || '128'), POT_SCRIPT, '--port', port], { stdio: 'ignore' });
    potProc.on('exit', () => { potProc = null; potReady = null; });
    const t0 = Date.now();
    while (Date.now() - t0 < 40000) {
      if (await ping()) { log('PO Token: עלה תוך', (Date.now() - t0) + 'ms'); return true; }
      if (!potProc) break;
      await sleep(700);
    }
    log('PO Token: לא עלה');
    potStop();
    return false;
  })();
  return potReady;
}

// ----- WARP של Cloudflare: כתובת יציאה אחרת ליוטיוב (15.12.2026) -----
// מ-13.12 יוטיוב מחזירה 429/403 לכל שיר אמיתי שמגיע מה-IP של Render, בכל
// לקוח, עם עוגיות ובלעדיהן (נבדק באבחון בעלייה). הפתרון: מנהרה אל WARP של
// Cloudflare בתוך השרת עצמו, שפותחת SOCKS5 מקומי. רק yt-dlp עובר דרכו (כולל
// הורדת הקובץ: הקישורים של יוטיוב קשורים ל-IP שביקש אותם). כל השאר (ימות,
// ג׳מיני, החיפוש) יוצא כרגיל. שני מנועים:
//   usque (ברירת מחדל): MASQUE על HTTP/2, כלומר TCP לפורט 443. ב-Render נמדד
//     ש-WireGuard (UDP) לא מקבל תשובה בכלל, אז זה המנוע שעובד שם.
//   wireproxy: WireGuard רגיל (UDP). WARP_ENGINE=wireproxy.
// בשניהם המנהרה היא IPv4 בלבד (נמדד 15.12 בגיטהאב): עם IPv4+IPv6 היציאה מתחלפת
// בין שתי כתובות, ויוטיוב מחזירה 403 על הקובץ או מבקשת "להתחבר".
// החשבון נשמר בשלוחת העבודה בימות, כדי לא לרשום מכשיר חדש בכל עלייה.
// YT_WARP=0 מכבה הכול.
const WARP_DIR = env.WARP_DIR || '/opt/warp';
const WARP_ENGINE = env.WARP_ENGINE || 'usque';
const WARP_PORT = String(env.WARP_PORT || '40000');
const WARP_PROXY = (env.WARP_SCHEME || 'socks5h') + '://127.0.0.1:' + WARP_PORT;
const WARP_STORE = WARP_ENGINE === 'usque' ? 'kavwarp-usque.txt' : 'kavwarp.txt';
let warpOk = false, warpProc = null, warpInfo = 'לא הופעל', warpRestarts = 0;

function runIn(cmd, args, cwd, ms) {
  return new Promise(resolve => {
    let out = '', p;
    try { p = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { return resolve({ code: -1, out: e.message }); }
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) {} }, ms);
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { out += d; });
    p.on('error', e => { out += e.message; });
    p.on('close', code => { clearTimeout(t); resolve({ code, out }); });
  });
}

async function warpTrace() {
  const r = await run('curl', ['-s', '-x', WARP_PROXY, '--max-time', '12', 'https://www.cloudflare.com/cdn-cgi/trace'], 15000);
  const get = k => ((r.out || '').match(new RegExp('^' + k + '=(.*)$', 'm')) || [])[1] || '';
  return { ok: get('warp') === 'on' || get('warp') === 'plus', ip: get('ip'), colo: get('colo') };
}

async function warpSave(file) {
  try { await writeText(WORK + '/' + WARP_STORE, fs.readFileSync(file, 'utf8')); log('WARP: נרשם חשבון חדש ונשמר בימות'); }
  catch (e) { log('WARP: נרשם, אבל השמירה בימות נכשלה:', e.message); }
}

// מכין את הפקודה שמריצה את המנהרה. fresh = לרשום חשבון חדש גם אם יש שמור.
async function warpPrepUsque(dir, saved, fresh) {
  const bin = path.join(WARP_DIR, 'usque');
  const cfg = path.join(dir, 'usque.json');
  fs.rmSync(cfg, { force: true });
  if (!fresh && saved && /private_key/.test(saved)) fs.writeFileSync(cfg, saved);
  else {
    const r = await runIn(bin, ['-c', cfg, 'register', '-a'], dir, 60000);
    if (!fs.existsSync(cfg)) { warpInfo = 'רישום נכשל: ' + short(r.out, 200); return null; }
    await warpSave(cfg);
  }
  return [bin, ['-c', cfg, 'socks', '--http2', '-b', '127.0.0.1', '-p', WARP_PORT, '-S', '--always-reconnect']];
}

async function warpPrepWireproxy(dir, saved, fresh) {
  const wgcf = path.join(WARP_DIR, 'wgcf'), wp = path.join(WARP_DIR, 'wireproxy');
  const acct = path.join(dir, 'wgcf-account.toml'), prof = path.join(dir, 'wgcf-profile.conf');
  for (const f of [acct, prof]) fs.rmSync(f, { force: true });
  if (!fresh && saved && /private_key/.test(saved)) fs.writeFileSync(acct, saved);
  else {
    const r = await runIn(wgcf, ['register', '--accept-tos'], dir, 60000);
    if (!fs.existsSync(acct)) { warpInfo = 'רישום נכשל: ' + short(r.out, 200); return null; }
    await warpSave(acct);
  }
  const g = await runIn(wgcf, ['generate'], dir, 60000);
  if (!fs.existsSync(prof)) { warpInfo = 'יצירת פרופיל נכשלה: ' + short(g.out, 200); return null; }
  let text = fs.readFileSync(prof, 'utf8');
  if (env.WARP_V6 !== '1') {
    text = text.split(/\r?\n/).map(l => {
      const m = l.match(/^\s*Address\s*=\s*(.*)$/);
      if (!m) return l;
      const v4 = m[1].split(',').map(s => s.trim()).filter(a => /^\d+\.\d+\.\d+\.\d+/.test(a));
      return v4.length ? 'Address = ' + v4.join(', ') : null;
    }).filter(l => l !== null).join('\n');
  }
  const conf = path.join(dir, 'wp.conf');
  fs.writeFileSync(conf, text + '\n[Socks5]\nBindAddress = 127.0.0.1:' + WARP_PORT + '\n');
  return [wp, ['-c', conf]];
}

// מריץ את המנהרה ומחכה שתענה (עד 40 שניות). אם נופלת אחרי שעבדה - עולה מחדש.
async function warpLaunch(cmd) {
  let tail = '', alive = true;
  const p = spawn(cmd[0], cmd[1], { stdio: ['ignore', 'pipe', 'pipe'] });
  warpProc = p;
  const keep = d => { tail = (tail + d).slice(-800); };
  p.stdout.on('data', keep); p.stderr.on('data', keep);
  p.on('error', e => { tail += ' ' + e.message; });
  p.on('exit', code => {
    alive = false;
    if (warpProc === p) warpProc = null;
    if (!warpOk || warpProc) return;           // נכשל בעלייה - warpStart מטפל בזה
    warpOk = false; warpInfo = WARP_ENGINE + ' נפל (' + code + ')';
    log('WARP: המנהרה נפלה, קוד', code, short(tail, 300));
    if (warpRestarts++ < 5) setTimeout(() => warpStart().catch(e => log('WARP:', e.message)), 20000).unref();
  });
  const t0 = Date.now();
  while (Date.now() - t0 < 40000 && alive) {
    await sleep(2000);
    const t = await warpTrace();
    if (t.ok) {
      warpOk = true;
      warpInfo = WARP_ENGINE + ' פעיל, יוצא מ-' + t.ip + ' (' + t.colo + ')';
      log('WARP:', warpInfo, '- תוך', (Date.now() - t0) + 'ms');
      return true;
    }
  }
  warpInfo = 'המנהרה לא עלתה (' + WARP_ENGINE + '): ' + short(tail, 300);
  log('WARP:', warpInfo);
  if (alive) { try { p.kill('SIGKILL'); } catch (e) {} }
  if (warpProc === p) warpProc = null;
  return false;
}

async function warpStart() {
  if (env.YT_WARP === '0') { warpInfo = 'כבוי (YT_WARP=0)'; return false; }
  const need = WARP_ENGINE === 'usque' ? ['usque'] : ['wgcf', 'wireproxy'];
  if (need.some(f => !fs.existsSync(path.join(WARP_DIR, f)))) { warpInfo = 'אין את הקבצים ב-' + WARP_DIR; log('WARP:', warpInfo); return false; }
  if (warpProc) { try { warpProc.kill('SIGKILL'); } catch (e) {} warpProc = null; }
  warpOk = false;
  const dir = path.join(os.tmpdir(), 'kavwarp');
  fs.mkdirSync(dir, { recursive: true });
  let saved = null;
  try { saved = await readText(WORK + '/' + WARP_STORE); } catch (e) { log('WARP: קריאת החשבון השמור נכשלה:', e.message); }
  const hasSaved = !!(saved && /private_key/.test(saved));
  // ניסיון ראשון עם החשבון השמור; אם המנהרה לא עולה - חשבון חדש, פעם אחת
  for (const fresh of hasSaved ? [false, true] : [true]) {
    const cmd = await (WARP_ENGINE === 'usque' ? warpPrepUsque : warpPrepWireproxy)(dir, saved, fresh);
    if (!cmd) { log('WARP:', warpInfo); return false; }
    if (await warpLaunch(cmd)) return true;
  }
  return false;
}

// ----- דרכי חילוץ, מהקלה לכבדה -----
// light: עוגיות בלי ספק PO Token (לקוח tv לא דורש אותו) - הכי חסכוני בזיכרון
// pot:   עוגיות + PO Token - הנוסחה שהוכחה בייצור
// anon:  בלי עוגיות, עם PO Token - כשהעוגיות פגו
// איכות: web_safari בלי PO Token מקבל רק את פורמט 18 (סאונד של סרטון, AAC כ-96k) - נמדד
// ב-Render 27.11. לקוחות הטלוויזיה מקבלים את השמע המלא (opus) בלי PO Token, אבל tv
// הרגיל נשבר ("The page needs to be reloaded"). ב-yt-dlp הנוכחי לקוחות ברירת המחדל
// למשתמש מחובר הם tv_samsung, web_embedded, web - ולכן:
// fast:  tv_samsung לבד - איכות מלאה ולקוח אחד (מהיר).
// auto:  ברירת המחדל של yt-dlp למשתמש מחובר.
// light: tv,web_safari - מה שעבד עד עכשיו (פורמט 18), גיבוי.
// השרת עובר לבד לדרך הבאה אם אחת נכשלת, וזוכר מה עבד. הפורמט שירד כתוב בלוג.
const WAYS = {
  fast: { cookies: true, pot: false, clients: env.YT_CLIENTS_FAST || 'tv_samsung' },
  auto: { cookies: true, pot: false, clients: '' },
  light: { cookies: true, pot: false, clients: env.YT_CLIENTS_LIGHT || 'tv,web_safari' },
  pot: { cookies: true, pot: true, clients: YT_CLIENTS },
  anon: { cookies: false, pot: true, clients: '' },
  // דרך WARP (ראו warpStart): אותן עוגיות, כתובת יציאה אחרת
  warp: { cookies: true, pot: false, clients: env.YT_CLIENTS_WARP || '', proxy: true },
  warpanon: { cookies: false, pot: false, clients: '', proxy: true }
};
const WAY_NAMES = { fast: 'עוגיות (tv_samsung)', auto: 'עוגיות (ברירת מחדל)', light: 'עוגיות (tv,web_safari)', pot: 'עוגיות+PO', anon: 'בלי עוגיות', warp: 'WARP+עוגיות', warpanon: 'WARP בלי עוגיות' };
let bestWay = env.YT_WAY || '';   // הדרך שעבדה לאחרונה - מנסים אותה ראשונה
function wayOrder() {
  const all = (COOKIE_FILE ? (env.YT_FAST === '0' ? ['light', 'pot'] : ['fast', 'auto', 'light', 'pot']) : []).concat(POT ? ['anon'] : []);
  if (!all.length) all.push('anon');
  const best = l => bestWay && l.includes(bestWay) ? [bestWay, ...l.filter(w => w !== bestWay)] : l;
  // כש-WARP פעיל הוא ראשון: מה-IP של Render שירים נחסמים (מ-13.12), וכל ניסיון
  // ישיר שנכשל עולה כ-20 שניות למתקשר. YT_WARP_FIRST=0 = WARP רק כגיבוי בסוף.
  const warp = warpOk ? (COOKIE_FILE ? ['warp', 'warpanon'] : ['warpanon']) : [];
  if (warp.length && env.YT_WARP_FIRST !== '0') return [...best(warp), ...best(all)];
  return best([...all, ...warp]);
}

// ctl = בקר ביטול של עבודה (הורדה מראש שלא נבחרה): עוצר מיד, בלי לנסות דרכים נוספות
const cancelled = () => { const e = new Error('בוטל'); e.kind = 'cancel'; return e; };
async function tryWays(label, argsFor, okFn, ctl) {
  try { return await tryWaysOnce(label, argsFor, okFn, ctl); }
  catch (e) {
    // חסימת בוט עם העוגיות הנוכחיות: קודם בודקים אם המחשב העלה עוגיות חדשות
    // (הרענון היומי שם מסובב את הקודמות), ואם לא - מנסים פעם אחת את הסט השני
    if (e.kind !== 'bot') throw e;
    if (!(await cookiesFromPc()) && !cookiesSwap()) throw e;
    try { return await tryWaysOnce(label, argsFor, okFn, ctl); }
    catch (e2) {
      // שתיהן חסומות: חוזרים לעוגיות של Render ולא מנסים שוב חצי שעה
      altFailAt = Date.now();
      if (cookieActive !== 'env') { cookieActive = 'env'; fs.writeFileSync(COOKIE_FILE, cookieEnvText); }
      throw e2;
    }
  }
}

async function tryWaysOnce(label, argsFor, okFn, ctl) {
  let last = '';
  for (const w of wayOrder()) {
    if (ctl && ctl.cancelled) throw cancelled();
    const way = WAYS[w];
    if (way.pot && !(await potUp())) { last = 'ספק PO Token לא זמין'; continue; }
    const stop = memWatch();
    const t0 = Date.now();
    const r = await argsFor(way);
    const peak = stop();
    if (ctl && ctl.cancelled) throw cancelled();
    if (okFn(r)) {
      if (bestWay !== w) log('yt-dlp: הדרך שעובדת עכשיו -', WAY_NAMES[w]);
      bestWay = w;
      if (way.cookies) cookiesPersist().catch(e => log('עוגיות: שמירה נכשלה -', e.message));
      log(label + ':', WAY_NAMES[w] + (r.how ? ' (' + r.how + ')' : ''), (Date.now() - t0) + 'ms, שיא זיכרון', MB(peak) +
        (r.how === 'חם' && r.out ? ', פורמט ' + short(r.out, 80) : ''));
      return { way: w, r };
    }
    last = short((r.err || r.out).split('\n').filter(l => /ERROR|WARNING: \[youtube\].*(PO Token|cookies)/.test(l)).join(' | ') || r.err || r.out, 500);
    log(label + ' נכשל (' + WAY_NAMES[w] + ', קוד ' + r.code + ', שיא ' + MB(peak) + '):', last);
    // מה שקדם לשגיאה (למשל למה אף לקוח לא החזיר תשובת נגן). רק ליומן - לא משנה את סיווג הכשל
    const warns = [...new Set((r.err || '').split('\n').filter(l => /^WARNING:/.test(l) && !/PO Token|cookies/.test(l)))];
    if (warns.length) log(label + ' אזהרות (' + WAY_NAMES[w] + '):', short(warns.join(' | '), 700));
    if (classify(last) === 'unavailable') break;
  }
  const e = new Error(last || 'yt-dlp נכשל');
  e.kind = classify(last);
  throw e;
}

function ytdlpArgs(url, way, outTpl) {
  return [
    '--no-playlist', '--newline', '--no-colors', '--no-mtime',
    ...(way.pot && POT ? ['--extractor-args', 'youtubepot-bgutilhttp:base_url=' + POT] : []),
    ...(way.clients ? ['--extractor-args', 'youtube:player_client=' + way.clients] : []),
    ...(way.cookies && COOKIE_FILE ? ['--cookies', COOKIE_FILE] : []),
    ...(way.proxy ? ['--proxy', WARP_PROXY] : []),
    ...(env.YT_JS_RUNTIMES ? ['--js-runtimes', env.YT_JS_RUNTIMES] : []),
    '--remote-components', env.YT_EJS || 'ejs:github',
    '--extractor-retries', '2', '--retries', '3', '--fragment-retries', '3',
    '--socket-timeout', '20', '--max-filesize', '80M',
    '-f', YT_FORMAT,
    '-o', outTpl, url
  ];
}

// סיווג שגיאה של yt-dlp להודעה שהמתקשר מבין, ולהחלטה אם לנסות דרך אחרת
function classify(err) {
  if (/not a bot|Sign in to confirm|cookies are no longer valid|LOGIN_REQUIRED/i.test(err)) return 'bot';
  if (/Video unavailable|Private video|removed|copyright|not available in your country|members-only/i.test(err)) return 'unavailable';
  if (/age|inappropriate/i.test(err)) return 'age';
  return 'other';
}

// ctl (לא חובה): בקר ביטול. ctl.kill() הורג את התהליך וכל מה שהוא הפעיל (למשל Deno)
const GROUP = process.platform !== 'win32';
function run(cmd, args, ms, onLine, ctl) {
  return new Promise(resolve => {
    let out = '', err = '', killed = false;
    if (ctl && ctl.cancelled) return resolve({ code: -9, out, err: 'בוטל' });
    let p;
    try { p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: GROUP }); }
    catch (e) { return resolve({ code: -1, out, err: e.message }); }
    const kill = () => {
      killed = true;
      try { if (GROUP) process.kill(-p.pid, 'SIGKILL'); else p.kill('SIGKILL'); }
      catch (e) { try { p.kill('SIGKILL'); } catch (e2) {} }
    };
    if (ctl) ctl.kill = kill;
    const timer = setTimeout(kill, ms);
    const feed = (d, isErr) => {
      const s = d.toString();
      if (isErr) err = (err + s).slice(-6000); else out = (out + s).slice(-6000);
      if (onLine) for (const l of s.split('\n')) if (l.trim()) onLine(l);
    };
    p.stdout.on('data', d => feed(d, false));
    p.stderr.on('data', d => feed(d, true));
    p.on('error', e => { err += ' ' + e.message; });
    p.on('close', code => {
      clearTimeout(timer);
      if (ctl && ctl.kill === kill) ctl.kill = null;
      resolve({ code: killed ? -9 : code, out, err });
    });
  });
}

// ======================================================================
// yt-dlp חם (ytworker.py): פייתון אחד שטוען את yt-dlp פעם אחת בעלייה
// ======================================================================
// הפעלה רגילה של yt-dlp טוענת ומהדרת מאות מודולים בכל הורדה. על 0.1 מעבד זה
// עשרות שניות שהמתקשר מחכה. כאן הטעינה קורית פעם אחת, וכל הורדה רצה בתהליך-בן
// שמקבל הכול מוכן. אם התהליך החם לא זמין או נופל - חוזרים לשורת הפקודה
// הרגילה, כך שהקו לעולם לא תלוי בו. YT_WORKER=0 מכבה.
const YT_PY = env.YT_PYTHON || '/opt/yt/bin/python3';
const YT_WORKER = env.YT_WORKER_SCRIPT || path.join(__dirname, 'ytworker.py');
const yw = { proc: null, ready: false, starting: null, buf: '', err: '', jobs: new Map(), seq: 0, crashes: [], stopping: false, info: 'לא הופעל' };

function ywStart() {
  if (env.YT_WORKER === '0') { yw.info = 'כבוי (YT_WORKER=0)'; return Promise.resolve(false); }
  if (yw.ready && yw.proc) return Promise.resolve(true);
  if (yw.starting) return yw.starting;
  if (!fs.existsSync(YT_PY) || !fs.existsSync(YT_WORKER)) { yw.info = 'לא מותקן (' + YT_PY + ')'; return Promise.resolve(false); }
  yw.crashes = yw.crashes.filter(t => Date.now() - t < 600000);
  if (yw.crashes.length >= 3) { yw.info = 'נפל 3 פעמים ב-10 דקות, עובדים עם שורת הפקודה'; return Promise.resolve(false); }
  const t0 = Date.now();
  let p;
  try { p = spawn(YT_PY, ['-u', YT_WORKER], { stdio: ['pipe', 'pipe', 'pipe'] }); }
  catch (e) { yw.info = 'הפעלה נכשלה: ' + e.message; return Promise.resolve(false); }
  yw.proc = p; yw.buf = ''; yw.err = ''; yw.stopping = false; yw.ready = false;
  yw.starting = new Promise(resolve => {
    const timer = setTimeout(() => {
      if (yw.proc === p && !yw.ready) { ywStop(); yw.info = 'לא עלה תוך 3 דקות'; log('yt-dlp חם:', yw.info); resolve(false); }
    }, 180000);
    yw.onReady = m => {
      clearTimeout(timer);
      yw.ready = true; yw.starting = null;
      yw.info = 'מוכן (yt-dlp ' + m.version + ', עלה תוך ' + (Date.now() - t0) + 'ms' + (m.fork ? '' : ', בלי fork') +
        ', מטמון נגן: ' + (m.player_cache || '?') + ')';
      log('yt-dlp חם:', yw.info);
      resolve(true);
    };
    yw.onDead = () => { clearTimeout(timer); resolve(false); };
  });
  p.stdout.on('data', d => {
    yw.buf += d;
    let k;
    while ((k = yw.buf.indexOf('\n')) >= 0) { const line = yw.buf.slice(0, k); yw.buf = yw.buf.slice(k + 1); ywMsg(line); }
  });
  p.stderr.on('data', d => { yw.err = (yw.err + d).slice(-3000); });
  p.stdin.on('error', () => {});
  p.on('error', e => { yw.err += ' ' + e.message; });
  p.on('close', code => {
    if (yw.proc !== p) return;
    yw.proc = null; yw.ready = false; yw.starting = null;
    for (const jb of yw.jobs.values()) jb.finish({ code: -1, out: '', err: 'yt-dlp חם נסגר: ' + short(yw.err, 300) });
    yw.jobs.clear();
    if (yw.onDead) yw.onDead();
    if (!yw.stopping) {
      yw.crashes.push(Date.now());
      yw.info = 'נסגר (קוד ' + code + '): ' + short(yw.err, 200);
      log('yt-dlp חם:', yw.info);
    }
  });
  return yw.starting;
}

function ywStop(why) {
  if (!yw.proc) return;
  yw.stopping = true;
  try { yw.proc.kill('SIGKILL'); } catch (e) {}
  yw.info = 'כובה' + (why ? ' (' + why + ')' : '');
  if (why) log('yt-dlp חם: כובה -', why);
}

function ywMsg(line) {
  let m;
  try { m = JSON.parse(line); } catch (e) { return; }
  if (m.type === 'ready') { if (yw.onReady) yw.onReady(m); return; }
  const jb = yw.jobs.get(m.id);
  if (!jb) return;
  if (m.type === 'pid') { jb.pid = m.pid; if (jb.killReq) jb.kill(); }
  else if (m.type === 'pct') { if (jb.onPct) jb.onPct(m.pct); }
  else if (m.type === 'trace') { for (const l of m.lines || []) log('[מעקב yt-dlp]', short(l, 140)); }
  else if (m.type === 'done') jb.finish({ code: m.code, out: m.out || '', err: m.err || '' });
  else if (m.type === 'exit') {
    yw.jobs.delete(m.id);
    jb.finish({ code: jb.killReq ? -9 : -1, out: '', err: 'התהליך נסגר בלי תשובה (קוד ' + m.code + ')' });
  }
}

// מריץ עבודה בתהליך החם. מחזיר null אם הוא לא מוכן (ואז משתמשים בשורת הפקודה).
function ywRun(req, ms, onPct, ctl) {
  if (!yw.ready || !yw.proc) return null;
  return new Promise(resolve => {
    const id = 'j' + (++yw.seq);
    const jb = { id, pid: 0, onPct, killReq: false, done: false };
    jb.kill = () => {
      jb.killReq = true;
      if (!jb.pid) return;   // יוּרג ברגע שמספר התהליך יגיע
      try { process.kill(-jb.pid, 'SIGKILL'); } catch (e) { try { process.kill(jb.pid, 'SIGKILL'); } catch (e2) {} }
    };
    const timer = setTimeout(() => { jb.kill(); jb.finish({ code: -9, out: '', err: 'פסק זמן' }); }, ms);
    // הרשומה נשארת עד שהתהליך-הבן באמת נגמר, כדי שאפשר יהיה להרוג אותו גם אחרי ביטול
    jb.finish = r => {
      if (jb.done) return;
      jb.done = true;
      clearTimeout(timer);
      if (ctl && ctl.kill === stopIt) ctl.kill = null;
      resolve(r);
    };
    const stopIt = () => { jb.kill(); jb.finish({ code: -9, out: '', err: 'בוטל' }); };
    if (ctl) {
      if (ctl.cancelled) return jb.finish({ code: -9, out: '', err: 'בוטל' });
      ctl.kill = stopIt;
    }
    yw.jobs.set(id, jb);
    try { yw.proc.stdin.write(JSON.stringify({ id, ...req }) + '\n'); }
    catch (e) { yw.jobs.delete(id); jb.finish({ code: -1, out: '', err: e.message }); }
  });
}

// אותן הגדרות כמו ytdlpArgs, בצורה של ה-API של yt-dlp
function ytOpts(way, outTpl) {
  const ea = {};
  if (way.pot && POT) ea['youtubepot-bgutilhttp'] = { base_url: [POT] };
  if (way.clients) ea.youtube = { player_client: way.clients.split(',') };
  const o = {
    noplaylist: true, updatetime: false, extractor_retries: 2, retries: 3, fragment_retries: 3,
    socket_timeout: 20, max_filesize: 80 * 1048576, format: YT_FORMAT,
    outtmpl: { default: outTpl }, extractor_args: ea, remote_components: [env.YT_EJS || 'ejs:github']
  };
  if (way.cookies && COOKIE_FILE) o.cookiefile = COOKIE_FILE;
  if (way.proxy) o.proxy = WARP_PROXY;
  if (env.YT_JS_RUNTIMES) {
    o.js_runtimes = {};
    for (const r of list(env.YT_JS_RUNTIMES)) { const [k, ...p] = r.split(':'); o.js_runtimes[k] = p.length ? { path: p.join(':') } : {}; }
  }
  return o;
}

// הרצת yt-dlp: בתהליך החם אם אפשר, אחרת בשורת הפקודה. מחזיר {code, out, err, how}.
async function ytExec(url, way, o) {
  if (way.pot) ywStop('מפנים זיכרון לספק ה-PO Token');   // ספק ה-PO כבד: לא שניהם יחד ב-512MB
  else {
    const p = ywRun({ url, simulate: !!o.simulate, trace: !!o.trace, opts: ytOpts(way, o.outTpl) }, o.ms, o.onPct, o.ctl);
    if (p) {
      const r = await p;
      if (r.code !== -1) return { ...r, how: 'חם' };
      log('yt-dlp חם לא הצליח, עוברים לשורת הפקודה:', short(r.err, 200));
    }
  }
  const args = (o.simulate ? ['--simulate', '--print', 'format_id'] : []).concat(ytdlpArgs(url, way, o.outTpl));
  const onLine = o.onPct ? line => {
    const m = line.match(/\[download\]\s+([\d.]+)%/);
    if (m) o.onPct(Math.min(99, Math.round(parseFloat(m[1]))));
  } : null;
  const r = await run(YTDLP, args, o.ms, onLine, o.ctl);
  return { ...r, how: 'רגיל' };
}

// פונקציות שהבדיקות המקומיות מחליפות (אין יוטיוב/ffmpeg מאחורי נטפרי)
const media = {
  download(vid, dir, onPct, ctl) {
    const url = 'https://www.youtube.com/watch?v=' + vid;
    const found = () => fs.readdirSync(dir).find(f => f.startsWith('src.') && !/\.(part|ytdl)$/.test(f));
    return ytLock(async () => {
      await tryWays('הורדה ' + vid, way => {
        for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { force: true });
        return ytExec(url, way, { outTpl: path.join(dir, 'src.%(ext)s'), ms: DL_MS, onPct, ctl });
      }, r => r.code === 0 && !!found(), ctl);
      return path.join(dir, found());
    });
  },
  // שני מעברים בלבד (קודם היו חמישה; על 0.1 מעבד כל מעבר עולה שניות):
  //   1. פענוח המקור -> מונו -> soxr ל-8kHz -> EQ, לקובץ ביניים ב-float,
  //      ובאותו מעבר מדידת השיא של כל השיר (astats על עותק).
  //   2. הגברה קבועה אחת לכל השיר + dither משולש ל-16 ביט.
  // אותם מסננים ואותו סדר כמו קודם. אין כאן שום מסנן שמשנה
  // עוצמה תוך כדי השיר (לא compressor, לא limiter, לא נרמול דינמי).
  // המיזוג למונו קורה לפני soxr (קודם אחריו) - אותה תוצאה, חצי עבודה.
  // חיתוך (תוקן 3.12.2026): מדידת השיא הייתה ב-volumedetect, שעובד רק ב-16 ביט -
  // וזה הכריח את כל השרשרת לעבוד ב-16 ביט. שיר מודרני עולה אחרי מונו+soxr+EQ
  // כ-2 עד 3dB מעל המקסימום, וכל שיא כזה נחתך שטוח בתוך ה-EQ (עיוות בקטעים
  // החזקים). בלוג זה נראה כ"שיא 0dB, הגברה -1dB" כמעט בכל שיר. עכשיו הכול
  // ב-float, astats מודד את השיא האמיתי (גם מעל 0dB), וההגברה הקבועה מורידה
  // אותו בשלמותו - בלי לחתוך כלום.
  async convert(src, out, ctl) {
    const sizeOf = f => (fs.existsSync(f) ? fs.statSync(f).size : 0);
    const raw = out.replace(/\.wav$/, '') + '.raw.wav';
    const chain = resampler => ['aformat=sample_fmts=fltp:channel_layouts=mono', resampler, AUDIO_ON ? AUDIO_EQ : ''].filter(Boolean).join(',');
    const pass1 = resampler => run(FFMPEG, ['-y', '-hide_banner', '-nostats', '-i', src, '-t', String(MAX_SEC),
      '-filter_complex', '[0:a]' + chain(resampler) + ',asplit=2[o][m];[m]astats=metadata=0,anullsink',
      '-map', '[o]', '-ar', '8000', '-c:a', 'pcm_f32le', raw], DL_MS, null, ctl);
    let soxr = true;
    let r1 = await pass1(RESAMPLE);
    if (ctl && ctl.cancelled) throw cancelled();
    if (r1.code !== 0 || sizeOf(raw) < 32000) {
      log('soxr לא זמין, ממיר רגיל:', short(r1.err, 150));
      soxr = false;
      // הממיר הרגיל בתוך השרשרת (לא רק ב--ar ביציאה), כדי שהשיא יימדד ב-8kHz
      r1 = await pass1('aresample=8000');
    }
    if (r1.code !== 0 || sizeOf(raw) < 32000) throw new Error('המרה נכשלה (קוד ' + r1.code + ') ' + short(r1.err, 300));
    // astats כותב בסוף סיכום "Overall" - לוקחים את ההופעה האחרונה של כל ערך
    const stat = name => {
      const all = r1.err.match(new RegExp(name + ':\\s*-?[\\d.]+', 'g'));
      return all ? parseFloat(all.pop().split(':')[1]) : NaN;
    };
    const mean = Math.round(stat('RMS level dB') * 10) / 10;
    const peak = Math.round(stat('Peak level dB') * 100) / 100;
    let how = 'בלי עיבוד', af = DITHER;
    if (AUDIO_ON && !isNaN(peak)) {
      const gain = Math.round(Math.min(30, Math.max(-12, AUDIO_PEAK - peak)) * 100) / 100;
      af = 'volume=' + gain + 'dB:precision=double,' + DITHER;
      how = 'ממוצע ' + mean + 'dB, שיא ' + peak + 'dB, הגברה קבועה ' + (gain >= 0 ? '+' : '') + gain + 'dB';
    } else if (AUDIO_ON) how = 'מדידת שיא נכשלה, נשמר בלי הגברה';
    const r2 = await run(FFMPEG, ['-y', '-v', 'error', '-i', raw, '-af', af, '-c:a', 'pcm_s16le', out], DL_MS, null, ctl);
    try { fs.unlinkSync(raw); } catch (e) {}
    if (ctl && ctl.cancelled) throw cancelled();
    if (r2.code !== 0 || sizeOf(out) < 16000) throw new Error('המרה סופית נכשלה ' + short(r2.err, 200));
    return { size: sizeOf(out), how, soxr };
  }
};

// שקטים של רבע שנייה ומעלה באמצע השיר (לא בהתחלה ולא בסוף), כ"שנייה:אורך".
// אם יש קטיעות בקובץ עצמו - הן יופיעו כאן; אם אין - הבעיה בקו ולא בקובץ.
async function gapsOf(file) {
  const r = await run(FFMPEG, ['-hide_banner', '-i', file, '-af', 'silencedetect=noise=-45dB:d=0.25', '-f', 'null', '-'], 60000);
  const ends = [...r.err.matchAll(/silence_end:\s*([\d.]+)\s*\|\s*silence_duration:\s*([\d.]+)/g)]
    .map(x => ({ end: parseFloat(x[1]), d: parseFloat(x[2]) }));
  const dm = r.err.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
  const total = dm ? (+dm[1]) * 3600 + (+dm[2]) * 60 + parseFloat(dm[3]) : Infinity;
  return ends.filter(g => g.end - g.d > 2 && g.end < total - 3).map(g => Math.round(g.end - g.d) + 's:' + g.d.toFixed(2));
}

// ----- אימות: מה ימות שמרה בפועל -----
// מורידים את השיר בחזרה מימות ובודקים פורמט, אורך ושקטים. כך יודעים בוודאות
// אם קטיעה שנשמעת בטלפון נמצאת בקובץ שימות מנגנת, או שהיא בקו עצמו.
function wavInfo(buf) {
  let off = 12, fmt = null, data = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4), size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') fmt = { codec: buf.readUInt16LE(off + 8), ch: buf.readUInt16LE(off + 10), rate: buf.readUInt32LE(off + 12), bits: buf.readUInt16LE(off + 22) };
    if (id === 'data') { data = Math.min(size, buf.length - off - 8); break; }
    off += 8 + size + (size & 1);
  }
  if (!fmt) return null;
  const codec = { 1: 'PCM', 3: 'float', 6: 'a-law', 7: 'u-law' }[fmt.codec] || ('codec ' + fmt.codec);
  const bps = fmt.rate * fmt.ch * Math.max(1, fmt.bits / 8);
  return { ...fmt, codec, secs: Math.round(data / bps * 10) / 10 };
}
async function verifyStored(n, ourSecs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kavver-'));
  try {
    const r = await http(YM + 'DownloadFile?token=' + enc(TOKEN) + '&path=' + enc(ivr(LIB + '/' + n + '.wav')), {}, 90000);
    const buf = Buffer.from(await r.arrayBuffer());
    const info = buf.subarray(0, 4).toString() === 'RIFF' ? wavInfo(buf) : null;
    if (!info) return log('[אימות] ' + n + ': ימות החזירה משהו שאינו WAV (' + r.status + ', ' + buf.length + ' בתים)');
    const f = path.join(dir, 'y.wav');
    fs.writeFileSync(f, buf);
    const gaps = await gapsOf(f).catch(() => null);
    const same = Math.abs(info.secs - ourSecs) < 1;
    log('[אימות] ' + n + ' כפי שנשמר בימות: ' + info.codec + ' ' + info.rate + 'Hz ' + info.bits + 'bit ' + info.ch + 'ch, ' +
      info.secs + 's (' + (same ? 'אורך תקין' : 'אורך שונה! שלנו ' + ourSecs + 's') + '), שקטים באמצע: ' +
      (gaps == null ? '?' : gaps.length + (gaps.length ? ' [' + gaps.slice(0, 6).join(', ') + ']' : '')));
  } catch (e) { log('[אימות] ' + n + ' נכשל:', e.message); }
  finally { fs.rm(dir, { recursive: true, force: true }, () => {}); }
}

// בדיקת העיבוד בלי יוטיוב: מוזיקה מסונתזת (טון עם עוצמה משתנה), דרך אותו
// מסלול בדיוק כמו שיר אמיתי. מראה בלוג שהעיבוד תקין, בכמה הוא מגביר,
// ושלא נוצרים בו שקטים.
async function audioSelfTest() {
  if (!AUDIO_ON) return 'עיבוד שמע כבוי';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kavaud-'));
  try {
    const src = path.join(dir, 'src.wav');
    await run(FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i',
      'sine=frequency=440:duration=8,volume=\'0.05+0.04*sin(2*PI*t*2)\':eval=frame', src], 30000);
    const t0 = Date.now();
    const c = await media.convert(src, path.join(dir, 'song.wav'));
    const ms = Date.now() - t0;
    const gaps = await gapsOf(path.join(dir, 'song.wav'));
    if (gaps.length) throw new Error('העיבוד יצר שקטים ' + gaps.join(', ') + ': ' + c.how);
    return 'תקין: ' + c.how + ', בלי שקטים, ממיר ' + (c.soxr ? 'soxr' : 'רגיל (soxr חסר!)') + ', ' + ms + 'ms';
  } finally { fs.rm(dir, { recursive: true, force: true }, () => {}); }
}

// ======================================================================
// תור הורדות: אחת בכל פעם (המעבד של Render חלש), בלי כפילויות
// ======================================================================
// שני סוגי עבודות:
//   want - מישהו ביקש את השיר (1 = להשמיע, 2 = לשמור, /add, זריעה, שדרוג שמע).
//          השיר נכנס לספרייה.
//   spec - הורדה מראש: החיפוש מצא שיר והמתקשר עוד שומע את התפריט. מורידים,
//          ממירים ומעלים לקובץ זמני בשלוחת העבודה, כך שאם יקיש 1 השיר יתחיל
//          מיד. אם לא יבחר בו - ההורדה מבוטלת, והשיר לא נכנס לספרייה.
// מצבים: queued -> run (yt-dlp) -> convert -> upload -> ready (קובץ זמני, מוכן
// להשמעה) / done (בספרייה). או fail / cancel.
// בכל מקרה השיר הוא קובץ שלם אחד: אין פיצול לחלקים ואין שום תפר באמצע.
const jobs = new Map();   // videoId -> job
const queue = [];
let busy = false;
let running = null;       // העבודה שרצה עכשיו
let lastBot = 0;          // מתי יוטיוב חסם אותנו לאחרונה

const secs = ms => (Math.round((ms || 0) / 100) / 10) + 's';
const timings = j => 'הורדה ' + secs(j.tm.dl) + ', המרה ' + secs(j.tm.conv) + ', העלאה ' + secs(j.tm.up) +
  ', סה״כ ' + secs(Date.now() - j.t0);

function newJob(track, redo, want) {
  const j = {
    vid: track.id, title: track.title, state: 'queued', pct: 0, err: '', kind: '', n: '', redo: redo || '',
    want: !!(want || redo), bump: false, owners: new Set(), play: '', tmp: '', local: '', dir: '', size: 0,
    t0: Date.now(), endAt: 0, tm: {}, ctl: { cancelled: false, kill: null }, expire: null, libP: null
  };
  j.ready = new Promise(res => { j.resolveReady = res; });   // אפשר להשמיע (או שנכשל)
  j.promise = new Promise(res => { j.resolve = res; });       // הסתיים לגמרי: בספרייה, נכשל או בוטל
  return j;
}

// מתקשר שמחכה > הורדה מראש > שדרוג שמע ברקע
const prio = j => (j.redo && !j.bump ? 2 : j.want ? 0 : 1);
function enqueue(j) {
  const k = queue.findIndex(x => prio(x) > prio(j));
  if (k < 0) queue.push(j); else queue.splice(k, 0, j);
  pump();
}

// כשל "קשה" מהדקות האחרונות (חסימה / סרטון לא זמין): לא מנסים שוב מיד
const hardFail = j => j.state === 'fail' && ['bot', 'unavailable', 'age'].includes(j.kind) && Date.now() - j.endAt < 120000;

// o.spec = הורדה מראש; o.redo = מספר קיים בספרייה לעיבוד מחדש (שדרוג שמע)
function getJob(track, o) {
  o = o || {};
  let j = jobs.get(track.id);
  const usable = j && !j.ctl.cancelled && j.state !== 'cancel' && (j.state !== 'fail' || hardFail(j)) &&
    !(o.redo && (j.state === 'done' || j.state === 'ready'));
  if (usable) {
    if (!o.spec) claim(j);
    return j;
  }
  j = newJob(track, o.redo, !o.spec);
  jobs.set(track.id, j);
  enqueue(j);
  return j;
}

// מישהו בחר בשיר: מעכשיו הוא נכנס לספרייה ולא יבוטל
function claim(j) {
  if (j.state === 'fail' || j.state === 'cancel' || j.ctl.cancelled) return;
  const was = j.want;
  j.want = true;
  j.bump = true;
  if (j.state === 'queued') { const k = queue.indexOf(j); if (k >= 0) { queue.splice(k, 1); enqueue(j); } }
  if (!was && j.state === 'ready') toLibrary(j);   // כבר מוכן כקובץ זמני: מעתיקים לספרייה ברקע
}

// ביטול הורדה מראש שאף אחד לא בחר
function cancelJob(j, why) {
  if (j.want || ['done', 'fail', 'cancel'].includes(j.state) || j.ctl.cancelled) return;
  j.ctl.cancelled = true;
  clearTimeout(j.expire);
  const k = queue.indexOf(j);
  if (k >= 0) queue.splice(k, 1);
  log('הורדה מראש בוטלה (' + why + '):', j.title);
  if (running === j) { if (j.ctl.kill) j.ctl.kill(); }   // רץ: עוצרים את yt-dlp / ffmpeg, ו-pump יסגור
  else if (j.state === 'queued' || j.state === 'ready') {
    // לא רץ עכשיו - סוגרים מיד
    if (j.tmp) del(j.tmp + '.wav');
    j.state = 'cancel';
    jobEnd(j);
  }
}

function jobEnd(j) {
  if (!j.endAt) j.endAt = Date.now();
  j.resolveReady(j);
  if (j.state === 'ready') return;          // מחכה שיבחרו בו (או שיפוג)
  j.resolve(j);
  if (j.dir) { fs.rm(j.dir, { recursive: true, force: true }, () => {}); j.dir = ''; j.local = ''; }
  if (j.state === 'cancel' && jobs.get(j.vid) === j) jobs.delete(j.vid);
}

async function pump() {
  if (busy) return;
  const j = queue.shift();
  if (!j) { idleTick(); return; }
  busy = true;
  running = j;
  try { await doJob(j); }
  catch (e) {
    if (j.ctl.cancelled || e.kind === 'cancel') j.state = 'cancel';
    else {
      j.state = 'fail';
      j.err = e.message;
      j.kind = e.kind || 'other';
      if (j.kind === 'bot') lastBot = Date.now();
      log('הורדה נכשלה:', j.vid, j.err.slice(0, 300));
    }
  } finally {
    // בוטל בדיוק כשסיים להעלות את הקובץ הזמני
    if (j.ctl.cancelled && j.state === 'ready') { if (j.tmp) del(j.tmp + '.wav'); clearTimeout(j.expire); j.state = 'cancel'; }
    j.endAt = Date.now();
    jobEnd(j);
    busy = false;
    running = null;
    // מנקים עבודות ישנות מהזיכרון
    for (const [k, v] of jobs) if (['done', 'fail'].includes(v.state) && Date.now() - v.endAt > 3600000) jobs.delete(k);
    setImmediate(pump);
  }
}

async function doJob(j) {
  if (j.ctl.cancelled) throw cancelled();
  if (!j.redo) {
    const have = await libHas(j.vid);
    if (have) { j.state = 'done'; j.n = have.n; j.play = LIB + '/' + have.n; return; }
  }
  if (j.ctl.cancelled) throw cancelled();
  j.state = 'run';
  j.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kav-'));
  const src = await media.download(j.vid, j.dir, p => { j.pct = p; }, j.ctl);
  j.tm.dl = Date.now() - j.t0;
  j.pct = 100;
  j.state = 'convert';
  const out = path.join(j.dir, 'song.wav');
  const c = await media.convert(src, out, j.ctl);
  try { fs.unlinkSync(src); } catch (e) {}
  j.tm.conv = Date.now() - j.t0 - j.tm.dl;
  j.local = out;
  j.size = c.size;
  log('שמע:', c.how);
  j.state = 'upload';
  if (j.want) return toLibraryNow(j);   // מישהו כבר ביקש: ישר לספרייה, העלאה אחת
  // הורדה מראש: קובץ זמני בשלוחת העבודה, כדי שאם יבחרו בו - יתחיל מיד
  const t = Date.now();
  const tmp = WORK + '/' + PRE + sha(j.vid).slice(0, 12);
  await uploadAudio(tmp + '.wav', fs.readFileSync(out), 240000);
  j.tm.up = Date.now() - t;
  if (j.ctl.cancelled) { del(tmp + '.wav'); throw cancelled(); }
  j.tmp = tmp;
  j.play = tmp;
  j.state = 'ready';
  log('מוכן מראש להשמעה:', j.title, '|', timings(j));
  if (j.want) toLibrary(j);   // בחרו בו בזמן ההעלאה
  else { j.expire = setTimeout(() => cancelJob(j, 'לא נבחר'), SPEC_TTL); j.expire.unref(); }
}

// העלאה לספרייה מהקובץ המקומי. מעדכן את j.play לספרייה.
async function toLibraryNow(j) {
  let n = '';
  try {
    n = j.redo || await libReserve();
    const t = Date.now();
    await uploadAudio(LIB + '/' + n + '.wav', fs.readFileSync(j.local), 240000);
    await libAdd(j.vid, n, j.title);
    j.tm.up = (j.tm.up || 0) + (Date.now() - t);
    j.n = n;
    j.play = LIB + '/' + n;
    j.state = 'done';
    log(j.redo ? 'עובד מחדש בספרייה:' : 'נשמר בספרייה:', n, '|', j.title, '|', Math.round(j.size / 1024) + 'KB |', timings(j));
    // מה ימות שמרה בפועל - רק כשהשרת פנוי, כדי לא לגזול מעבד ממתקשר שמחכה
    if (env.VERIFY_UPLOADS !== '0') { const size = j.size; whenIdle(() => verifyStored(n, Math.round((size - 44) / 1600) / 10)); }
  } finally {
    if (n && !j.redo && j.state !== 'done') lib.reserved.delete(n);
  }
}

// שיר שהורד מראש ונבחר אחרי שכבר היה מוכן: המתקשר כבר שומע אותו מהקובץ
// הזמני, ובינתיים (רשת בלבד, בלי מעבד) מעתיקים אותו לספרייה.
function toLibrary(j) {
  if (j.libP) return j.libP;
  clearTimeout(j.expire);
  j.libP = toLibraryNow(j)
    .catch(e => {
      log('העתקה לספרייה נכשלה:', j.title, e.message);
      j.state = 'fail'; j.kind = 'other'; j.err = 'העתקה לספרייה נכשלה: ' + e.message;
    })
    .then(() => {
      // מי שמאזין עכשיו לקובץ הזמני ימשיך עד הסוף; מוחקים אותו אחר כך
      const tmp = j.tmp;
      if (tmp) setTimeout(() => del(tmp + '.wav'), SPEC_TTL).unref();
      j.endAt = Date.now();
      jobEnd(j);
    });
  return j.libP;
}

// ----- הורדה מראש לכל שיחה -----
// track = השיר שהחיפוש מצא. מבטל את ההורדה המוקדמת הקודמת של אותה שיחה
// (אם אף אחד לא בחר בה).
function specFor(s, track) {
  const t = track || (s.items && s.items[s.i]);
  if (!t || s.gone || !PREFETCH) return;
  if (s.spec && s.spec.vid === t.id) return;
  specDrop(s);
  const j = getJob(t, { spec: true });
  if (j.want || j.state === 'done' || j.state === 'fail') return;   // אין מה "להחזיק"
  j.owners.add(s);
  s.spec = j;
}
function specDrop(s) {
  const j = s.spec;
  s.spec = null;
  if (!j) return;
  j.owners.delete(s);
  if (!j.want && !j.owners.size) cancelJob(j, 'לא נבחר');
}

// עבודות רקע שאינן דחופות (אימות מה שימות שמרה) - רק כשאין הורדה ואין תור
const idleQ = [];
let idleBusy = false;
function whenIdle(fn) { idleQ.push(fn); setTimeout(idleTick, 3000).unref(); }
async function idleTick() {
  // התהליך החם כובה (בשביל ספק ה-PO Token) או נפל: מעלים אותו שוב כשהשרת פנוי
  if (!busy && !queue.length && !yw.proc && !yw.starting && env.YT_WORKER !== '0') ywStart();
  if (idleBusy || busy || queue.length || !idleQ.length) return;
  idleBusy = true;
  const fn = idleQ.shift();
  try { await fn(); } catch (e) {}
  idleBusy = false;
  setTimeout(idleTick, 1000).unref();
}

// ======================================================================
// השיחה
// ======================================================================
const calls = {};
const idOf = q => String(q.ApiCallId || 'x').replace(/[^a-zA-Z0-9]/g, '').slice(-24) || 'x';
setInterval(() => {
  const now = Date.now();
  for (const id of Object.keys(calls)) if (now - calls[id].t > 3 * 3600000) { cleanupCall(calls[id]); delete calls[id]; }
}, 600000).unref();

function cleanupCall(s) {
  if (!s) return;
  s.gone = true;
  if (s.rec) { del(WORK + '/' + s.rec + '.wav'); s.rec = null; }
  specDrop(s);   // הורדה מראש של שיר שלא נבחר - מבוטלת
}

// כל סבב מקבל שם פרמטר חדש - ימות צוברת פרמטרים לאורך השיחה
const nextP = (s, pre) => { s.n++; s.p = pre + s.e + s.n; return s.p; };
// כל משפט הופך להודעת הקראה נפרדת, כך שיש הפסקה טבעית בין המשפטים
const T = s => String(s || '').split(/\.\s*/).map(say).filter(Boolean).map(x => 't-' + x).join('.') || 't-' + say(s);
const SILF = () => 'f-/' + WORK + '/' + SIL;

const M = {
  greet: env.GREETING || 'ברוכים הבאים לקו השירים. אמרו את שם השיר ושם הזמר, ובסיום הקישו סולמית',
  ask: 'אמרו את שם השיר ובסיום הקישו סולמית',
  again: 'לא שמעתי. אמרו שוב את שם השיר ובסיום הקישו סולמית',
  search: 'מחפש',
  notFound: 'לא מצאתי שיר מתאים. אמרו שם אחר ובסיום הקישו סולמית',
  err: 'הייתה תקלה. אמרו שוב את שם השיר ובסיום הקישו סולמית',
  voice: 'אמרו שוב את שם השיר',
  menu: 'להשמעה עכשיו הקישו 1. לשמירה בספרייה הקישו 2. לתוצאה הבאה הקישו 3. לחיפוש אחר הקישו 4. לתפריט הראשי הקישו 0',
  dl: 'מכין את השיר, עוד רגע. כדי לא לחכות הקישו 9, והשיר יישמר בספרייה',
  after: 'לשמיעה חוזרת הקישו 1. לשיר אחר הקישו 2. לספריית השירים הקישו 6. לתפריט הראשי הקישו 0'
};

function askRec(s, msg) {
  s.stage = 'rec';
  nextP(s, 'R');
  s.rec = 'r' + s.e + s.n;
  return 'read=' + T(msg) + '=' + s.p + ',no,record,/' + WORK + ',' + s.rec + ',no,,,1,' + REC_MAX;
}
// הקשה של ספרה אחת. Ok,None = מותר גם בלי הקשה, וימות חוזרת אלינו בכל מקרה
function askKey(s, stage, msgs, wait) {
  s.stage = stage;
  nextP(s, 'K');
  return 'read=' + msgs.join('.') + '=' + s.p + ',no,1,1,' + (wait || 7) + ',No,no,no,,,,Ok,None';
}
// סבב המתנה: הודעה (אם יש) ושנייה של שקט, ואז חוזרים לשרת
async function hold(s, stage, msg) {
  const parts = [];
  if (msg) parts.push(T(msg));
  parts.push((await ensureSilence()) ? SILF() : T('רגע'));
  return askKey(s, stage, parts, 1);
}
function askVoice(s) {
  s.stage = 'voice';
  nextP(s, 'V');
  return 'read=' + T(M.voice) + '=' + s.p + ',no,voice,he-IL';
}
const keyOf = v => { const x = String(v == null ? '' : v).trim(); return x === 'None' ? '' : x; };

// תמלול (אם צריך) + חיפוש, ברקע
async function findSong(s, text) {
  let said = text;
  if (!said) {
    const buf = await downloadAudio(WORK + '/' + s.rec + '.wav');
    del(WORK + '/' + s.rec + '.wav');
    s.rec = null;
    try { said = cleanSaid(await transcribe(buf)); }
    catch (e) { log('תמלול נכשל סופית:', e.message); return { sttFail: true }; }
  }
  said = cleanSaid(said);
  if (!said) return { empty: true };
  log('בקשה:', said);
  const items = await ytSearch(said);
  if (!items.length) return { none: true, said };
  // מתחילים להוריד את התוצאה הראשונה כבר עכשיו, עוד לפני שהתפריט מוקרא
  specFor(s, items[0]);
  return { items, said };
}

async function menuFor(s) {
  const t = s.items[s.i];
  let inLib = null;
  try { inLib = await libHas(t.id); } catch (e) { log('בדיקת ספרייה:', e.message); }
  s.miss = s.miss || 0;
  const intro = (s.i === 0 ? 'מצאתי ' : 'תוצאה ' + (s.i + 1) + ' ') + t.title + (inLib ? '. השיר כבר בספרייה' : '');
  return askKey(s, 'menu', [T(intro), T(M.menu)], 7);
}

// השיר כולו כקובץ אחד: מהספרייה, או מהקובץ הזמני של ההורדה מראש
function playNow(s, j) {
  s.playing = j;
  if (s.askedAt) {
    log('המתנה למתקשר:', secs(Date.now() - s.askedAt), '|', j.title, '| מ' + (j.play.startsWith(LIB + '/') ? 'הספרייה' : 'ההורדה מראש'));
    s.askedAt = 0;
  }
  return askKey(s, 'play', [T('מנגן ' + j.title), 'f-/' + j.play], 1);
}
const playable = j => !!j.play && (j.state === 'ready' || j.state === 'done' || (j.state === 'fail' && !!j.tmp));

function failMsg(j) {
  if (j.kind === 'bot') return 'יוטיוב חסם את ההורדה. צריך לחדש את החיבור ליוטיוב בשרת';
  if (j.kind === 'unavailable') return 'הסרטון הזה לא זמין להורדה';
  if (j.kind === 'age') return 'הסרטון מוגבל לגיל ולא ניתן להוריד אותו';
  return 'ההורדה נכשלה';
}

async function step(s, q) {
  const raw = q[s.p];
  const key = keyOf(raw);

  switch (s.stage) {
    case 'rec': {
      if (raw === undefined) return askRec(s, M.again);
      specDrop(s);
      s.job = findSong(s, '').catch(e => { log('חיפוש נכשל:', e.message); return { error: true }; });
      s.t0 = Date.now();
      return hold(s, 'find', M.search);
    }
    case 'voice': {
      const text = String(raw == null ? '' : raw).trim();
      if (!text || text === 'None') return askRec(s, M.again);
      s.voiced = true;
      specDrop(s);
      s.job = findSong(s, text).catch(e => { log('חיפוש נכשל:', e.message); return { error: true }; });
      s.t0 = Date.now();
      return hold(s, 'find', M.search);
    }
    case 'find': {
      const r = await Promise.race([s.job, sleep(6000).then(() => null)]);
      if (!r) {
        if (Date.now() - s.t0 > 60000) { s.job = null; return askRec(s, M.err); }
        return hold(s, 'find');
      }
      s.job = null;
      if (r.sttFail) {
        if (YEMOT_STT && !s.voiced) return askVoice(s);
        return askRec(s, M.err);
      }
      s.voiced = false;
      if (r.error) return askRec(s, M.err);
      if (r.empty) return askRec(s, M.again);
      if (r.none) return askRec(s, 'לא מצאתי את ' + r.said + '. אמרו שם אחר ובסיום הקישו סולמית');
      s.items = r.items;
      s.i = 0;
      s.miss = 0;
      specFor(s);   // (כבר התחיל בחיפוש; כאן רק ליתר ביטחון)
      return menuFor(s);
    }
    case 'menu': {
      const t = s.items[s.i];
      if (!key) {
        s.miss++;
        if (s.miss < 2) return menuFor(s);
      }
      if (key === '3') { s.i = (s.i + 1) % s.items.length; s.miss = 0; specFor(s); return menuFor(s); }
      if (key === '4') { specDrop(s); return askRec(s, M.ask); }
      if (key === '0') { specDrop(s); return 'go_to_folder=/'; }
      if (key === '2') {
        const j = getJob(t);   // בוחר בשיר: נכנס לספרייה
        specDrop(s);
        const msg = j.state === 'done' ? 'השיר כבר נמצא בספרייה'
          : j.state === 'ready' ? 'השיר נשמר בספרייה בשלוחה ' + LIB
          : 'השיר יורד ויישמר בספרייה בשלוחה ' + LIB;
        return askRec(s, msg + '. לשיר נוסף אמרו את שמו ובסיום הקישו סולמית');
      }
      if (key === '1' || !key) {
        const j = getJob(t);   // בוחר בשיר. אם ההורדה מראש כבר גמרה - מתחיל מיד
        specDrop(s);
        s.askedAt = Date.now();
        if (playable(j)) return playNow(s, j);
        if (hardFail(j)) { s.askedAt = 0; return askRec(s, failMsg(j) + '. אמרו שם של שיר אחר ובסיום הקישו סולמית'); }
        s.wait = j;
        s.t0 = Date.now();
        s.holds = 0;
        // אולי זה עניין של שניות: מחכים קצת בשקט לפני שמקריאים הודעת המתנה
        await Promise.race([j.ready, sleep(4000)]);
        if (playable(j)) { s.wait = null; return playNow(s, j); }
        return hold(s, 'dl', queue.includes(j) && busy && running !== j ? 'יש שיר אחר בהורדה. השיר שלך בתור' : M.dl);
      }
      return menuFor(s);
    }
    case 'dl': {
      const j = s.wait;
      if (key === '9') { s.wait = null; s.askedAt = 0; return askRec(s, 'השיר ימשיך לרדת ויישמר בספרייה. ' + M.ask); }
      await Promise.race([j.ready, sleep(6000)]);
      if (playable(j)) { s.wait = null; return playNow(s, j); }
      const r = ['fail', 'cancel'].includes(j.state) ? j : null;
      if (!r) {
        if (Date.now() - s.t0 > WAIT_MS) {
          s.wait = null;
          s.askedAt = 0;
          return askRec(s, 'ההורדה לוקחת יותר מדי זמן. השיר יישמר בספרייה כשיסתיים. ' + M.ask);
        }
        s.holds++;
        // מדי פעם עדכון קצר, כדי שהמתקשר יידע שהקו חי
        if (s.holds % 4 === 0) {
          const msg = j.state === 'run' && j.pct > 0 ? 'הורדו ' + j.pct + ' אחוז'
            : j.state === 'convert' || j.state === 'upload' ? 'כמעט מוכן'
            : j.state === 'queued' ? 'ממתין בתור' : 'עוד רגע';
          return hold(s, 'dl', msg);
        }
        return hold(s, 'dl');
      }
      // נדיר: ההורדה מראש בוטלה בדיוק כשהמתקשר בחר בה - מתחילים אותה מחדש
      if (r.state === 'cancel') { s.wait = getJob({ id: r.vid, title: r.title }); return hold(s, 'dl'); }
      s.wait = null;
      s.askedAt = 0;
      return askRec(s, failMsg(r) + '. אמרו שם של שיר אחר ובסיום הקישו סולמית');
    }
    case 'play':
      return askKey(s, 'after', [T(M.after)], 6);
    case 'after': {
      if (key === '1' && s.playing) return playNow(s, s.playing);
      if (key === '6') return 'go_to_folder=/' + LIB;
      if (key === '0') return 'go_to_folder=/';
      return askRec(s, M.ask);
    }
    default:
      return askRec(s, M.greet);
  }
}

// ======================================================================
// שלוחת הספרייה (/library): שיר חדש, או דפדוף בשירים הקודמים עם שמותיהם
// ======================================================================
const LM = {
  menu: 'לבקשת שיר חדש הקישו 1. לשירים הקודמים הקישו 2. לתפריט הראשי הקישו 0',
  keys: 'בזמן השיר. לשיר הבא הקישו 3. לשיר הקודם 1. לשמיעה חוזרת 2. לשיר חדש 4. לתפריט הספרייה 0'
};

async function libMenu(s, pre) {
  let count = 0;
  try { count = (await libSongs()).length; } catch (e) { log('ספרייה:', e.message); }
  s.count = count;
  const head = pre || ('ספריית השירים. ' + (count ? 'יש בה ' + count + ' שירים' : 'היא עדיין ריקה'));
  return askKey(s, 'lmenu', [T(head), T(LM.menu)], 7);
}

function libPlay(s, intro) {
  const L = s.list;
  s.i = ((s.i % L.length) + L.length) % L.length;
  const it = L[s.i];
  const msgs = [];
  if (intro) msgs.push(T(intro));
  msgs.push(T('שיר ' + (s.i + 1) + ' מתוך ' + L.length + (it.t ? '. ' + it.t : '')));
  msgs.push('f-/' + LIB + '/' + it.n);
  // 3 שניות להקשה אחרי השיר; בלי הקשה ממשיכים לבא בתור, כמו רשימת השמעה
  return askKey(s, 'lplay', msgs, 3);
}

async function libStep(s, q) {
  const key = keyOf(q[s.p]);
  if (s.stage === 'lmenu') {
    if (key === '1') return 'go_to_folder=/' + API_EXT;
    if (key === '0') return 'go_to_folder=/';
    if (key === '2') {
      s.list = await libSongs();
      if (!s.list.length) return libMenu(s, 'אין עדיין שירים בספרייה');
      s.i = 0;
      return libPlay(s, LM.keys);
    }
    s.miss = (s.miss || 0) + 1;
    if (s.miss >= 3) return 'go_to_folder=/';
    return libMenu(s);
  }
  if (s.stage === 'lplay') {
    if (key === '0') { s.miss = 0; return libMenu(s); }
    if (key === '4') return 'go_to_folder=/' + API_EXT;
    if (key === '2') return libPlay(s);
    if (key === '1') { s.i--; return libPlay(s); }
    s.i++;                                           // 3 או סיום השיר
    if (s.i >= s.list.length) { s.i = 0; return libPlay(s, 'חזרה לשיר הראשון'); }
    return libPlay(s);
  }
  return libMenu(s);
}

const lcalls = {};
setInterval(() => {
  const now = Date.now();
  for (const id of Object.keys(lcalls)) if (now - lcalls[id].t > 3 * 3600000) delete lcalls[id];
  for (const id of Object.keys(gates)) if (now - gates[id].t > 3 * 3600000) delete gates[id];
}, 600000).unref();

// ======================================================================
// מי רשאי להתקשר. נשלט מהגדרות Render, בלי לגעת בקוד:
//   ALLOWED_PHONES = מספרים שנכנסים ישר, מופרדים בפסיק (050-1234567, +972..., הכול עובד)
//   ACCESS_PIN     = קוד כניסה למי שלא ברשימה (או לכולם, אם אין רשימה)
// שניהם ריקים = הקו פתוח לכולם. רשימה בלי קוד = מי שלא ברשימה לא נכנס.
// ההגדרות נקראות בכל שיחה, אז שינוי ב-Render תופס מיד אחרי העלייה מחדש.
// ההרשאה נשמרת לכל השיחה, כך שמי שהקיש קוד בשלוחה 7 לא יתבקש שוב בספרייה.
// ======================================================================
const normPhone = p => { let d = String(p || '').replace(/\D/g, ''); if (d.startsWith('972')) d = '0' + d.slice(3); return d; };
function accessCfg() {
  const list = String(env.ALLOWED_PHONES || '').split(/[\s,;]+/).map(normPhone).filter(x => x.length >= 7);
  const pin = String(env.ACCESS_PIN || '').replace(/\D/g, '');
  return { list, pin, on: list.length > 0 || !!pin };
}
const gates = {};
const PRIVATE = () => 'id_list_message=' + T('זה קו פרטי. להתראות') + '&go_to_folder=hangup';
function askPin(g, c, msg) {
  g.n++;
  g.p = 'A' + g.e + g.n;
  // אורך הקלט = אורך הקוד, כך שאין צורך בסולמית. כוכבית חסומה.
  return 'read=' + T(msg) + '=' + g.p + ',no,' + c.pin.length + ',' + c.pin.length + ',10,No,yes,no';
}
// מחזיר null אם המתקשר רשאי להמשיך, אחרת את התשובה לימות
function gate(q, id) {
  const c = accessCfg();
  if (!c.on) return null;
  let g = gates[id];
  if (g && g.ok) return null;
  const phone = normPhone(q.ApiPhone);
  const tail = phone ? '...' + phone.slice(-4) : 'חסוי';
  if (!g) {
    if (phone && c.list.includes(phone)) { gates[id] = { ok: true, t: Date.now() }; return null; }
    if (!c.pin) { log('גישה: נחסם מתקשר שלא ברשימה', tail); gates[id] = { ok: false, t: Date.now(), closed: true }; return PRIVATE(); }
    g = gates[id] = { ok: false, tries: 0, e: crypto.randomBytes(3).toString('hex'), n: 0, t: Date.now() };
    return askPin(g, c, 'זה קו פרטי. הקישו את קוד הכניסה');
  }
  if (g.closed) return PRIVATE();
  const v = String(q[g.p] == null ? '' : q[g.p]).replace(/\D/g, '');
  if (v && v === c.pin) { g.ok = true; log('גישה: קוד נכון', tail); return null; }
  g.tries++;
  if (g.tries >= 3) { g.closed = true; log('גישה: 3 קודים שגויים', tail); return PRIVATE(); }
  return askPin(g, c, 'הקוד שגוי. נסו שוב');
}

// ======================================================================
// כתובות
// ======================================================================
const app = express();
app.use(express.urlencoded({ extended: true }));

app.get(['/', '/ping'], (q, r) => r.type('text/plain').send('ok'));

app.all('/yemot', async (req, res) => {
  const q = { ...req.query, ...req.body };
  const id = idOf(q);
  res.type('text/plain');
  const t0 = Date.now();
  let out = '';
  try {
    if (q.hangup === 'yes') {
      if (calls[id]) { cleanupCall(calls[id]); delete calls[id]; }
      out = 'noop=bye';
    } else if ((out = gate(q, id))) {
      // לא רשאי (עדיין): בקשת קוד או "קו פרטי"
    } else {
      let s = calls[id];
      if (!s) {
        s = calls[id] = { e: crypto.randomBytes(3).toString('hex'), n: 0, t: Date.now(), stage: '' };
        ensureSilence();
        log('שיחה חדשה', id.slice(-8), q.ApiPhone ? 'מ-' + String(q.ApiPhone).slice(-4) : '');
        out = askRec(s, M.greet);
      } else {
        s.t = Date.now();
        out = await step(s, q);
      }
    }
  } catch (e) {
    log('שגיאה בשיחה', id.slice(-8), e && e.stack ? e.stack.split('\n').slice(0, 2).join(' ') : e);
    out = 'id_list_message=' + T('הייתה תקלה בקו. נסו שוב');
  }
  if (env.LOG_IVR === '1') log('ימות', id.slice(-6), (Date.now() - t0) + 'ms', short(out, 160));
  res.send(out);
});

app.all('/library', async (req, res) => {
  const q = { ...req.query, ...req.body };
  const id = idOf(q);
  res.type('text/plain');
  let out = '';
  try {
    if (q.hangup === 'yes') { delete lcalls[id]; out = 'noop=bye'; }
    else if ((out = gate(q, id))) { /* לא רשאי (עדיין) */ }
    else if (!lcalls[id]) {
      const s = lcalls[id] = { e: crypto.randomBytes(3).toString('hex'), n: 0, t: Date.now(), stage: '' };
      out = await libMenu(s);
    } else {
      lcalls[id].t = Date.now();
      out = await libStep(lcalls[id], q);
    }
  } catch (e) {
    log('שגיאה בספרייה', id.slice(-8), e && e.message);
    out = 'id_list_message=' + T('הייתה תקלה בספרייה. נסו שוב');
  }
  if (env.LOG_IVR === '1') log('ספרייה', id.slice(-6), short(out, 160));
  res.send(out);
});

// ----- בדיקות -----
const status = { at: null, checks: {} };
async function check(name, fn) {
  const t0 = Date.now();
  try { const info = await fn(); status.checks[name] = { ok: true, ms: Date.now() - t0, info }; }
  catch (e) { status.checks[name] = { ok: false, ms: Date.now() - t0, error: short(e.message, 300) }; }
  const c = status.checks[name];
  log('[בדיקה] ' + name + ': ' + (c.ok ? 'תקין - ' + c.info : 'נכשל - ' + c.error));
}

// בדיקת יוטיוב אמיתית: מחלץ סרטון קצר וידוע בלי להוריד אותו
async function probeYoutube() {
  const vid = env.PROBE_VIDEO || 'jNQXAC9IVRw';
  return ytLock(async () => {
    const t0 = Date.now();
    const { way, r } = await tryWays('בדיקת יוטיוב', w => ytExec('https://www.youtube.com/watch?v=' + vid, w,
      { simulate: true, outTpl: path.join(os.tmpdir(), 'probe.%(ext)s'), ms: 150000 }),
    x => x.code === 0 && /\S/.test(x.out)).catch(e => { throw new Error((e.kind === 'bot' ? 'חסימת בוט - ' : '') + e.message); });
    return 'עובד בדרך "' + WAY_NAMES[way] + '" (' + (Date.now() - t0) + 'ms, yt-dlp ' + (r.how || '') + ')';
  });
}

// בעלייה בלבד: הורדה והמרה אמיתיות של סרטון הבדיקה הקצר (בלי להעלות לימות).
// מוכיח שכל המסלול עובד עם העוגיות, מראה בלוג כמה זמן כל שלב לוקח על המעבד
// של Render, ומחמם את המטמון של yt-dlp כך שהמתקשר הראשון לא משלם עליו.
async function probeDownload() {
  const vid = env.PROBE_VIDEO || 'jNQXAC9IVRw';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kavprobe-'));
  try {
    const t0 = Date.now();
    // בדרך שעבדה בבדיקה הקודמת, עם מעקב זמנים מפורט לכל שלב של yt-dlp (נכתב ללוג)
    const way = WAYS[bestWay] || WAYS.light;
    const r = await ytLock(() => ytExec('https://www.youtube.com/watch?v=' + vid, way,
      { outTpl: path.join(dir, 'src.%(ext)s'), ms: DL_MS, trace: env.YT_TRACE !== '0' }));
    const f = fs.readdirSync(dir).find(x => x.startsWith('src.') && !/\.(part|ytdl)$/.test(x));
    if (r.code !== 0 || !f) { const e = new Error(short(r.err, 300) || 'yt-dlp נכשל'); e.kind = classify(r.err || ''); throw e; }
    const src = path.join(dir, f);
    const t1 = Date.now();
    const c = await media.convert(src, path.join(dir, 'p.wav'));
    return 'הורדה ' + secs(t1 - t0) + ', המרה ' + secs(Date.now() - t1) + ' (סרטון של 19 שניות). ' + c.how;
  } catch (e) {
    throw new Error((e.kind === 'bot' ? 'חסימת בוט - ' : '') + e.message);
  } finally { fs.rm(dir, { recursive: true, force: true }, () => {}); }
}

// אבחון חד-פעמי בעלייה (15.12.2026): מאז 13.12 יוטיוב מחזירה 429/403 לכל שיר
// אמיתי מה-IP של Render, בזמן שסרטון הבדיקה (שאינו שיר) עדיין עובר. כאן בודקים
// על שיר אמיתי איזה לקוח של יוטיוב עוד עובר, עם העוגיות ובלעדיהן (רק חילוץ, בלי
// הורדה), ונכתבים ללוג בשורות [אבחון]. 15.12 עם WARP: default עם עוגיות = 251 תקין.
// כבוי כברירת מחדל (עולה כ-2 דקות מעבד בכל עלייה). YT_DIAG=1 מדליק.
async function diagClients() {
  if (env.YT_DIAG !== '1') return;
  const vid = env.YT_DIAG_VIDEO || '2epkZXzWpGU';
  const url = 'https://www.youtube.com/watch?v=' + vid;
  // 15.12 נמדד: כל 15 הבדיקות הישירות (בלי WARP) נכשלו ב-429/403. עכשיו בודקים את WARP.
  const tests = (env.YT_DIAG_TESTS || 'warp:default,warp:tv_simply,warp:web_embedded,warp:mweb,warpanon:default,default').split(',');
  log('[אבחון] מתחיל: ' + tests.length + ' בדיקות על ' + vid + ' | WARP: ' + warpInfo);
  for (const t of tests) {
    if (busy || queue.length || Object.keys(calls).length) { log('[אבחון] נעצר - יש שיחה'); return; }
    const mode = (t.match(/^(anon|warp|warpanon):/) || [])[1] || '';
    const anon = mode === 'anon' || mode === 'warpanon';
    const viaWarp = mode === 'warp' || mode === 'warpanon';
    if (viaWarp && !warpOk) { log('[אבחון] ' + t + ': דילוג - WARP לא פעיל'); continue; }
    const [client, skip] = t.replace(/^[a-z]+:/, '').split('/');
    const ea = 'youtube:player_client=' + client + (skip ? ';player_skip=webpage' : '');
    const args = ['--simulate', '--print', 'format_id', '--no-playlist', '--no-colors',
      ...(viaWarp ? ['--proxy', WARP_PROXY] : []),
      ...(!anon && COOKIE_FILE ? ['--cookies', COOKIE_FILE] : []),
      '--extractor-args', ea, '--remote-components', env.YT_EJS || 'ejs:github',
      '--socket-timeout', '20', '-f', 'bestaudio[format_id!*=drc]/bestaudio/18/best', url];
    const t0 = Date.now();
    const r = await ytLock(() => run(YTDLP, args, 120000));
    const fmt = (r.out || '').trim().split('\n').pop();
    const why = (r.err || '').match(/HTTP Error \d+[^)]*|Sign in to confirm[^.]*|Requested format is not available|Failed to extract any player response|page needs to be reloaded|LOGIN_REQUIRED|Video unavailable|not available[^.]*|bot/g) || [];
    log('[אבחון] ' + (viaWarp ? 'WARP ' : '') + (anon ? 'בלי עוגיות ' : 'עוגיות ') + client + (skip ? ' בלי דף' : '') + ': ' +
      (r.code === 0 && fmt ? 'תקין - פורמט ' + fmt : 'נכשל - ' + ([...new Set(why)].join(' | ') || short(r.err, 160))) +
      ' (' + Math.round((Date.now() - t0) / 1000) + 's)');
  }
  log('[אבחון] הסתיים');
}

async function runChecks(full, boot) {
  status.at = new Date().toISOString();
  await check('ימות', async () => {
    if (!TOKEN) throw new Error('YEMOT_TOKEN ריק');
    await listDir(WORK);
    return 'מחובר, שלוחת עבודה /' + WORK;
  });
  await check('ספרייה', async () => {
    if (!TOKEN) throw new Error('YEMOT_TOKEN ריק');
    if (LIB === WORK) throw new Error('LIB_PATH חייבת להיות שונה מ-EXT_PATH');
    const setup = await libSetupExt();
    await libLoad();
    const files = await libFiles(true);
    const known = new Set(Object.values(lib.items).map(it => it.n));
    const extra = [...files].filter(f => !known.has(f));
    return 'שלוחה /' + LIB + ', ' + files.size + ' קבצים, ' + Object.keys(lib.items).length + ' באינדקס' +
      (extra.length ? ' (קבצים נוספים: ' + extra.slice(0, 12).join(', ') + ')' : '') + '. ' + setup;
  });
  await check('ג׳מיני', async () => {
    if (!KEYS.length) throw new Error('GEMINI_API_KEYS ריק');
    const { good, bad } = await checkKeys();
    if (!good.length) throw new Error('אף מפתח לא עובד: ' + bad.join(' | '));
    const m = await sttModels();
    return good.length + ' מפתחות עובדים (' + good.join(', ') + ')' +
      (bad.length ? '. פסולים והוצאו: ' + bad.join(' | ') : '') + '. מודלים: ' + m.join(', ');
  });
  await check('WARP', async () => {
    if (!warpOk) throw new Error(warpInfo);
    const t = await warpTrace();
    if (!t.ok) throw new Error('המנהרה לא עונה');
    return 'פעיל, יוצא מ-' + t.ip + ' (' + t.colo + ')';
  });
  await check('חיפוש יוטיוב', async () => {
    const r = await ytSearch('אדון עולם');
    if (!r.length) throw new Error('אין תוצאות');
    return r.length + ' תוצאות, הראשונה: ' + r[0].title;
  });
  await check('עוגיות', async () => {
    if (!COOKIE_FILE) throw new Error(cookieInfo + '. מהמחשב: ' + cookiePc);
    return cookieInfo + '. מהמחשב: ' + cookiePc + '. עותק בימות: ' + cookieStore;
  });
  await check('עיבוד שמע', audioSelfTest);
  await check('גישה', async () => {
    const c = accessCfg();
    if (!c.on) return 'פתוח לכולם (ALLOWED_PHONES ו-ACCESS_PIN ריקים)';
    return (c.list.length ? c.list.length + ' מספרים מורשים' : 'אין רשימה') + ', ' +
      (c.pin ? 'קוד כניסה של ' + c.pin.length + ' ספרות' : 'בלי קוד - מי שלא ברשימה נחסם');
  });
  await check('yt-dlp חם', async () => {
    if (env.YT_WORKER === '0') return 'כבוי (YT_WORKER=0), עובדים עם שורת הפקודה';
    const ok = await ywStart();
    if (!ok) throw new Error(yw.info + ' - ההורדות עובדות בשורת הפקודה (איטי יותר)');
    return yw.info + '. הורדה מראש: ' + (PREFETCH ? 'פעילה' : 'כבויה');
  });
  await check('PO Token', async () => {
    if (!POT) return 'כבוי';
    if (!fs.existsSync(POT_SCRIPT)) throw new Error('לא מותקן: ' + POT_SCRIPT);
    return 'מותקן, עולה לפי דרישה';
  });
  if (full) await check('הורדה מיוטיוב', probeYoutube);
  if (boot && status.checks['הורדה מיוטיוב'] && status.checks['הורדה מיוטיוב'].ok) await check('הורדה והמרה אמיתית', probeDownload);
  status.checks['משאבים'] = { ok: true, info: 'מכולה ' + MB(cgroupMem()) + ' (שיא ' + MB(cgroupPeak()) + ') מתוך 512MB, השרת ' + MB(process.memoryUsage().rss) };
  log('[בדיקה] משאבים:', status.checks['משאבים'].info);
  status.ok = Object.values(status.checks).every(c => c.ok);
  log('[בדיקה] סיכום:', status.ok ? 'הכול תקין' : 'יש תקלות');
}

app.get(['/status', '/selftest'], async (req, res) => {
  if (req.query.run === '1' || !status.at) await runChecks(req.query.full === '1');
  res.json({
    ...status,
    jobs: [...jobs.values()].map(j => ({ vid: j.vid, title: j.title, state: j.state, want: j.want, pct: j.pct, n: j.n, play: j.play || undefined, tm: j.tm, err: j.err ? j.err.slice(0, 200) : undefined })),
    ytdlp: yw.info,
    queue: queue.length,
    calls: Object.keys(calls).length,
    lastBot: lastBot ? new Date(lastBot).toISOString() : null
  });
});

// הורדת שיר לספרייה בלי שיחה: /add?q=שם השיר
app.get('/add', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.status(400).json({ error: 'חסר ?q=' });
  try {
    const items = await ytSearch(q);
    if (!items.length) return res.json({ found: 0 });
    const j = getJob(items[0]);
    if (req.query.wait === '1') await j.promise;
    res.json({ title: items[0].title, vid: j.vid, state: j.state, n: j.n, err: j.err || undefined });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// שירים שמורדים לספרייה בעלייה אם הם עוד לא שם (SEED_SONGS, מופרדים בפסיק).
// משמש גם כבדיקה אמיתית של כל המסלול - הורדה, המרה והעלאה - בלי שיחה.
async function seed() {
  for (const q of list(env.SEED_SONGS)) {
    try {
      const items = await ytSearch(q);
      if (!items.length) { log('[זריעה]', q, '- לא נמצא'); continue; }
      const j = getJob(items[0]);
      await j.promise;
      log('[זריעה]', q, '->', j.state === 'done' ? 'בספרייה כ-' + j.n : 'נכשל: ' + j.err.slice(0, 200));
    } catch (e) { log('[זריעה]', q, 'נכשל:', e.message); }
  }
}

// שירים שעובדו בגרסת שמע ישנה (חלשה יותר) - מורדים ומעובדים מחדש ברקע,
// באותו מספר בספרייה. בקשות של מתקשרים תמיד קודמות להם בתור.
async function upgradeAudio() {
  if (env.AUDIO_UPGRADE === '0' || !AUDIO_FILTER) return;
  await libLoad();
  const old = Object.entries(lib.items).filter(([, it]) => (it.a || 1) < AUDIO_VER);
  if (!old.length) return;
  log('[שדרוג שמע]', old.length, 'שירים יעובדו מחדש ברקע');
  for (const [vid, it] of old) getJob({ id: vid, title: it.t }, { redo: it.n });
}

// קבצים זמניים של הורדה מראש שנשארו מעלייה קודמת (השרת נפל / עלה מחדש)
async function cleanTemp() {
  if (!TOKEN) return;
  try {
    const d = await listDir(WORK);
    const names = Object.values(d).filter(Array.isArray).flat()
      .map(f => String((f && (f.name || f.fileName)) || f || '')).filter(n => n.startsWith(PRE));
    for (const n of names) del(WORK + '/' + n);
    if (names.length) log('נוקו', names.length, 'קבצים זמניים מעלייה קודמת');
  } catch (e) { log('ניקוי קבצים זמניים:', e.message); }
}

// ======================================================================
// הפעלה
// ======================================================================
function start() {
  setupCookies();
  app.listen(PORT, () => {
    log('קו שירים מאזין על פורט ' + PORT + ' | עבודה /' + WORK + ' | ספרייה /' + LIB);
    log('עוגיות:', cookieInfo, '| PO Token:', POT || 'כבוי');
    ensureSilence();
    ywStart();   // yt-dlp חם: נטען עכשיו, כדי שיהיה מוכן לשיחה הראשונה
    cleanTemp();
    // בדיקה מלאה בעלייה (מופיעה בלוג של Render), ובדיקת יוטיוב כל 6 שעות
    // קודם העוגיות מהמחשב (אם יש), ורק אחריהן העותק השמור - שתלוי בהן
    setTimeout(() => cookiesFromPc()
      .then(() => log('עוגיות (מהמחשב):', cookiePc))
      .then(cookiesFromStore)
      .then(m => log('עוגיות (עותק בימות):', m))
      .then(() => warpStart().catch(e => { warpInfo = 'שגיאה: ' + e.message; log('WARP:', warpInfo); }))
      .then(() => runChecks(true, true)).then(diagClients).then(seed).then(upgradeAudio)
      .catch(e => log('בדיקות:', e.message)), 15000);
    setInterval(() => runChecks(true).catch(() => {}), 6 * 3600000).unref();
    // עוגיות חדשות מהמחשב (הסנכרון היומי): בדיקה כל רבע שעה
    setInterval(() => cookiesFromPc().catch(() => {}), 15 * 60000).unref();
    // חימום שעתי כשהקו פנוי: אם יוטיוב החליפה את הנגן שלה, הניתוח האיטי שלו
    // (פעם אחת לכל נגן) קורה עכשיו ברקע, ולא בזמן שמתקשר מחכה לשיר
    setInterval(() => {
      if (busy || queue.length || Object.keys(calls).length || env.YT_WARMUP === '0') return;
      probeYoutube().catch(e => log('חימום yt-dlp נכשל:', e.message));
    }, 60 * 60000).unref();
    // שמירה על השירות ער: Render מרדים אחרי 15 דקות בלי בקשות מבחוץ.
    // פנייה לכתובת הציבורית של עצמנו עוברת דרך Render ונחשבת תנועה נכנסת.
    const self = env.RENDER_EXTERNAL_URL || env.SELF_URL;
    if (self && env.KEEPALIVE !== '0') {
      setInterval(() => { http(self.replace(/\/$/, '') + '/ping', {}, 20000).catch(() => {}); }, 9 * 60000).unref();
      log('שמירה על ערוּת: כל 9 דקות אל', self);
    }
  });
}

if (require.main === module) start();
module.exports = { app, media, lib, jobs, queue, yw, ywStart, ywStop, ytExec, getJob, cancelJob, setupCookies, cookiesFromPc, runChecks, start };
