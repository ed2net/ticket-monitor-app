/* Ticket Monitor mobile (PWA) — the same Supabase database as the desktop program Ticket Monitor 10.x.
   No libraries: REST + auth over fetch, live updates and "who is online" over one WebSocket (Phoenix protocol). */
'use strict';
const APP_VERSION = 'mobile 1.76';
const CFG = window.TM_CONFIG || {};
const TOPIC = 'realtime:ticketmonitor';

// ───────────── schema (same order and names as the desktop program) ─────────────
const F = [['fdt', "מס' טיקט FDT"], ['entry_date', 'תאריך כניסה'], ['sent_by', 'נשלח ע"י'], ['sent_group', 'נשלח בקבוצה'],
  ['city', 'עיר'], ['site', 'מתחם'], ['street', 'רחוב'], ['house', 'בית'], ['entrance', 'כניסה'], ['cabinet', 'ארונית'],
  ['work_type', 'סוג העבודה'], ['contractor', 'קבלן מבצע'], ['escalation_date', 'תאריך הקפצה'], ['fault', 'זיהוי תקלה'], ['bezeq_order', "מס' הזמנה בזק"],   // 1.59 / 11.28 (SQL 27)
  ['close_type', 'סוג סגירת התקלה'], ['status', 'סטטוס'], ['infrastructure', 'קוד תקלה'], ['inspector', 'מפקח'], ['close_date', 'תאריך סגירה'],
  ['solution', 'פתרון'], ['notes', 'הערות']];
const COLS = F.map(x => x[0]);
// 1.52 / 11.19 (SQL 24): the place of the cause of the fault — kept with the ticket, not one of the 21 fields
const EXTRA = ['fault_place', 'fault_geo', 'remind_at', 'remind_text', 'remind_by', 'remind_before', 'close_check'];   // 1.66: + close_check (SQL 30)      // + 1.54 / 11.21 (SQL 25): a reminder
const DB_COLS = COLS.concat(EXTRA);
const LABEL = Object.fromEntries(F);
const DATE_COLS = new Set(['entry_date', 'escalation_date', 'close_date', 'remind_at']);
const DATE_ONLY = new Set(['escalation_date']);      // date without time
const MULTI = new Set(['solution', 'notes']);
// 1.8: the column that was 'תשתית' (database column infrastructure, always empty) is now 'קוד תקלה', filled from זיהוי תקלה
const WORK_UNITS = 'לפי יח׳ עבודה';    // was 'יחידות עבודה'
const CODE_OPTIONS = ['HP 30', 'HP 31', 'HP 32', 'HP 33', WORK_UNITS];
// 1.36 / 10.58: these lists and rules are edited by the admin (רשימות / ⚙ «קודי תקלה» on the computer), in lookups.
// The values below are only the defaults while a list has no rows (11_more_lists.sql not run).
const LIST_DEFAULTS = {code: CODE_OPTIONS, fiber_reason: ['קרע סיב', 'נזק בארונית', 'נשלף מארונית'],
  fiber_cable: ['F12', 'F36', 'F72', 'F144', 'F288'], fiber_route: ['עילי', 'תת"ק'], fiber_fix: ['החלפה', 'משיכה']};
const RULE_DEFAULTS = {fault_code: [['HP 30', 'עוצמות אור בארון'], ['HP 31', 'הרחבת ארון ראשי'], ['HP 32', 'הנגשה'], ['HP 33', 'Optical issue'], ['HP 33', 'ONTs LOS']],
  fault_cable: [['Optical issue', ''], ['ONTs LOS', '']],
  cable_code: [['HP 33', 'F12'], [WORK_UNITS, 'F36'], [WORK_UNITS, 'F72'], [WORK_UNITS, 'F144'], [WORK_UNITS, 'F288']]};
const lookupKey = (a, b) => { const sa = +a.sort || 0, sb = +b.sort || 0;      // manual order (▲▼) first, then A–Z
  return (sa > 0 ? 0 : 1) - (sb > 0 ? 0 : 1) || sa - sb || String(a.value).localeCompare(String(b.value), 'he'); };
const cfgRows = kind => (S.lookups || []).filter(l => l.kind === kind && l.value);
function cfgList(kind) {
  const rows = cfgRows(kind);
  if (!rows.length) return [...(LIST_DEFAULTS[kind] || [])];
  return [...new Set(rows.filter(l => l.active !== false).sort(lookupKey).map(l => l.value))];
}
function cfgRules(kind) {
  const rows = cfgRows(kind);
  return rows.length ? rows.filter(l => l.active !== false).map(l => [l.value, l.parent || '']) : RULE_DEFAULTS[kind];
}
const fkey = f => String(f || '').replace(/_/g, ' ').toLowerCase().split(/\s+/).filter(Boolean).join(' ');
const faultCodes = f => { const k = fkey(f); if (!k) return []; const r = cfgRules('fault_code').find(([c, ff]) => c && fkey(ff) === k); return r ? [r[0]] : []; };
const faultByCable = f => { const k = fkey(f); return !!k && cfgRules('fault_cable').some(([ff]) => fkey(ff) === k); };
const cableCode = c => { const k = String(c || '').trim().toUpperCase(); const r = cfgRules('cable_code').find(([v, cc]) => v && String(cc).trim().toUpperCase() === k); return r ? r[0] : ''; };
function fiberCode(fault, solution) {   // the קרע סיב cable decides the code, for the faults where «הכבל קובע»
  return faultByCable(fault) ? cableCode((fiberParse(solution) || {}).cable) : '';
}
const LOOKUP = {sent_by: 'sender', sent_group: 'channel', city: 'city', site: 'site', work_type: 'work_type',
  contractor: 'contractor', fault: 'fault', close_type: 'close_type', status: 'status', inspector: 'inspector'};
const NEW_COLS = new Set(['inspector', 'fault_place', 'fault_geo', 'remind_at', 'remind_text', 'remind_by', 'remind_before', 'bezeq_order', 'close_check']);      // added later (SQL 06 / 24): the app still works without them
const MISSING = new Set();
const META = ['id', 'version', 'created_at', 'created_by', 'updated_at', 'updated_by'];
const sel = () => META.concat(DB_COLS.filter(c => !MISSING.has(c))).join(',');
const DONE_WORDS = ['finish', 'סגור', 'נסגר', 'בוצע', 'done', 'closed'];

// ───────────── helpers ─────────────
const pad = n => String(n).padStart(2, '0');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const norm = v => v == null ? '' : String(v).replace(/\r\n?/g, '\n').trim();
const normCity = v => norm(v).replace(/_/g, ' ').replace(/\s+/g, ' ');
const same = (a, b) => norm(a) === norm(b);
function fmtDate(d) {
  const s = `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
  return (d.getHours() || d.getMinutes()) ? `${s} ${pad(d.getHours())}:${pad(d.getMinutes())}` : s;
}
function serverDateText(v) {          // database timestamp (Israel local time, no zone)
  if (!v) return '';
  const m = String(v).match(/^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)/);
  return m ? fmtDate(new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5])) : String(v);
}
function parseDate(t) {
  t = norm(t);
  if (!t) return null;
  let m = t.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})(?:\s+(\d{1,2}):(\d{2}))?$/);
  if (m) {
    const d = new Date(+m[3], m[2] - 1, +m[1], +(m[4] || 0), +(m[5] || 0));
    return (d.getDate() === +m[1] && d.getMonth() === m[2] - 1 && +(m[4] || 0) < 24) ? d : null;
  }
  m = t.match(/^(\d{4})-(\d\d)-(\d\d)(?:[ T](\d\d):(\d\d))?/);
  return m ? new Date(+m[1], m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)) : null;
}
const toIso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:00`;
function parseTs(v) {                 // server time with zone -> Date (Safari needs exactly 3 fraction digits)
  if (!v) return null;
  let s = String(v).trim().replace(' ', 'T').replace(/\.(\d+)/, (_, d) => '.' + (d + '000').slice(0, 3));
  if (/[+-]\d\d$/.test(s)) s += ':00';
  if (!/[zZ]|[+-]\d\d:\d\d$/.test(s)) s += 'Z';
  const d = new Date(s);
  return isNaN(d) ? null : d;
}
const localTime = v => { const d = parseTs(v); return d ? `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}` : ''; };
const nowText = () => { const d = new Date(); return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };

function dbToRec(row) {
  const r = {};
  for (const c of DB_COLS) r[c] = DATE_COLS.has(c) ? serverDateText(row[c]) : norm(row[c]);
  r.city = normCity(r.city);
  r.id = +row.id; r._v = +(row.version || 1); r._ua = row.updated_at || ''; r._ub = row.updated_by || '';
  r._s = COLS.map(c => r[c]).join(' ').toLowerCase();
  return r;
}
function recToDb(vals, cols) {
  const o = {};
  for (const c of cols) {
    const v = norm(vals[c]);
    if (DATE_COLS.has(c)) { const d = parseDate(v); o[c] = d ? toIso(d) : null; }
    else o[c] = c === 'city' ? normCity(v) : v;
  }
  return o;
}
// ───────────── 1.52 / 11.19: places — the cabinet (for everybody, by מתחם + ארונית) and the place of the fault ─────────────
const NUM = '(-?\\d{1,3}\\.\\d+)';
const GEO_RX = [new RegExp('!3d' + NUM + '!4d' + NUM), new RegExp('@' + NUM + ',\\s*' + NUM),
  new RegExp('[?&;](?:q|query|ll|sll|daddr|destination|center|saddr|cbll|to)=(?:loc:|ll\\.)?\\s*' + NUM + '\\s*(?:,|%2C)\\s*\\+?' + NUM, 'i'),
  new RegExp('\\bll\\.' + NUM + '(?:,|%2C)' + NUM, 'i'), new RegExp('\\bgeo:' + NUM + ',' + NUM),
  new RegExp('^\\s*\\(?' + NUM + '\\s*[,; ]\\s*' + NUM + '\\)?\\s*$'),
  /(?<![\d.])(-?\d{1,2}\.\d{4,})\s*,\s*(-?\d{1,3}\.\d{4,})(?![\d.])/];
const GH = '0123456789bcdefghjkmnpqrstuvwxyz';
function geohash(h) {                     // Waze share links waze.com/ul/h<geohash>
  const lat = [-90, 90], lng = [-180, 180]; let even = true;
  for (const ch of h.toLowerCase()) { const cd = GH.indexOf(ch); if (cd < 0) return null;
    for (const m of [16, 8, 4, 2, 1]) { const r = even ? lng : lat, mid = (r[0] + r[1]) / 2; if (cd & m) r[0] = mid; else r[1] = mid; even = !even; } }
  return [(lat[0] + lat[1]) / 2, (lng[0] + lng[1]) / 2];
}
const geoOk = (a, b) => a >= -90 && a <= 90 && b >= -180 && b <= 180 && !(a === 0 && b === 0);
const r6 = x => Math.round(x * 1e6) / 1e6;
function parseGeo(text) {                 // [lat, lng] from a link (WhatsApp / Google Maps / Waze) or coordinates; null
  let t = String(text || '').trim(); try { t = decodeURIComponent(t); } catch {}
  if (!t) return null;
  const w = t.match(/waze\.com\/ul\/h([0-9b-hjkmnp-z]{5,12})/i);
  if (w) { const p = geohash(w[1]); if (p && geoOk(...p)) return [r6(p[0]), r6(p[1])]; }
  for (const rx of GEO_RX) { const m = t.match(rx); if (m) { const a = +m[1], b = +m[2]; if (geoOk(a, b)) return [r6(a), r6(b)]; } }
  return null;
}
const isShortLink = t => /^https?:\/\//i.test(String(t || '').trim()) && /(maps\.app\.goo\.gl|goo\.gl|g\.co\/)/i.test(t) && !parseGeo(t);
const geoText = p => p ? `${p[0].toFixed(6)},${p[1].toFixed(6)}` : '';
const wazeLL = p => `https://waze.com/ul?ll=${p[0].toFixed(6)},${p[1].toFixed(6)}&navigate=yes`;
const gmapsLL = p => `https://www.google.com/maps/search/?api=1&query=${p[0].toFixed(6)},${p[1].toFixed(6)}`;
const cabKey = (site, cab) => { const n = v => String(v || '').replace(/\s+/g, '').toLowerCase(); return n(cab) ? `${n(site)}|${n(cab)}` : ''; };
// 1.14: status groups and filter buttons — same colours as the computer (10.20)
// 1.60 / 11.29: no «הכל» / «בהמתנה» / «באיחור» / «אחר»; + «סגורים היום»; a second tap on the lit button = all
const CHIPS = [['finish', 'FINISH'], ['work', 'בעבודה'], ['cont', 'המשך טיפול'], ['today', 'נפתחו היום'], ['closed', 'סגורים היום']];   // 1.34: «באיחור» · 1.49: «אחר» = no / non-standard status
function savedChip() { try { const c = localStorage.getItem('tm_chip'); return CHIPS.some(x => x[0] === c) ? c : 'all'; } catch { return 'all'; } }
function stClass(r) {
  const s = (r.status || '').toLowerCase();
  if (DONE_WORDS.some(w => s.includes(w))) return 'finish';
  if (s.includes('המשך')) return 'cont';
  if (s.includes('המתנה') || s.includes('ממתין')) return 'wait';
  if (s.includes('עבודה') || s.includes('טיפול')) return 'work';
  return (!s && r.close_date) ? 'finish' : 'other';     // other = empty / unknown status (grey)
}
const stText = r => r.status || (stClass(r) === 'finish' ? 'FINISH' : '—');

// ───────────── errors + cloud ─────────────
class CloudError extends Error { constructor(m, status = 0, code = '') { super(m); this.status = status; this.code = code; } }
class OfflineError extends CloudError {}
class AuthError extends CloudError {}
class DupError extends CloudError {}
class PermError extends CloudError {}

class Cloud {
  constructor(url, key) { this.url = String(url || '').replace(/\/$/, ''); this.key = key; this.at = ''; this.rt = ''; this.exp = 0; this.user = {}; this.onSession = null; this._ref = null; }
  async raw(method, path, body, headers = {}, token) {
    const h = {apikey: this.key, 'Content-Type': 'application/json', Accept: 'application/json', ...headers};
    if (token) h.Authorization = 'Bearer ' + token;
    let r;
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 20000);
    try { r = await fetch(this.url + path, {method, headers: h, body: body == null ? undefined : JSON.stringify(body), signal: ctl.signal, cache: 'no-store'}); }
    catch (e) { throw new OfflineError('אין חיבור לשרת'); }
    finally { clearTimeout(t); }
    const txt = await r.text();
    let data = null;
    try { data = txt ? JSON.parse(txt) : null; } catch { data = {message: txt.slice(0, 300)}; }
    return {status: r.status, data};
  }
  err(status, info) {
    info = info && typeof info === 'object' && !Array.isArray(info) ? info : {};
    const msg = info.msg || info.message || info.error_description || info.error || ('HTTP ' + status);
    const code = String(info.code || info.error_code || '');
    if (status === 409 || code === '23505') return new DupError(msg, status, code);
    if (code === '42501' || (status === 403 && !['PGRST301', 'PGRST302'].includes(code))) return new PermError('אין לך הרשאה לפעולה הזו.', status, code);
    if (status === 401 || status === 403 || code === 'PGRST301') return new AuthError(msg, status, code);
    if ([502, 503, 504, 520, 521, 522, 523, 524, 540, 544].includes(status)) return new OfflineError(`השרת אינו זמין כרגע (HTTP ${status}). ייתכן שהפרויקט מושהה.`, status, code);
    return new CloudError(`${msg} (HTTP ${status})`, status, code);
  }
  setSession(d) {
    this.at = d.access_token; this.rt = d.refresh_token || this.rt;
    this.exp = Date.now() + 1000 * (+d.expires_in || 3600);
    if (d.user) this.user = {id: d.user.id, email: d.user.email};
    if (this.onSession) this.onSession();
  }
  async signIn(email, pw) {
    const r = await this.raw('POST', '/auth/v1/token?grant_type=password', {email: email.trim(), password: pw});
    if (r.status >= 400) { if ([400, 401, 422].includes(r.status)) throw new AuthError('דוא"ל או סיסמה שגויים.'); throw this.err(r.status, r.data); }
    this.setSession(r.data);
  }
  refresh() {
    if (this._ref) return this._ref;
    this._ref = (async () => {
      if (!this.rt) throw new AuthError('החיבור הסתיים. יש להתחבר מחדש.');
      const r = await this.raw('POST', '/auth/v1/token?grant_type=refresh_token', {refresh_token: this.rt});
      if (r.status >= 400) {
        if ([400, 401, 403, 422].includes(r.status)) { this.rt = ''; throw new AuthError('החיבור הסתיים. יש להתחבר מחדש.'); }
        throw this.err(r.status, r.data);
      }
      this.setSession(r.data);
    })().finally(() => { this._ref = null; });
    return this._ref;
  }
  async ensureFresh(margin = 120) { if (this.rt && Date.now() > this.exp - margin * 1000) await this.refresh(); }
  async req(method, path, body, headers) {
    await this.ensureFresh();
    let r = await this.raw(method, path, body, headers, this.at);
    if (r.status === 401 && this.rt) { await this.refresh(); r = await this.raw(method, path, body, headers, this.at); }
    if (r.status >= 400) throw this.err(r.status, r.data);
    return r.data;
  }
  // 1.65 / 11.44: files (photos) — the body as bytes, the answer as bytes
  async bin(method, path, body, headers = {}) {
    await this.ensureFresh();
    const go = async () => {
      const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 60000);
      try { return await fetch(this.url + path, {method, body, signal: ctl.signal, cache: 'no-store',
        headers: {apikey: this.key, Authorization: 'Bearer ' + this.at, ...headers}}); }
      catch (e) { throw new OfflineError('אין חיבור לשרת'); }
      finally { clearTimeout(t); }
    };
    let r = await go();
    if (r.status === 401 && this.rt) { await this.refresh(); r = await go(); }
    if (r.status >= 400) { let d = null; try { d = await r.json(); } catch {} throw this.err(r.status === 400 && d && d.statusCode ? +d.statusCode || 400 : r.status, d); }
    return r;
  }
  async photos(tid) {                     // 1.73: + geo / geo_acc / geo_src (SQL 34); without it — the old columns
    const base = 'id,ticket_id,path,by_name,size,created_at';
    if (S.photoGeo !== false) {
      try { const r = await this.fetchAll('ticket_photos', `select=${base},geo,geo_acc,geo_src&ticket_id=eq.${+tid}&order=id`); S.photoGeo = true; return r; }
      catch (e) { if (!(e instanceof CloudError) || e instanceof OfflineError || e instanceof AuthError || !/geo|42703|PGRST204|column/i.test(String(e.message) + e.code)) throw e; S.photoGeo = false; }
    }
    return this.fetchAll('ticket_photos', `select=${base}&ticket_id=eq.${+tid}&order=id`);
  }
  async addPhoto(tid, blob, by, g = null) {
    const path = `${+tid}/${Math.random().toString(16).slice(2, 10)}${Date.now().toString(16).slice(-8)}.jpg`;
    await this.bin('POST', `/storage/v1/object/ticket-photos/${path}`, blob, {'Content-Type': 'image/jpeg', 'x-upsert': 'false'});
    try {
      const row = {ticket_id: +tid, path, by_name: by || '', size: blob.size || 0};
      const withGeo = g && g.geo && S.photoGeo !== false ? {...row, geo: g.geo, geo_acc: g.acc == null ? null : g.acc, geo_src: g.src || ''} : null;
      let rows;
      try { rows = await this.req('POST', '/rest/v1/ticket_photos?select=id,ticket_id,path,by_name,size,created_at', withGeo || row, {Prefer: 'return=representation'}); }
      catch (e) {                         // 1.73: no SQL 34 yet — the photo without its place
        if (!withGeo || !(e instanceof CloudError) || e instanceof OfflineError || !/geo|42703|PGRST204|column/i.test(String(e.message) + e.code)) throw e;
        S.photoGeo = false;
        rows = await this.req('POST', '/rest/v1/ticket_photos?select=id,ticket_id,path,by_name,size,created_at', row, {Prefer: 'return=representation'});
      }
      return (rows || [])[0] || {ticket_id: +tid, path};
    } catch (e) {
      try { await this.bin('DELETE', '/storage/v1/object/ticket-photos', JSON.stringify({prefixes: [path]}), {'Content-Type': 'application/json'}); } catch {}
      throw e;
    }
  }
  async photoBlob(path) { return (await this.bin('GET', `/storage/v1/object/authenticated/ticket-photos/${path}`)).blob(); }
  async deletePhoto(ph) {
    await this.bin('DELETE', '/storage/v1/object/ticket-photos', JSON.stringify({prefixes: [ph.path]}), {'Content-Type': 'application/json'});
    await this.req('DELETE', `/rest/v1/ticket_photos?id=eq.${+ph.id}`);
  }
  async fetchAll(table, q) {
    let out = [], start = 0;
    for (;;) {
      const rows = await this.req('GET', `/rest/v1/${table}?${q}`, null, {'Range-Unit': 'items', Range: `${start}-${start + 999}`}) || [];
      out = out.concat(rows);
      if (rows.length < 1000) return out;
      start += 1000;
    }
  }
  async cols(fn) {               // a newer column missing in the database -> drop it and repeat
    try { return await fn(); }
    catch (e) {
      const gone = [...NEW_COLS].filter(c => !MISSING.has(c) && String(e.message).includes(c));
      if (e instanceof OfflineError || e instanceof AuthError || !gone.length) throw e;
      gone.forEach(c => MISSING.add(c));
      return this.cols(fn);
    }
  }
  loadTickets() { return this.cols(() => this.fetchAll('tickets', 'select=' + sel() + '&order=id')); }
  loadLookups() { return this.fetchAll('lookups', 'select=id,kind,value,parent,sort,active&order=kind,sort,value'); }
  async loadProfiles() {
    try { return await this.fetchAll('profiles', 'select=id,display_name,role,can_edit_lookups'); }
    catch (e) { if (e instanceof OfflineError || e instanceof AuthError) throw e; return this.fetchAll('profiles', 'select=id,display_name,role'); }
  }
  async loadSetting(key) {        // shared setting chosen by the admin (table app_settings, SQL 10.8); null = none
    try { const r = await this.req('GET', `/rest/v1/app_settings?select=value&key=eq.${encodeURIComponent(key)}`); return r && r[0] ? r[0].value : null; }
    catch (e) { if (e instanceof OfflineError || e instanceof AuthError) throw e; return null; }
  }
  async addrSearch(city, street, house, cabinet) {   // 1.20: address book (SQL 09); null = table missing
    const t = v => encodeURIComponent(String(v || '').replace(/[*,()]/g, ' ').trim().split(/\s+/).filter(Boolean).join(' '));
    const f = [];
    if (city) f.push(`city=ilike.*${t(city)}*`);
    if (cabinet) f.push(`cabinet=ilike.${t(cabinet)}*`);
    else { if (street) f.push(`street=ilike.*${t(street)}*`); if (house) f.push(`house=ilike.${t(house)}*`); }
    if (!cabinet && !street) return [];
    try { return await this.req('GET', '/rest/v1/addresses?select=city,site,cabinet,street,house,entrance,drop_status,signal&' + f.join('&') + '&order=street,house,cabinet&limit=60') || []; }
    catch (e) { if (e instanceof OfflineError || e instanceof AuthError) throw e; if (e.status === 404 || e.code === 'PGRST205') return null; throw e; }
  }
  async lastLogTime() { const r = await this.req('GET', '/rest/v1/ticket_log?select=at&order=at.desc&limit=1'); return r && r[0] ? r[0].at : ''; }
  changesSince(tm, lm) { return this.cols(() => this._changesSince(tm, lm)); }
  async _changesSince(tm, lm) {
    const back = s => { const d = parseTs(s); return d ? new Date(d.getTime() - 120000).toISOString() : ''; };
    let tq = 'select=' + sel() + '&order=id', lq = 'select=ticket_id,at&action=eq.delete&order=at';
    if (back(tm)) tq += '&updated_at=gte.' + encodeURIComponent(back(tm));
    if (back(lm)) lq += '&at=gte.' + encodeURIComponent(back(lm));
    return [await this.fetchAll('tickets', tq), await this.fetchAll('ticket_log', lq)];
  }
  async visibleIds() { return (await this.fetchAll('tickets', 'select=id&order=id')).map(x => +x.id); }   // 1.47: a technician — which tickets he still sees
  getTicket(id) { return this.cols(() => this._getTicket(id)); }
  async _getTicket(id) { const r = await this.req('GET', `/rest/v1/tickets?select=${sel()}&id=eq.${+id}`); return r && r[0] ? r[0] : null; }
  insertTicket(row) { return this.cols(() => this._insertTicket(row)); }
  async _insertTicket(row) { row = Object.fromEntries(Object.entries(row).filter(([k]) => !MISSING.has(k)));
    const r = await this.req('POST', `/rest/v1/tickets?select=${sel()}`, row, {Prefer: 'return=representation'}); return r[0]; }
  updateTicket(id, version, body) { return this.cols(() => this._updateTicket(id, version, body)); }
  async _updateTicket(id, version, body) {
    body = Object.fromEntries(Object.entries(body).filter(([k]) => !MISSING.has(k)));
    const r = await this.req('PATCH', `/rest/v1/tickets?id=eq.${+id}&version=eq.${+version}&select=${sel()}`, body, {Prefer: 'return=representation'});
    return r && r[0] ? r[0] : null;
  }
  async loadCabs() {             // 1.52: places of the cabinets; null = table missing (SQL 24 not run)
    try { return await this.fetchAll('cabinet_locations', 'select=key,site,cabinet,geo,link,note,updated_at&order=key'); }
    catch (e) { if (e instanceof OfflineError || e instanceof AuthError) throw e; if (e.status === 404 || ['42P01', 'PGRST205'].includes(e.code) || /cabinet_locations/.test(e.message)) return null; throw e; }
  }
  async getCab(key) { const r = await this.req('GET', `/rest/v1/cabinet_locations?select=key,site,cabinet,geo,link,note,updated_at&key=eq.${encodeURIComponent(key)}`); return r && r[0] ? r[0] : null; }
  async saveCab(row) { const r = await this.req('POST', '/rest/v1/cabinet_locations?on_conflict=key&select=key,site,cabinet,geo,link,note,updated_at',
    {key: row.key, site: row.site || '', cabinet: row.cabinet || '', geo: row.geo || '', link: row.link || '', note: row.note || ''}, {Prefer: 'resolution=merge-duplicates,return=representation'}); return r && r[0] ? r[0] : row; }
  deleteCab(key) { return this.req('DELETE', `/rest/v1/cabinet_locations?key=eq.${encodeURIComponent(key)}`); }
  ticketHistory(id) { return this.fetchAll('ticket_log', `select=id,action,changed,old_row,new_row,by_user,at&ticket_id=eq.${+id}&order=at.desc`); }
  changePassword(pw) { return this.req('PUT', '/auth/v1/user', {password: pw}); }
  rpc(fn, args) { return this.req('POST', `/rest/v1/rpc/${fn}`, args || {}); }                       // 1.48
  async fn(name, body) { return this.req('POST', `/functions/v1/${name}`, body || {}); }             // 1.48: Edge Function
  async signOut() { try { if (this.at) await this.raw('POST', '/auth/v1/logout', {}, {}, this.at); } catch {} this.at = this.rt = ''; this.exp = 0; }
  rtUrl() { return this.url.replace(/^http/, 'ws') + '/realtime/v1/websocket?apikey=' + encodeURIComponent(this.key) + '&vsn=1.0.0'; }
}

// ───────────── live updates + who is online ─────────────
class Realtime {
  constructor(cloud, h) { this.c = cloud; this.h = h; this.ws = null; this.ref = 0; this.joinRef = ''; this.meta = null; this.online = false; this.stopped = false; this.delay = 2000; this.pres = {}; this.hb = null; this.tok = ''; this.timer = null; }
  start() { this.stopped = false; this.connect(); }
  stop() { this.stopped = true; clearInterval(this.hb); clearTimeout(this.timer); try { this.ws && this.ws.close(); } catch {} }
  alive() { return this.ws && this.ws.readyState === 1; }
  send(topic, event, payload, jr) {
    if (!this.alive()) return;
    const m = {topic, event, payload, ref: String(++this.ref)};
    if (jr) m.join_ref = jr;
    this.ws.send(JSON.stringify(m));
  }
  async connect() {
    if (this.stopped || (this.ws && this.ws.readyState <= 1)) return;
    try { await this.c.ensureFresh(); }
    catch (e) { if (e instanceof AuthError) { this.setOnline(false); this.h.onAuth(); return; } }
    let ws;
    try { ws = new WebSocket(this.c.rtUrl()); } catch { return this.retry(); }
    this.ws = ws;
    ws.onopen = () => {
      this.pres = {};
      this.joinRef = String(++this.ref);
      this.tok = this.c.at;
      ws.send(JSON.stringify({topic: TOPIC, event: 'phx_join', ref: this.joinRef, join_ref: this.joinRef, payload: {
        config: {broadcast: {self: false, ack: false}, presence: {key: this.c.user.id || '', enabled: true},
          postgres_changes: [{event: '*', schema: 'public', table: 'tickets'}, {event: '*', schema: 'public', table: 'lookups'}], private: false},
        access_token: this.c.at}}));
      clearInterval(this.hb);
      this.hb = setInterval(() => {
        this.send('phoenix', 'heartbeat', {});
        if (this.c.at && this.c.at !== this.tok) { this.tok = this.c.at; this.send(TOPIC, 'access_token', {access_token: this.tok}, this.joinRef); }
      }, 25000);
    };
    ws.onmessage = e => { let m; try { m = JSON.parse(e.data); } catch { return; } this.msg(m); };
    ws.onclose = () => { clearInterval(this.hb); if (this.ws === ws) this.ws = null; this.setOnline(false); this.retry(); };
    ws.onerror = () => {};
  }
  retry() {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.connect(), this.delay);
    this.delay = Math.min(this.delay * 2, 60000);
  }
  reconnectNow() { this.delay = 2000; clearTimeout(this.timer); this.connect(); }
  setOnline(on) { if (on !== this.online) { this.online = on; this.h.onStatus(on); } }
  msg(m) {
    const ev = m.event, p = m.payload || {};
    if (ev === 'phx_reply' && m.ref === this.joinRef) {
      if (p.status === 'ok') { this.delay = 2000; this.setOnline(true); this.trackNow(); }
      else { try { this.ws.close(); } catch {} }
    } else if (ev === 'postgres_changes') {
      this.h.onChange((p.data || {}).table || '');
    } else if (ev === 'presence_state') {
      this.pres = {};
      for (const [k, v] of Object.entries(p)) this.pres[k] = [...((v || {}).metas || [])];
      this.h.onPresence(this.conns());
    } else if (ev === 'presence_diff') {
      for (const [k, v] of Object.entries(p.joins || {})) {
        const cur = this.pres[k] || (this.pres[k] = []);
        const refs = new Set(cur.map(x => x.phx_ref));
        for (const mm of (v || {}).metas || []) if (!refs.has(mm.phx_ref)) cur.push(mm);
      }
      for (const [k, v] of Object.entries(p.leaves || {})) {
        const gone = new Set(((v || {}).metas || []).map(x => x.phx_ref));
        if (this.pres[k]) { this.pres[k] = this.pres[k].filter(x => !gone.has(x.phx_ref)); if (!this.pres[k].length) delete this.pres[k]; }
      }
      this.h.onPresence(this.conns());
    } else if (ev === 'phx_error' || ev === 'phx_close') {
      try { this.ws.close(); } catch {}
    }
  }
  conns() { const out = []; for (const [k, ms] of Object.entries(this.pres)) for (const m of ms) out.push({...m, user_id: m.user_id || k}); return out; }
  track(meta) { this.meta = meta; if (this.online) this.trackNow(); }
  trackNow() { if (this.meta) this.send(TOPIC, 'presence', {type: 'presence', event: 'track', payload: this.meta}, this.joinRef); }
}

// ───────────── local storage (IndexedDB for data, localStorage for the sign-in) ─────────────
const kv = {
  db: null,
  open() {
    return this.db || (this.db = new Promise((res, rej) => {
      const r = indexedDB.open('ticketmonitor', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }));
  },
  async get(k) {
    try { const db = await this.open(); return await new Promise(res => { const q = db.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => res(undefined); }); }
    catch { return undefined; }
  },
  async set(k, v) {
    try { const db = await this.open(); await new Promise(res => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(v, k); tx.oncomplete = res; tx.onerror = res; }); }
    catch {}
  },
};
const SESSION_KEY = 'tm_session';
function loadSession() { try { return JSON.parse(localStorage.getItem(SESSION_KEY) || '{}'); } catch { return {}; } }
function saveSession(s) { try { localStorage.setItem(SESSION_KEY, JSON.stringify(s)); } catch {} }
const cacheKey = () => 'cache:' + ((S.session && S.session.uid) || '');      // 1.72: a copy per account (fast switching)
// 1.72: several accounts on one phone (Edi: office / technician for checks) — switch with one tap
const ACC_KEY = 'tm_accounts';
function accList() { try { const l = JSON.parse(localStorage.getItem(ACC_KEY) || '[]'); return Array.isArray(l) ? l.filter(a => a && a.email) : []; } catch { return []; } }
function accSave(l) { try { localStorage.setItem(ACC_KEY, JSON.stringify(l)); } catch {} }
const sameMail = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
function accRemember() {                       // the current account (with its newest sign-in) into the list
  const email = S.session && S.session.email;
  if (!email || !S.session.remember) return;
  const old = accList().find(a => sameMail(a.email, email)) || {};
  const me = {email, uid: S.session.uid || (S.cloud.user || {}).id || old.uid || '', rt: S.cloud.rt || S.session.rt || '',
              name: (S.names && S.cloud.user && S.names[S.cloud.user.id]) || old.name || email.split('@')[0],
              role: S.loaded ? (S.role === 'admin' ? 'admin' : isTech() ? 'tech' : 'user') : (old.role || '')};
  accSave([...accList().filter(a => !sameMail(a.email, email)), me].sort((a, b) => a.email.localeCompare(b.email)));
}
function accForget(email, all = false) {       // the sign-in ended (rt gone) / removed from the list
  accSave(all ? accList().filter(a => !sameMail(a.email, email)) : accList().map(a => sameMail(a.email, email) ? {...a, rt: ''} : a));
}
const roleText = r => r === 'admin' ? 'מנהל' : r === 'tech' ? 'טכנאי' : r === 'user' ? 'משרד' : '';

// ───────────── app state ─────────────
const S = {
  cloud: new Cloud(CFG.url, CFG.key), rt: null, session: loadSession(), conn: Math.random().toString(16).slice(2, 14),
  recs: new Map(), lookups: [], names: {}, role: 'user', tm: '', lm: '', loaded: false, readonly: false, cacheAt: '',
  restOk: true, rtOnline: false, connections: [], view: 'login', chip: savedChip(), query: '', limit: 60,
  card: null, syncing: false, syncAgain: false, pollTimer: null,
};
const $ = s => document.querySelector(s);
const app = () => $('#app');

function toast(t, ms = 2600) {
  const el = $('#toast');
  el.textContent = t; el.classList.remove('hidden');
  clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.add('hidden'), ms);
}
function sheet(html) {
  $('#toast').classList.add('hidden');
  const m = $('#modal');
  m.innerHTML = `<div class="sheet"><div class="grip"></div>${html}</div>`;
  m.classList.remove('hidden');
  m.onclick = e => { if (e.target === m) closeSheet(); };
  guard();
  return m.firstElementChild;
}
function closeSheet() { const m = $('#modal'); m.classList.add('hidden'); m.innerHTML = ''; if (closeSheet.cb) { const cb = closeSheet.cb; closeSheet.cb = null; cb(false); } unguard(); }

// ───────────── phone "back" button (1.12): closes the editor / window / card instead of leaving the app ─────────────
const sheetOpen = () => !$('#modal').classList.contains('hidden');
const somethingOpen = () => !!$('#bigedit') || sheetOpen() || S.view === 'card' || S.view === 'people';
function guard() {                      // one extra history entry while a card / window / editor is open
  clearTimeout(unguard.t);
  if (!(history.state && history.state.tm)) { try { history.pushState({tm: 1}, ''); } catch {} }
}
function unguard() {                    // nothing open any more → drop that entry (later, in case something opens right away)
  clearTimeout(unguard.t);
  unguard.t = setTimeout(() => {
    if (!somethingOpen() && history.state && history.state.tm) { S.ignorePop = true; history.back(); }
  }, 350);
}
window.addEventListener('popstate', async () => {
  if (S.ignorePop) { S.ignorePop = false; return; }
  if ($('#bigedit')) { $('#bigcancel').click(); }
  else if (sheetOpen()) closeSheet();
  else if (S.view === 'card') await closeCard();
  else if (S.view === 'people') renderList();
  if (somethingOpen()) guard();
});
// ───────────── קרע סיב form (1.9): six fields → one sentence in פתרון ─────────────
const fiberLists = () => ({reason: cfgList('fiber_reason'), cable: cfgList('fiber_cable'), route: cfgList('fiber_route'), fix: cfgList('fiber_fix')});
function fiberText(d) {        // קרע סיב F12 בין 400-1 לבין 400-2 עילי 100 מטר. בוצע החלפה וחיבור.
  const g = k => String(d[k] || '').trim();
  const parts = [g('reason'), g('cable'), (g('a') || g('b')) ? `בין ${g('a') || '?'} לבין ${g('b') || '?'}` : '', g('route'), g('m') ? `${g('m')} מטר` : ''];
  const first = parts.filter(Boolean).join(' ');
  let t = first ? first + '.' : '';
  if (g('fix')) t = (t ? t + ' ' : '') + `בוצע ${g('fix')} וחיבור.`;
  return t;
}
const reEsc = v => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function fiberRe(F) {
  const byLen = a => [...a].filter(Boolean).sort((x, y) => y.length - x.length).map(reEsc).join('|');
  const cab = F.cable.length ? `(?:${byLen(F.cable)}|F\\d+)` : 'F\\d+', rt = byLen(F.route) || '(?!)';
  return new RegExp(`([^\\n.]*?)\\s*(${cab})?\\s*(?:בין (\\S+) לבין (\\S+))?\\s*(${rt})?\\s*(?:([\\d.,]+) מטר)?\\.(?:\\s*בוצע (\\S+) וחיבור\\.)?`);
}
function fiberParse(text) {
  const FIBER = fiberLists(), FIBER_RE = fiberRe(FIBER);
  for (const line of String(text || '').split('\n')) {
    if (!(line.includes('בין') || FIBER.reason.some(r => line.includes(r)) || FIBER.cable.some(c => line.includes(c)))) continue;
    const m = line.match(FIBER_RE);
    if (m && (m[2] || m[3] || m[6] || FIBER.reason.includes((m[1] || '').trim()))) return {reason: (m[1] || '').trim(), cable: m[2] || '', a: m[3] || '', b: m[4] || '', route: m[5] || '', m: m[6] || '', fix: m[7] || ''};
  }
  return null;
}
function fiberForm(textIn, done) {          // 1.74: (text, callback) — from the closing screens
  const ta = done ? {value: textIn || ''} : inputOf('solution'); if (!ta) return;
  const FIBER = fiberLists();
  const d = fiberParse(ta.value) || {reason: FIBER.reason[0] || ''};
  const sel = (k, opts) => `<select data-k="${k}"><option value=""></option>${(d[k] && !opts.includes(d[k]) ? [d[k], ...opts] : opts).map(o => `<option${o === d[k] ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
  const s = sheet(`<h3>קרע סיב</h3><div class="fiber">
      <label>מה הסיבה${sel('reason', FIBER.reason)}</label>
      <label>סוג כבל${sel('cable', FIBER.cable)}</label>
      <label>בין<input data-k="a" value="${esc(d.a || '')}" placeholder="מספר"></label>
      <label>לבין<input data-k="b" value="${esc(d.b || '')}" placeholder="מספר"></label>
      <label>תוואי${sel('route', FIBER.route)}</label>
      <label>כמה מטרים<input data-k="m" value="${esc(d.m || '')}" inputmode="decimal" placeholder="מטרים"></label>
      <label>פתרון${sel('fix', FIBER.fix)}</label></div>
    <p class="fprev" id="fprev"></p>
    <div class="btns"><button class="btn save" id="fok">הכנס לפתרון</button><button class="btn" id="fno">ביטול</button></div>`);
  const vals = () => Object.fromEntries([...s.querySelectorAll('[data-k]')].map(e => [e.dataset.k, e.value]));
  const upd = () => { $('#fprev').textContent = fiberText(vals()) || '—'; };
  s.querySelectorAll('[data-k]').forEach(e => { e.addEventListener('input', upd); e.addEventListener('change', upd); });
  upd();
  s.querySelector('#fno').onclick = closeSheet;
  s.querySelector('#fok').onclick = () => {
    const t = fiberText(vals());
    closeSheet();
    if (!t) return;
    const lines = ta.value ? ta.value.split('\n') : [];
    ta.value = fiberParse(ta.value) ? lines.map(l => fiberParse(l) ? t : l).join('\n') : (ta.value.trim() ? ta.value.replace(/\s+$/, '') + '\n' + t : t);
    if (done) return done(ta.value);
    onEdit('solution');
    faultChanged();
    toast('נכנס לפתרון — לחץ "שמור" לשמירת הטיקט');
  };
}

function choose(title, text, options) {      // one button per option; resolves to the option or null
  return new Promise(res => {
    const s = sheet(`<h3>${esc(title)}</h3><p>${esc(text)}</p><div class="btns">${options.map((o, i) =>
      `<button class="btn dark" data-o="${i}">${esc(o)}</button>`).join('')}</div><div class="btns"><button class="btn" data-o="-1">ביטול</button></div>`);
    closeSheet.cb = () => res(null);
    s.querySelectorAll('[data-o]').forEach(b => b.onclick = () => { closeSheet.cb = null; closeSheet(); const i = +b.dataset.o; res(i >= 0 ? options[i] : null); });
  });
}
async function faultChanged() {   // עוצמות אור בארון → HP 30, הרחבת ארון ראשי → HP 31, הנגשה → HP 32, Optical issue / ONTs LOS → HP 33 or לפי יח׳ עבודה
  const c = S.card, fault = norm((inputOf('fault') || {}).value), opts = faultCodes(fault), code = inputOf('infrastructure');
  if (S.readonly || !c || !code) return;
  const byCable = fiberCode(fault, (inputOf('solution') || {}).value);
  if (byCable) { if (norm(code.value) !== byCable) { code.value = byCable; onEdit('infrastructure'); } return; }
  const allowed = opts.concat(faultByCable(fault) ? cfgRules('cable_code').map(r => r[0]) : []);   // 1.36
  if (!opts.length || allowed.includes(norm(code.value))) return;
  code.value = opts[0]; onEdit('infrastructure');   // Optical issue / ONTs LOS → HP 33 at once, no question
}
function ask(title, text, yes = 'כן', no = 'ביטול', danger = false) {
  return new Promise(res => {
    const s = sheet(`<h3>${esc(title)}</h3><p>${esc(text)}</p><div class="btns"><button class="btn ${danger ? 'red' : 'dark'}" data-a="y">${esc(yes)}</button>${no ? `<button class="btn" data-a="n">${esc(no)}</button>` : ''}</div>`);   // 1.50: a message — one button only
    closeSheet.cb = res;
    s.querySelector('[data-a=y]').onclick = () => { closeSheet.cb = null; closeSheet(); res(true); };
    if (no) s.querySelector('[data-a=n]').onclick = () => { closeSheet.cb = null; closeSheet(); res(false); };
  });
}
function info(title, text) { return ask(title, text, 'סגור', '', false).then(() => {}); }
const errText = e => e instanceof OfflineError ? 'אין חיבור לשרת. בדוק את האינטרנט ונסה שוב.' :
  e instanceof AuthError ? 'החיבור הסתיים — יש להתחבר מחדש.' : (e && e.message) || String(e);
const userName = id => !id ? '—' : (S.names[id] || 'משתמש');
const myName = () => S.names[S.cloud.user.id] || (S.cloud.user.email || S.session.email || '').split('@')[0] || '—';
function lookupValues(kind, parent) {
  const rows = S.lookups.filter(l => l.kind === kind && (parent == null || (l.parent || '') === parent) && l.active !== false && l.value);
  return [...new Set(rows.sort(lookupKey).map(l => l.value))];      // 1.36: the admin's order (▲▼), then A–Z
}
const groupKey = v => String(v || '').replace(/_/g, ' ').toLowerCase().split(/\s+/).filter(Boolean).join(' ');
function inspectorValues(channel) {     // מפקח: names for every group + names of this group (נשלח בקבוצה)
  const key = groupKey(channel);
  const rows = S.lookups.filter(l => l.kind === 'inspector' && l.active !== false && l.value && (!l.parent || (key && groupKey(l.parent) === key)));
  return [...new Set(rows.sort(lookupKey).map(l => l.value))];
}

// ───────────── start ─────────────
async function start() {
  if ('serviceWorker' in navigator) { try { navigator.serviceWorker.register('sw.js', {updateViaCache: 'none'}).then(r => r.update()).catch(() => {}); } catch {} }
  S.cloud.onSession = () => { if (S.session.remember) { S.session.rt = S.cloud.rt; S.session.uid = S.cloud.user.id || S.session.uid; saveSession(S.session); accRemember(); } };
  if (S.session.remember && S.session.rt) {
    S.cloud.rt = S.session.rt;
    const cache = await kv.get(cacheKey());
    if (usableCache(cache)) return quickStart(cache);    // instant: last data at once, connect + catch up in the background
    renderLoading('מתחבר...');
    try { await S.cloud.refresh(); return enterOnline(); }
    catch (e) {
      if (e instanceof OfflineError) { const c = await kv.get(cacheKey()); if (c) return enterOffline(c); return renderLogin('אין חיבור לשרת.'); }
      S.session.rt = ''; saveSession(S.session); accForget(S.session.email);
      return renderLogin('הכניסה הקודמת הסתיימה — יש להתחבר מחדש.');
    }
  }
  renderLogin('');
}

// ───────────── 1.48: notifications to a technician's phone (new / cancelled / given away) ─────────────
const pushOk = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent);
function u8(b64) { b64 = b64.replace(/-/g, '+').replace(/_/g, '/'); while (b64.length % 4) b64 += '='; return Uint8Array.from(atob(b64), c => c.charCodeAt(0)); }
function sameKey(sub, key) {
  try { const a = new Uint8Array(sub.options.applicationServerKey), b = u8(key); return a.length === b.length && a.every((x, i) => x === b[i]); }
  catch { return true; }
}
async function pushSub() { if (!pushOk()) return null; const r = await navigator.serviceWorker.ready; return r.pushManager.getSubscription(); }
async function pushState() {
  if (!pushOk()) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  return Notification.permission === 'granted' && await pushSub() ? 'on' : 'off';
}
async function pushSave(sub) {
  const j = sub.toJSON();
  await S.cloud.rpc('push_subscribe', {p_endpoint: j.endpoint, p_p256dh: j.keys.p256dh, p_auth: j.keys.auth, p_ua: navigator.userAgent.slice(0, 200)});
}
async function pushEnable() {
  if (!pushOk()) throw new Error(isIOS() ? 'ב-iPhone ההתראות עובדות רק מהאפליקציה במסך הבית: שיתוף ← "הוסף למסך הבית", ולפתוח משם.'
                                         : 'הדפדפן הזה לא תומך בהתראות. יש לפתוח ב-Chrome.');
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('ההתראות חסומות בטלפון. יש לאפשר: Chrome ← ⋮ ← הגדרות ← הגדרות אתר ← התראות.');
  let key;
  try { key = (await S.cloud.fn('push', {action: 'key'})).key; }
  catch (e) { throw new Error(e.status === 404 ? 'ההתראות עוד לא הותקנו בשרת (הפונקציה push). יש לפנות למנהל.' : errText(e)); }
  if (!key) throw new Error('ההתראות עוד לא הותקנו בשרת. יש לפנות למנהל.');
  const r = await navigator.serviceWorker.ready;
  let sub = await r.pushManager.getSubscription();
  if (sub && !sameKey(sub, key)) { try { await sub.unsubscribe(); } catch {} sub = null; }
  if (!sub) sub = await r.pushManager.subscribe({userVisibleOnly: true, applicationServerKey: u8(key)});
  await pushSave(sub);
  try { localStorage.removeItem('tm_push_later'); } catch {}
  return sub;
}
async function pushDisable() {
  const sub = await pushSub().catch(() => null);
  if (!sub) return;
  try { await S.cloud.rpc('push_unsubscribe', {p_endpoint: sub.endpoint}); } catch {}
  try { await sub.unsubscribe(); } catch {}
}
async function pushRefresh() {      // every start of a technician: the server keeps knowing this phone
  if (!isTech() || S.readonly || !pushOk() || Notification.permission !== 'granted') return;
  try { const sub = await pushSub(); if (sub) await pushSave(sub); else await pushEnable(); } catch {}
}
async function pushAsk() {          // once after sign-in (and again 3 days after «לא עכשיו»)
  if (!isTech() || S.readonly || S.view !== 'list' || document.querySelector('.sheet')) return;
  if (pushOk() && Notification.permission !== 'default') return;
  if (!pushOk() && !isIOS()) return;
  let later = 0; try { later = +localStorage.getItem('tm_push_later') || 0; } catch {}
  if (Date.now() - later < 3 * 24 * 3600 * 1000) return;
  if (await ask('🔔 התראות', 'לקבל התראה בטלפון כשנכנסת תקלה חדשה שלך, או כשתקלה שלך בוטלה?', 'הפעל', 'לא עכשיו')) {
    try { await pushEnable(); toast('ההתראות הופעלו ✓'); } catch (e) { info('התראות', e.message || errText(e)); }
  } else { try { localStorage.setItem('tm_push_later', String(Date.now())); } catch {} }
}
function openPending() {            // a tap on a notification → its ticket
  const id = S.openId; if (!id || !S.loaded) return;
  S.openId = null;
  if (S.recs.has(id)) { if (S.view !== 'card' || !S.card || S.card.id !== id) { if (S.view === 'card' && S.card && S.card.dirty) return; openCard(id); } }
  else toast('התקלה כבר לא אצלך', 3500);
}
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', e => {
    const d = e.data || {};
    if (d.push && S.loaded && !S.readonly) sync();
    if (d.open) { S.openId = +d.open; sync().finally(openPending); }
  });
}
try { const t = +new URLSearchParams(location.search).get('t'); if (t) { S.openId = t; history.replaceState(null, '', location.pathname); } } catch {}

function renderLoading(t) { app().innerHTML = `<div class="loading">${esc(t)}</div>`; }

async function renderLogin(msg) {
  S.view = 'login';
  const cache = await kv.get(cacheKey());
  app().innerHTML = `<div class="screen"><div class="login">
    <div class="logo">Ticket Monitor</div><div class="lsub">כניסה עם הדוא"ל והסיסמה שלך</div>
    <input id="email" class="inp" type="email" autocomplete="username" placeholder="דוא&quot;ל" value="${esc(S.session.email || '')}">
    <input id="pw" class="inp" type="password" autocomplete="current-password" placeholder="סיסמה">
    <label class="chk"><input id="rem" type="checkbox" ${S.session.remember !== false ? 'checked' : ''}> זכור אותי בטלפון הזה</label>
    <button id="go" class="big">כניסה</button>
    <div id="err" class="err">${esc(msg || '')}</div>
    ${cache && (!cache.uid || !S.session.uid || cache.uid === S.session.uid) ? `<button id="off" class="ghost">אין חיבור? פתח עותק אחרון (<bdi dir="ltr">${esc(cache.saved_text || '')}</bdi>, קריאה בלבד)</button>` : ''}
    ${accList().filter(a => a.rt).length ? `<div class="accs"><div class="accsh">או חשבון שמור:</div>${accList().filter(a => a.rt).map(a =>
      `<button class="accbtn" data-acc="${esc(a.email)}">👤 <b>${esc(a.name || a.email)}</b> <span>${esc(roleText(a.role))}</span><br><small dir="ltr">${esc(a.email)}</small></button>`).join('')}</div>` : ''}
    <div class="note">הוספה למסך הבית: iPhone — שיתוף ← "הוסף למסך הבית" · Android — תפריט ⋮ ← "הוסף למסך הבית"</div>
  </div></div>`;
  const go = async () => {
    const email = $('#email').value.trim(), pw = $('#pw').value;
    if (!email || !pw) { $('#err').textContent = 'יש להזין דוא"ל וסיסמה.'; return; }
    $('#go').disabled = true; $('#err').textContent = 'מתחבר...';
    try { await S.cloud.signIn(email, pw); }
    catch (e) { $('#go').disabled = false; $('#err').textContent = e instanceof AuthError ? e.message : errText(e); return; }
    S.session = {email, uid: S.cloud.user.id || '', remember: $('#rem').checked, rt: $('#rem').checked ? S.cloud.rt : ''};
    saveSession(S.session);
    accRemember();
    enterOnline();
  };
  $('#go').onclick = go;
  $('#pw').onkeydown = e => { if (e.key === 'Enter') go(); };
  if ($('#off')) $('#off').onclick = () => enterOffline(cache);
  document.querySelectorAll('[data-acc]').forEach(b => b.onclick = () => switchTo(b.dataset.acc));
}

// ───────────── 1.72: switch accounts ─────────────
function stopLive() {
  if (S.rt) { try { S.rt.stop(); } catch {} S.rt = null; }
  clearInterval(S.pollTimer); clearInterval(S.tokTimer); clearTimeout(S.syncT);
}
async function leaveCurrent(what) {            // false = stay (unsaved card / closings not sent yet)
  if (S.card && S.card.dirty && !S.readonly && !await ask('שינויים לא נשמרו', `${what} בלי לשמור את הטיקט?`, 'המשך', 'ביטול', true)) return false;
  if (pendingList().length && !await ask('סגירות ממתינות', 'יש סגירות שעוד לא נשלחו לשרת — הן יישלחו כשתחזור לחשבון הזה. להמשיך?', 'המשך', 'ביטול', true)) return false;
  accRemember();
  stopLive();
  S.card = null; S.loaded = false; S.limit = 60;
  return true;
}
async function switchTo(email) {
  const a = accList().find(x => sameMail(x.email, email));
  if (!a) return;
  if (S.view !== 'login' && sameMail(email, S.session.email)) return closeSheet();
  closeSheet();
  if (S.view !== 'login' && !await leaveCurrent('להחליף משתמש')) return;
  S.session = {email: a.email, uid: a.uid || '', remember: true, rt: a.rt || ''};
  saveSession(S.session);
  S.cloud.at = ''; S.cloud.exp = 0; S.cloud.rt = a.rt || '';
  if (!a.rt) return renderLogin(`יש להתחבר מחדש כ-${a.name || a.email}.`);
  toast(`עובר ל-${a.name || a.email}…`);
  start();
}
async function addAccount() {
  closeSheet();
  if (!await leaveCurrent('להוסיף חשבון')) return;
  S.cloud.at = ''; S.cloud.rt = ''; S.cloud.exp = 0;
  S.session = {remember: true};
  saveSession(S.session);
  renderLogin('');
}
function accountsSheet() {
  const cur = S.session.email, list = accList();
  if (!list.some(a => sameMail(a.email, cur)) && cur) list.unshift({email: cur, name: myName(), role: S.role === 'admin' ? 'admin' : isTech() ? 'tech' : 'user', rt: 'x'});
  const s = sheet(`<h3>👤 חשבונות בטלפון הזה</h3><div class="accs">${list.map(a => {
      const me = sameMail(a.email, cur);
      return `<div class="accrow"><button class="accbtn${me ? ' cur' : ''}" data-acc="${esc(a.email)}">${me ? '✓' : '👤'} <b>${esc(a.name || a.email)}</b> <span>${esc(roleText(a.role))}</span>${a.rt ? '' : ' <span class="accoff">צריך להתחבר</span>'}<br><small dir="ltr">${esc(a.email)}</small></button>${me ? '' : `<button class="accdel" data-del="${esc(a.email)}" title="הסר מהטלפון">✕</button>`}</div>`; }).join('')}</div>
    <div class="btns"><button class="btn dark" id="accadd">➕ הוסף חשבון</button><button class="btn" id="accclose">סגור</button></div>`);
  s.querySelectorAll('[data-acc]').forEach(b => b.onclick = () => switchTo(b.dataset.acc));
  s.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
    closeSheet();
    if (await ask('הסרת חשבון', `להסיר את ${b.dataset.del} מהטלפון? (אפשר להוסיף שוב עם סיסמה)`, 'הסר', 'ביטול', true)) { accForget(b.dataset.del, true); toast('החשבון הוסר'); }
    accountsSheet();
  });
  s.querySelector('#accadd').onclick = addAccount;
  s.querySelector('#accclose').onclick = closeSheet;
}

// ───────────── online / offline ─────────────
// ───────────── fast start: show the saved copy at once, then only the changes are downloaded ─────────────
function usableCache(c) { return !!(c && c.uid && c.uid === S.session.uid && c.tm && c.lm && Array.isArray(c.rows)); }
function loadFromCache(cache) {
  S.names = cache.names || {}; S.lookups = cache.lookups || []; S.waOff = cache.waOff || []; S.req = cache.req || null; S.maps = cache.maps || null; S.people = cache.people || []; S.peopleFields = cache.peopleFields || []; S.role = cache.role || 'user';
  S.raw = new Map((cache.rows || []).map(r => [+r.id, r]));
  S.recs = new Map([...S.raw.values()].map(r => { const rec = dbToRec(r); return [rec.id, rec]; }));
  S.tm = cache.tm || ''; S.lm = cache.lm || ''; S.cacheAt = cache.saved_text || '';
  S.cloud.user = {id: cache.uid, email: S.session.email || ''};
  S.loaded = true;
}
function quickStart(cache) {
  tbReset();                                          // 1.75: another account — its own «משימות»
  loadFromCache(cache);
  S.readonly = false; S.connecting = true; S.restOk = true; S.view = 'list';
  renderList();
  connectInBackground(cache);
}
async function connectInBackground(cache) {
  try { await S.cloud.refresh(); }
  catch (e) {
    S.connecting = false;
    if (e instanceof OfflineError) { enterOffline(cache); return; }
    S.session.rt = ''; saveSession(S.session); accForget(S.session.email);
    return renderLogin('הכניסה הקודמת הסתיימה — יש להתחבר מחדש.');
  }
  S.connecting = false;
  startLive();
  await sync();                                       // only what changed since the saved copy
  try { setProfiles(await S.cloud.loadProfiles()); await loadWaSetting(); await reloadLookups(); await loadPeople(); saveCache(); } catch {}
  if (S.view === 'list') renderListBody();
  afterOnline();
  if (Date.now() - (cache.at || 0) > 24 * 3600 * 1000) {   // old copy: full reload in the background (safety net)
    try { await fullLoad(); onDataChanged([], []); } catch {}
  }
}

async function enterOnline() {
  tbReset();
  S.readonly = false; S.view = 'list';
  renderLoading('טוען טיקטים...');
  try { await fullLoad(); }
  catch (e) {
    if (e instanceof AuthError) return sessionEnded();
    const c = await kv.get(cacheKey());      // 1.68: only his own copy, and only when there is no network — else the reason is shown
    if (c && e instanceof OfflineError && (!c.uid || c.uid === ((S.cloud.user || {}).id || ''))) return enterOffline(c);
    return renderLogin('הטעינה נכשלה: ' + errText(e));
  }
  startLive();
  renderList();
  afterOnline();
}
function afterOnline() { openPending(); pushRefresh(); setTimeout(pushAsk, 1500); setTimeout(tbInit, 300); }    // 1.48; 1.75: «משימות»
function enterOffline(cache) {
  S.readonly = true; S.view = 'list'; S.cacheAt = cache.saved_text || '';
  S.names = cache.names || {}; S.lookups = cache.lookups || []; S.waOff = cache.waOff || []; S.req = cache.req || null; S.maps = cache.maps || null; S.people = cache.people || []; S.peopleFields = cache.peopleFields || [];
  S.recs = new Map((cache.rows || []).map(r => { const rec = dbToRec(r); return [rec.id, rec]; }));
  S.loaded = true;
  renderList();
}
async function fullLoad() {
  const c = S.cloud;
  const [tickets, lookups, profiles, logtime] = await Promise.all([c.loadTickets(), c.loadLookups(), c.loadProfiles(), c.lastLogTime()]);
  try { await loadWaSetting(); } catch {}
  await loadPeople();
  setProfiles(profiles);
  S.recs = new Map();
  S.raw = new Map();
  let mark = null;
  for (const row of tickets) { const r = dbToRec(row); S.recs.set(r.id, r); S.raw.set(r.id, row); const d = parseTs(row.updated_at); if (d && (!mark || d > mark)) mark = d; }
  S.tm = mark ? mark.toISOString() : '';
  S.lm = logtime || new Date().toISOString();
  S.lookups = lookups;
  S.loaded = true; S.restOk = true;
  saveCache();
  loadCabs();
  setTimeout(remDue, 300);                       // 1.54: due reminders when the app opens
  setTimeout(pendingFlush, 1500);                // 1.66: closings made without internet
}
async function loadCabs() {             // 1.52: in the background — the list is shown at once
  try { const rows = await S.cloud.loadCabs(); S.cabOk = rows !== null; S.cabs = new Map((rows || []).filter(r => r.key).map(r => [r.key, r])); }
  catch { /* offline — later */ }
}
function setProfiles(ps) {
  S.names = Object.fromEntries(ps.map(p => [p.id, (p.display_name || '').trim()]));
  const me = ps.find(p => p.id === S.cloud.user.id) || {};
  S.role = me.role || 'user';
}
async function loadWaSetting() {  // WhatsApp fields without V — chosen by the admin in the desktop card, same for everybody
  const v = await S.cloud.loadSetting('wa_unchecked');
  if (Array.isArray(v)) S.waOff = v;
  try { const r = await S.cloud.loadSetting('req_fields'); if (Array.isArray(r)) S.req = r; } catch {}   // 1.29
  try { const g = await S.cloud.loadSetting('close_groups'); S.closeGroups = Array.isArray(g) ? g : []; } catch {}   // 1.46
  try { const g = await S.cloud.loadSetting('group_links'); S.groupLinks = Array.isArray(g) ? g : []; } catch {}      // 1.58
  try { const m = await S.cloud.loadSetting('maps_index'); if (Array.isArray(m)) S.maps = m; } catch {}   // 1.39
}
// 1.29 / 10.49: required fields — empty ones are coloured: green = needed when opening, orange = needed to close
const REQ_OPEN_DEFAULT = ["מס' טיקט FDT", 'עיר', 'מתחם', 'רחוב', 'בית', 'ארונית', 'סוג העבודה', 'זיהוי תקלה'];
const REQ_CLOSE_DEFAULT = ['קבלן מבצע', 'סוג סגירת התקלה', 'קוד תקלה', 'תאריך סגירה', 'פתרון'];
function reqFields() {
  if (!Array.isArray(S.req)) return {open: new Set(REQ_OPEN_DEFAULT), close: new Set(REQ_CLOSE_DEFAULT)};
  const out = {open: new Set(), close: new Set()};
  for (const x of S.req) { const i = String(x).indexOf(':'); const k = String(x).slice(0, i); if (out[k]) out[k].add(String(x).slice(i + 1)); }
  return out;
}
function markClosing() {            // the closing fields count once the ticket is saved (or is being closed right away)
  const form = document.querySelector('.form'); if (!form || !S.card) return;
  const cd = inputOf('close_date'), st = inputOf('status');
  form.classList.toggle('closing', S.card.id != null || !!(cd && norm(cd.value)) || !!(st && stClass({status: st.value, close_date: ''}) === 'finish'));   // 1.35: Finish / סגור too
}
let cacheTimer = null;
function saveCache() {
  clearTimeout(cacheTimer);
  cacheTimer = setTimeout(() => {
    if (S.readonly || !S.loaded) return;
    kv.set(cacheKey(), {saved_text: nowText(), at: Date.now(), uid: S.cloud.user.id || '', role: S.role, tm: S.tm, lm: S.lm,
      names: S.names, waOff: S.waOff || [], req: S.req || null, maps: S.maps || null, people: S.people || [], peopleFields: S.peopleFields || [], lookups: S.lookups, rows: [...(S.raw || new Map()).values()]});
  }, 3000);
}
function startLive() {
  if (S.rt) S.rt.stop();
  S.rt = new Realtime(S.cloud, {
    onChange: t => { if (t === 'lookups') reloadLookups(); else { clearTimeout(S.syncT); S.syncT = setTimeout(sync, 400); } },
    onPresence: c => { S.connections = c; refreshLive(); },
    onStatus: on => { const was = S.rtOnline; S.rtOnline = on; if (!on) S.connections = []; if (on && !was) { sync(); reloadLookups(); } refreshLive(); setPoll(); },
    onAuth: () => sessionEnded(),
  });
  S.rt.track(presenceMeta());
  S.rt.start();
  setPoll();
  clearInterval(S.tokTimer);
  S.tokTimer = setInterval(() => S.cloud.ensureFresh(600).catch(e => { if (e instanceof AuthError) sessionEnded(); }), 300000);
}
function setPoll() { clearInterval(S.pollTimer); S.pollTimer = setInterval(sync, S.rtOnline ? 120000 : 30000); }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !S.readonly && S.loaded) { sync(); if (S.rt) S.rt.reconnectNow(); }
});

async function sync() {
  if (S.readonly || !S.loaded) return;
  if (S.syncing) { S.syncAgain = true; return; }
  S.syncing = true;
  try {
    const [rows, deleted] = await S.cloud.changesSince(S.tm, S.lm);
    S.restOk = true;
    const changed = [], removed = [];
    for (const row of rows) {
      const r = dbToRec(row), old = S.recs.get(r.id);
      if (old && old._v > r._v) continue;
      if (!old || old._v !== r._v || old._s !== r._s) { S.recs.set(r.id, r); S.raw.set(r.id, row); changed.push(r.id); }
      const d = parseTs(row.updated_at); if (d && (!parseTs(S.tm) || d > parseTs(S.tm))) S.tm = d.toISOString();
    }
    for (const d of deleted) {
      const id = +d.ticket_id;
      if (S.recs.has(id)) { S.recs.delete(id); S.raw.delete(id); removed.push(id); }
      const t = parseTs(d.at); if (t && (!parseTs(S.lm) || t > parseTs(S.lm))) S.lm = t.toISOString();
    }
    if (isTech()) {      // 1.47: a ticket given to another technician (or deleted) is no longer visible — drop it here too
      const ids = new Set(await S.cloud.visibleIds());
      for (const id of [...S.recs.keys()]) if (id > 0 && !ids.has(id)) { S.recs.delete(id); S.raw.delete(id); removed.push(id); }
    }
    if (changed.length || removed.length) { saveCache(); onDataChanged(changed, removed); }
    remDue();
  } catch (e) {
    if (e instanceof AuthError) return sessionEnded();
    S.restOk = false;
  } finally {
    S.syncing = false;
    refreshLive();
    if (S.syncAgain) { S.syncAgain = false; setTimeout(sync, 0); }
  }
}
async function reloadLookups() { try { S.lookups = await S.cloud.loadLookups(); saveCache(); } catch {} }
function onDataChanged(changed, removed) {
  if (S.view === 'list') renderListBody();
  if (S.view === 'card' && S.card && S.card.id != null) {
    if (removed.includes(S.card.id)) remoteDeleted();
    else if (changed.includes(S.card.id)) remoteUpdate(S.recs.get(S.card.id));
  }
}
async function sessionEnded() {
  if (S.ending) return;
  S.ending = true;
  if (S.rt) S.rt.stop();
  clearInterval(S.pollTimer); clearInterval(S.tokTimer);
  S.session.rt = ''; saveSession(S.session); accForget(S.session.email);
  S.ending = false;
  renderLogin('החיבור לשרת הסתיים. יש להתחבר מחדש.');
}

// ───────────── presence ─────────────
function presenceMeta() {
  const c = S.card;
  return {user_id: S.cloud.user.id || '', name: myName(), conn: S.conn, ticket_id: c && c.id != null ? c.id : null,
    fdt: c && c.rec ? c.rec.fdt : '', editing: !!(c && c.dirty), new_ticket: !!(c && c.id == null), app: APP_VERSION,
    draft_fdt: draftFdt(), since: new Date().toISOString()};
}
// 1.63 / 11.42: two people fill a NEW ticket with the same number at the same time → both get a message
const normFdt = v => String(v || '').replace(/\s+/g, '').toLowerCase();
function draftFdt() {
  const c = S.card; if (!c || c.id != null) return '';
  const el = inputOf('fdt'); return normFdt(el ? el.value : '');
}
function draftDups() {
  const f = draftFdt(); if (!f) return [];
  const names = [];
  for (const c of S.connections) {
    if (c.conn === S.conn || !c.new_ticket || normFdt(c.draft_fdt) !== f) continue;
    const n = c.name || userName(c.user_id); if (!names.includes(n)) names.push(n);
  }
  return names;
}
function renderDupBar() {
  const el = $('#dupnew'); if (!el || !S.card || S.card.id != null) return;
  const who = draftDups(), f = draftFdt();
  if (!who.length) { setBanner(el, ''); return; }
  const w = who.join(', ');
  setBanner(el, `<div class="banner warn">⚠ ${esc(w)} פותח/ת עכשיו טיקט חדש עם אותו מס' טיקט (${esc(f)}) — תאמו מי ממשיך, כדי שלא יהיו שני טיקטים.</div>`);
  const key = f + '|' + w;
  S.card.dupWarned = S.card.dupWarned || new Set();
  if (!S.card.dupWarned.has(key)) { S.card.dupWarned.add(key); if (!sheetOpen()) info('טיקט כפול', `${w} פותח/ת עכשיו טיקט חדש עם אותו מס' טיקט: ${f}. תאמו ביניכם מי ממשיך — אחרת ייווצרו שני טיקטים.`); }
}
function track() { if (S.rt) S.rt.track(presenceMeta()); }
function others() { const me = S.cloud.user.id; return S.connections.filter(c => c.conn !== S.conn && c.user_id !== me); }
function othersOn(id) {
  const out = {};
  for (const c of S.connections) if (c.conn !== S.conn && c.ticket_id === id) { const n = c.name || userName(c.user_id); out[n] = out[n] || !!c.editing; }
  return Object.entries(out);
}
function pillHtml() {
  if (S.readonly) return `<div class="pill ro"><i></i><span>לא מקוון — קריאה בלבד</span></div>`;
  if (S.connecting) return `<div class="pill ro"><i></i><span>מתחבר…</span></div>`;
  if (!S.restOk) return `<div class="pill off"><i></i><span>אין חיבור לשרת</span></div>`;
  if (!S.rtOnline) return `<div class="pill poll"><i></i><span>מחובר · עדכון חי לא פעיל</span></div>`;
  const users = {};
  for (const c of others()) {
    const u = users[c.user_id] || (users[c.user_id] = {name: c.name || userName(c.user_id), acts: []});
    if (c.ticket_id != null) u.acts.push(`טיקט ${esc(c.fdt || c.ticket_id)}${c.editing ? ' ✎' : ''}`);
    else if (c.new_ticket) u.acts.push('טיקט חדש' + (c.editing ? ' ✎' : ''));
  }
  const parts = Object.values(users).map(u => `<b>${esc(u.name)}</b>${u.acts.length ? ` (${u.acts.join(', ')})` : ''}`);
  return `<div class="pill live"><i></i><span>${parts.length ? 'מחוברים: ' + parts.join(' · ') : 'מחובר'}</span></div>`;
}
function refreshLive() {
  const p = $('#pill'); if (p) p.innerHTML = pillHtml();
  if (S.view === 'list') renderListBody();
  if (S.view === 'card') { renderOthersBar(); renderDupBar(); }
}

// ───────────── list ─────────────
function renderList() {
  if (S.tb && S.tb.me && (tasksOnly() || S.tbView)) return renderTasks();      // 1.75: «משימות»
  S.view = 'list'; S.card = null; track(); unguard();
  if ($('#pickbar') && !S.pick) $('#pickbar').remove();
  app().innerHTML = `<div class="screen">
    <div class="top"><div class="toprow"><div class="title"><span>Ticket Monitor</span></div><div class="topbtns"><button class="icon" id="acc" title="החלף משתמש">👤</button><button class="icon" id="duty" title="מי כונן היום">🛡</button>${isTech() ? '' : '<button class="icon" id="ppl" title="עובדים">👥</button>'}<button class="icon" id="set">⚙</button></div></div><div id="pill">${pillHtml()}</div>${tbSecTabs('tickets')}</div>
    ${S.readonly ? `<div class="banner grey">הנתונים מ-<bdi dir="ltr">${esc(S.cacheAt)}</bdi>. אפשר לחפש, לפתוח טיקט, להעתיק ולשלוח ב-WhatsApp. שמירה — כשתחזור הרשת.<br><button id="retry">התחבר שוב</button></div>` : ''}
    <input id="q" class="search" type="search" placeholder="🔍  חיפוש: מספר, עיר, רחוב, ארונית…" value="${esc(S.query)}">
    <div class="chips">${CHIPS.map(([k, t]) =>
      `<button class="chip c-${k} ${S.chip === k ? 'on' : ''}" data-chip="${k}">${t} <b data-n="${k}"></b></button>`).join('')}</div>
    <div class="count" id="count"></div><div class="list" id="list"></div>
    ${S.readonly || isTech() ? '' : '<button class="fab" id="new">+</button>'}</div>`;
  $('#set').onclick = settings;
  $('#acc').onclick = accountsSheet;                // 1.72
  $('#duty').onclick = todayDutySheet;              // 1.62
  if ($('#ppl')) $('#ppl').onclick = () => renderPeople();
  tbHookTabs();                                     // 1.75
  $('#q').oninput = e => { S.query = e.target.value; S.limit = 60; clearTimeout(S.qT); S.qT = setTimeout(renderListBody, 150); };
  document.querySelectorAll('[data-chip]').forEach(b => b.onclick = () => { S.chip = S.chip === b.dataset.chip ? 'all' : b.dataset.chip; S.limit = 60; try { localStorage.setItem('tm_chip', S.chip); } catch {} renderList(); });
  if ($('#new')) $('#new').onclick = () => openCard(null);
  if ($('#retry')) $('#retry').onclick = () => { if (S.cloud.rt || S.session.rt) { S.cloud.rt = S.cloud.rt || S.session.rt; renderLoading('מתחבר...'); S.cloud.refresh().then(() => kv.get(cacheKey())).then(c => usableCache(c) ? quickStart(c) : enterOnline()).catch(e => e instanceof OfflineError ? (toast('עדיין אין חיבור'), renderList()) : renderLogin('הכניסה הקודמת הסתיימה — יש להתחבר מחדש.')); } else renderLogin('יש להתחבר מחדש.'); };
  renderListBody();
}
// 1.34 / 10.55: בהמתנה / בעבודה longer than N hours (admin's choice, default 48) since תאריך כניסה
function lateHours() {
  const x = (Array.isArray(S.req) ? S.req : []).find(v => String(v).startsWith('late:'));
  const h = x ? parseInt(String(x).slice(5), 10) : NaN;
  return h > 0 ? h : 48;
}
function isLate(r) {
  const st = stClass(r);
  if (st !== 'wait' && st !== 'work') return false;
  const d = parseDate(r.entry_date);
  return !!d && Date.now() - d.getTime() > lateHours() * 3600e3;
}
function filtered() {
  const today = nowText().slice(0, 10);
  let rows = [...S.recs.values()];
  const words = S.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length) rows = rows.filter(r => words.every(w => r._s.includes(w)));
  const isToday = r => (r.entry_date || '').startsWith(today);                     // 1.60: the closed ones too (at the bottom)
  const isClosed = r => stClass(r) === 'finish' && (r.close_date || '').startsWith(today);   // 1.60: closed today, opened whenever
  const n = {all: rows.length, finish: 0, wait: 0, work: 0, cont: 0, other: 0, today: 0, closed: 0, late: 0};      // numbers on the buttons
  for (const r of rows) { n[stClass(r)]++; if (isToday(r)) n.today++; if (isClosed(r)) n.closed++; if (isLate(r)) n.late++; }
  S.chipCounts = n;
  if (S.chip === 'today') rows = rows.filter(isToday);
  else if (S.chip === 'closed') rows = rows.filter(isClosed);
  else if (S.chip === 'late') rows = rows.filter(isLate);
  else if (S.chip !== 'all') rows = rows.filter(r => stClass(r) === S.chip);
  rows.sort((a, b) => b.id - a.id);
  if (S.chip === 'today') rows.sort((a, b) => (stClass(a) === 'finish') - (stClass(b) === 'finish'));   // stable: open first
  return rows;
}
function renderListBody() {
  const list = $('#list'); if (!list) return;
  const rows = filtered(), today = nowText().slice(0, 10);      // 1.27: opened today → orange card
  $('#count').textContent = `${rows.length} טיקטים` + (isTech() ? ' — רק הטיקטים שלך' : '');
  document.querySelectorAll('[data-n]').forEach(b => { b.textContent = (S.chipCounts || {})[b.dataset.n] ?? ''; });
  const open = {};
  for (const c of S.connections) if (c.conn !== S.conn && c.ticket_id != null) { const o = open[c.ticket_id] || (open[c.ticket_id] = {names: [], edit: false}); o.names.push(c.name || userName(c.user_id)); o.edit = o.edit || !!c.editing; }
  list.innerHTML = rows.slice(0, S.limit).map(r => {
    const st = stClass(r), o = open[r.id];
    const addr = [r.city, [r.street, r.house].filter(Boolean).join(' '), r.cabinet ? 'ארונית ' + r.cabinet : ''].filter(Boolean).join(' · ');
    const left = [r.fault, r.contractor].filter(Boolean).join(' · ');
    const rm = remState(r);           // 1.54: ⏰
    return `<button class="card st-${st}${!['finish', 'work', 'cont'].includes(st) && (r.entry_date || '').startsWith(today) ? ' today' : ''}${isLate(r) ? ' late' : ''}${rm && rm.due ? ' remdue' : ''} ${o ? (o.edit ? 'edit' : 'view') : ''}" data-id="${r.id}">
      <div class="row1"><span class="fdt f-${st}">${isLate(r) ? '<span class="latemark">⏱</span>' : ''}${esc(r.fdt)}${r.fault_geo || r.fault_place ? '<span class="pinmark" title="מקום התקלה שמור">📍</span>' : ''}${rm ? `<span class="remtag${rm.due ? ' due' : ''}">${esc(remLabel(rm))}</span>` : ''}</span><span class="badge b-${st}">${esc(stText(r))}</span></div>
      <div class="addr">${esc(addr) || '—'}</div>
      <div class="meta"><span>${esc(left)}</span><span dir="ltr">${esc(r.entry_date.slice(0, 5) + (r.entry_date.length > 10 ? r.entry_date.slice(10) : ''))}</span></div>
      ${o ? `<div class="who">${o.edit ? '✎ ' + esc(o.names.join(', ')) + ' עורך/ת את הטיקט כרגע' : '👁 ' + esc(o.names.join(', ')) + ' צופה בטיקט'}</div>` : ''}
    </button>`;
  }).join('') + (rows.length > S.limit ? `<button class="more" id="more">הצג עוד (${rows.length - S.limit})</button>` : '') +
    (!rows.length ? '<div class="loading">אין טיקטים להצגה</div>' : '');
  list.querySelectorAll('.card').forEach(b => {
    const id = +b.dataset.id;
    if (S.pick && S.pick.has(id)) b.classList.add('picked');
    b.onclick = () => { if (b._lp) { b._lp = false; return; } if (S.pick) togglePick(id); else openCard(id); };
    longPress(b, () => { if (S.pick) togglePick(id); else rowMenu(id); });
  });
  renderPickBar();
  if ($('#more')) $('#more').onclick = () => { S.limit += 100; renderListBody(); };
}

// ───────────── card ─────────────
function openCard(id, prefill) {
  const rec = id == null ? null : S.recs.get(id);
  const vals = rec ? Object.fromEntries(DB_COLS.map(c => [c, rec[c] || ''])) : Object.fromEntries(DB_COLS.map(c => [c, c === 'status' ? 'בהמתנה' : '']));   // 1.25: new = בהמתנה
  if (!rec && prefill) for (const c of COLS) if (!DUP_SKIP.has(c) && norm(prefill[c])) vals[c] = prefill[c];      // 1.40: «שכפל»
  S.card = {id, rec: rec ? {...rec} : null, before: vals, remote: null, deleted: false, dirty: false, extra: id == null};
  S.view = 'card';
  if ($('#pickbar')) $('#pickbar').remove();
  renderCard();
  track();
  guard();
}
// 1.44 / 10.75: a technician (role 'tech') sees only his tickets and changes only the closing fields
const TECH_EDIT = new Set(['status', 'close_type', 'infrastructure', 'close_date', 'solution', 'notes', 'fault_place', 'fault_geo', 'remind_at', 'remind_text', 'remind_by', 'remind_before', 'bezeq_order']);   // 1.52: + the place of the fault; 1.59: + מס' הזמנה בזק
const isTech = () => S.role === 'tech';
const canEdit = c => !S.readonly && !MISSING.has(c) && (!isTech() || TECH_EDIT.has(c));
// 1.76 (Edi): the full card looks like the closing screens — parts in white boxes, labels above, big fields;
// the same order as the table / desktop card, short values two in a row
const CARD_PARTS = [['🎫', 'טיקט', ['fdt', 'entry_date', 'sent_by', 'sent_group']],
  ['📍', 'כתובת', ['city', 'site', 'street', 'house', 'entrance', 'cabinet']],
  ['🔧', 'עבודה', ['work_type', 'contractor', 'escalation_date', 'fault', 'bezeq_order']],
  ['✅', 'סגירה', ['close_type', 'status', 'infrastructure', 'inspector', 'close_date', 'solution', 'notes']]];
const CARD_PAIR = new Set(['city', 'site', 'house', 'entrance', 'close_type', 'status', 'infrastructure', 'inspector']);
const cardParts = () => CARD_PARTS.map(([ic, t, cols]) =>
  `<div class="box cpart" data-part="${t}"><h3><span>${ic}</span>${t}</h3><div class="cgrid">${cols.map(fieldHtml).join('')}</div></div>`).join('');
function fieldHtml(c) {
  const v = S.card.before[c] ?? '';
  const ro = !canEdit(c) ? 'readonly' : '';
  const list = LOOKUP[c] || c === 'infrastructure' ? `list="dl-${c}"` : '';
  const ltr = DATE_COLS.has(c) || c === 'fdt' || c === 'house' || c === 'cabinet' ? 'ltr' : '';
  const input = MULTI.has(c) ? `<textarea data-c="${c}" data-big="${c}" readonly rows="2" placeholder="${S.readonly ? ' ' : 'לחץ לכתיבה…'}">${esc(v)}</textarea>`
    : `<input data-c="${c}" class="${ltr}" ${list} ${ro} value="${esc(v)}" ${DATE_COLS.has(c) ? `inputmode="numeric" placeholder="${DATE_ONLY.has(c) ? 'dd/mm/yyyy' : 'dd/mm/yyyy HH:MM'}"` : 'placeholder=" "'} autocomplete="off">`;
  const now = DATE_COLS.has(c) && canEdit(c) ? `<label class="cal" title="בחר תאריך">📅<input type="${DATE_ONLY.has(c) ? 'date' : 'datetime-local'}" data-pick="${c}" aria-label="${esc(LABEL[c])}"></label><button class="now" data-now="${c}">${DATE_ONLY.has(c) ? 'היום' : 'עכשיו'}</button>` : '';
  const fiber = c === 'solution' && canEdit(c) ? '<button class="fiberbtn" id="fiberbtn">✂ קרע סיב</button>'
    : c === 'site' ? '<button class="folderbtn" id="folderbtn" type="button">📁 תיקיית מתחם</button>'      // 1.39
    : c === 'contractor' || c === 'inspector' ? `<button class="contactbtn" data-contact="${c}" type="button">📞 פרטי קשר</button>`      // 1.41 / 1.42
    : c === 'street' ? '<span class="navbtns"><button class="wazebtn" id="wazebtn" type="button">Waze</button><button class="gmapsbtn" id="gmapsbtn" type="button">Maps</button></span>'     // 1.22 Waze, 1.26 Google Maps
    : c === 'cabinet' ? `<span class="navbtns"><button class="wazebtn" id="cabwaze" type="button">Waze לארונית</button>${S.readonly ? '' : '<button class="pinbtn" id="cabpin" type="button">📍 מיקום הארונית</button>'}</span>` : '';   // 1.52
  const req = reqFields(), vm = isTech() && !canEdit(c) ? '' : req.open.has(LABEL[c]) ? ' rq-open' : req.close.has(LABEL[c]) ? ' rq-close' : '';   // 1.44: a technician — only his fields   // 1.29: required fields
  return `<div class="f${DATE_COLS.has(c) ? ' dt' : ''}${CARD_PAIR.has(c) ? ' half' : ''}${vm}" id="f-${c}"><label>${esc(LABEL[c])}${fiber}</label>${input}${now}</div>`
    + (c === 'fault' ? placeHtml() : '');       // 1.69: the hint under ארונית → «🔁 כאן כבר עבדו» at the top
}
function placeHtml() {                  // 1.52: «מקום התקלה» — a short text + the point (GPS / link)
  const b = S.card.before, ro = !canEdit('fault_place') ? 'readonly' : '';
  const pin = canEdit('fault_geo') ? '<button class="pinbtn" id="fpin" type="button">📍 מיקום</button>' : '';
  return `<div class="f place" id="f-fault_place"><label>מקום התקלה<span class="navbtns"><button class="wazebtn" id="fwaze" type="button">Waze</button><button class="gmapsbtn" id="fmaps" type="button">Maps</button>${pin}</span></label>
    <input data-c="fault_place" ${ro} value="${esc(b.fault_place || '')}" placeholder="תיאור קצר (לא חובה) — ריתוך בארון 104-1, כבל קרוע…" autocomplete="off">
    <input type="hidden" data-c="fault_geo" value="${esc(b.fault_geo || '')}"><div class="geoline" id="fgeo"></div></div>`;
}
function datalists() {
  const out = [];
  for (const [c, kind] of Object.entries(LOOKUP)) {
    let vals;
    if (kind === 'site') vals = lookupValues('site', normCity(S.card.before.city));
    else if (kind === 'channel') vals = lookupValues('channel', norm(S.card.before.sent_by));
    else if (kind === 'inspector') vals = inspectorValues(S.card.before.sent_group);
    else vals = lookupValues(kind);
    out.push(`<datalist id="dl-${c}">${vals.map(v => `<option value="${esc(v)}">`).join('')}</datalist>`);
  }
  out.push(`<datalist id="dl-infrastructure">${cfgList('code').map(v => `<option value="${esc(v)}">`).join('')}</datalist>`);
  return out.join('');
}
// ───────────── 1.20: hints from the address book (1.21: also in an existing ticket + «חפש במאגר») ─────────────
function addrHook() {
  const box = document.createElement('div');
  box.id = 'addrbox'; box.className = 'addrbox hidden';
  const after = $('#f-cabinet'); if (!after) return;
  const find = document.createElement('button');
  find.id = 'addrfind'; find.className = 'btn addrfind'; find.type = 'button'; find.textContent = 'חפש במאגר הכתובות';
  after.after(find); find.after(box);
  let timer = null, seq = 0, mode = '', manual = false;
  const kick = m => { mode = m; manual = false; clearTimeout(timer); timer = setTimeout(run, 350); };
  find.onclick = e => {           // search with what the card holds now: ארונית first, otherwise רחוב + בית
    e.preventDefault(); const v = values();
    if (norm(v.cabinet).length >= 2) mode = 'cabinet';
    else if (norm(v.street).length >= 2) mode = 'address';
    else { toast('כדי לחפש במאגר מלא «ארונית» או «רחוב»'); return; }
    clearTimeout(timer); manual = true; run();
  };
  ['street', 'house'].forEach(c => inputOf(c) && inputOf(c).addEventListener('input', () => kick('address')));
  if (inputOf('cabinet')) inputOf('cabinet').addEventListener('input', () => kick('cabinet'));
  async function run() {
    if (!S.card || !document.body.contains(box)) return;      // the card was closed meanwhile
    const my = ++seq, v = values(), city = normCity(v.city);
    let args = null;
    if (mode === 'cabinet') { if (norm(v.cabinet).length >= 2) args = [city, '', '', norm(v.cabinet)]; }
    else if (norm(v.street).length >= 2) args = [city, norm(v.street), norm(v.house), ''];
    let rows = [];
    if (args) { try { rows = await S.cloud.addrSearch(...args); } catch { rows = []; } }
    if (my !== seq || !document.body.contains(box)) return;
    if (rows === null) { S.addrOff = true; box.remove(); find.remove(); return; }
    const seen = new Set(), items = [];
    for (const r of rows) { const k = [r.city, r.site, r.cabinet, r.street, r.house, r.entrance].join('|'); if (!seen.has(k)) { seen.add(k); items.push(r); } if (items.length >= 20) break; }
    const iso = x => `<bdi dir="ltr">${esc(x)}</bdi>`;
    const x = '<button class="addrx" id="addrx" type="button" aria-label="סגור">✕</button>';     // 1.23: close the hints
    box.innerHTML = items.length ? `<div class="addrhead">${x}מאגר הכתובות — ${items.length} התאמות · הקש למילוי</div>` + items.map((r, i) => {
      const addr = [r.street, r.house].filter(Boolean).join(' ') + (r.entrance ? ' כניסה ' + r.entrance : '');
      const low = [esc(r.city), r.site ? iso(r.site) : '', r.signal ? iso('Signal ' + r.signal) : '', r.drop_status ? 'דרופ: ' + esc(r.drop_status) : ''].filter(Boolean).join(' · ');
      return `<button class="addritem" data-i="${i}"><b>ארונית ${iso(r.cabinet || '—')} · ${esc(addr || '—')}</b><span>${low}</span></button>`;
    }).join('') : (manual ? `<div class="addrhead">${x}מאגר הכתובות — לא נמצאו התאמות</div>` : '');
    box.classList.toggle('hidden', !items.length && !manual);
    box.querySelectorAll('[data-i]').forEach(b => b.onclick = e => { e.preventDefault(); pick(items[+b.dataset.i]); });
    const xb = box.querySelector('#addrx');
    if (xb) xb.onclick = e => { e.preventDefault(); clearTimeout(timer); seq++; manual = false; box.classList.add('hidden'); box.innerHTML = ''; };
  }
  function pick(r) {          // עיר (only if empty), מתחם, רחוב, בית, כניסה, ארונית — Signal / דרופ are not written
    const set = (c, val) => { const el = inputOf(c); if (el && val) { el.value = val; onEdit(c); } };
    if (!norm(inputOf('city') && inputOf('city').value)) set('city', r.city);
    set('site', r.site); set('street', r.street); set('house', r.house); set('entrance', r.entrance); set('cabinet', r.cabinet);
    seq++; manual = false; box.classList.add('hidden'); box.innerHTML = '';
    toast('הכתובת מולאה מהמאגר');
  }
}
function renderCard() {
  const c = S.card, rec = c.rec, isNew = c.id == null;
  const title = isNew ? 'טיקט חדש' : 'טיקט ' + (rec.fdt || '');
  const sub = !isNew && rec._v > 1 && rec._ua ? `עדכון אחרון: <bdi dir="ltr">${esc(localTime(rec._ua))}</bdi> · ${esc(userName(rec._ub))}` : '';

  app().innerHTML = `<div class="screen">
    <div class="top"><div class="toprow"><div class="title"><button class="back" id="back">→</button><span>${esc(title)}</span></div>${isNew || isTech() ? '' : '<button class="icon" id="hist">🕘</button>'}</div>${sub ? `<div class="sub">${sub}</div>` : ''}</div>
    <div id="others"></div><div id="dupnew"></div><div id="remote"></div><div id="histbox"></div><div id="rembox"></div><div id="photobox"></div>
    ${S.readonly ? '<div class="banner grey">מצב לא מקוון — קריאה בלבד. אפשר להעתיק ולשלוח ב-WhatsApp.</div>' : ''}
    <div class="form v2">
      ${cardParts()}   <!-- 1.76: all the fields in 4 parts, same order as the table / desktop card (+ מקום התקלה) -->
      ${datalists()}
      ${!isNew && !S.readonly && !c.deleted && stClass(rec) !== 'finish' ? '<button class="btn closet" id="closet">✓ סגור תקלה</button>' : ''}
    </div>
    <div class="bottom"><button class="btn goback" id="back2" aria-label="חזרה">→ חזרה</button><button class="btn wa" id="wa">WhatsApp</button><button class="btn save" id="save" ${S.readonly ? 'disabled' : ''}>שמור</button></div></div>`;
  $('#back').onclick = closeCard;
  $('#back2').onclick = closeCard;
  if (!S.readonly && !S.addrOff && !isTech()) addrHook();     // 1.44: a technician does not change the address          // 1.21: new and existing tickets
  if ($('#hist')) $('#hist').onclick = () => showHistory(c.id);
  $('#wa').onclick = whatsapp;
  $('#save').onclick = save;
  if ($('#closet')) $('#closet').onclick = closeByTech;
  document.querySelectorAll('[data-c]').forEach(el => el.addEventListener('input', () => onEdit(el.dataset.c)));
  document.querySelectorAll('[data-big]').forEach(el => el.addEventListener('click', () => openTextEditor(el.dataset.big)));
  if (inputOf('fault')) inputOf('fault').addEventListener('change', faultChanged);
  if ($('#fiberbtn')) $('#fiberbtn').onclick = e => { e.preventDefault(); e.stopPropagation(); fiberForm(); };
  document.querySelectorAll('[data-contact]').forEach(b => b.onclick = e => { e.preventDefault(); e.stopPropagation();
    contactSheet(((inputOf(b.dataset.contact) || {}).value || '').trim(), LABEL[b.dataset.contact]); });
  if ($('#folderbtn')) $('#folderbtn').onclick = e => { e.preventDefault(); e.stopPropagation(); openSiteFolder(); };
  if ($('#wazebtn')) $('#wazebtn').onclick = e => { e.preventDefault(); e.stopPropagation(); openWaze(); };
  if ($('#gmapsbtn')) $('#gmapsbtn').onclick = e => { e.preventDefault(); e.stopPropagation(); openGmaps(); };
  placeHook();                                  // 1.52
  remBox();                                     // 1.54
  photoBox();                                   // 1.65
  document.querySelectorAll('[data-pick]').forEach(p => {
    const col = p.dataset.pick;
    const prime = () => { const d = parseDate(inputOf(col).value) || new Date(); p.value = toIso(d).slice(0, DATE_ONLY.has(col) ? 10 : 16); };
    p.addEventListener('pointerdown', prime);
    p.addEventListener('focus', prime);
    p.addEventListener('change', () => {          // native calendar + clock of the phone
      const m = p.value.match(/^(\d{4})-(\d\d)-(\d\d)(?:T(\d\d):(\d\d))?/);
      if (!m) return;
      inputOf(col).value = `${m[3]}/${m[2]}/${m[1]}` + (m[4] && !DATE_ONLY.has(col) ? ` ${m[4]}:${m[5]}` : '');
      onEdit(col);
    });
  });
  document.querySelectorAll('[data-now]').forEach(b => b.onclick = () => { const el = inputOf(b.dataset.now); el.value = DATE_ONLY.has(b.dataset.now) ? nowText().slice(0, 10) : nowText(); onEdit(b.dataset.now); });
  updateSave();
  renderOthersBar();
  window.scrollTo(0, 0);
}
const inputOf = c => document.querySelector(`[data-c="${c}"]`);
function values() { const v = {}; for (const c of DB_COLS) { const el = inputOf(c); v[c] = el ? norm(el.value) : (S.card.before[c] || ''); } return v; }
function changedCols(v) { return DB_COLS.filter(c => !MISSING.has(c) && norm(v[c]) !== norm(S.card.before[c])); }
// 1.25 / 10.39: תאריך סגירה → FINISH; otherwise קבלן מבצע + תאריך הקפצה → בעבודה, without them → בהמתנה.
// Only empty / בהמתנה / בעבודה switch; FINISH goes back only when תאריך סגירה is cleared; המשך טיפול stays. null = leave.
function autoStatus(status, contractor, bump, close, closing) {
  const st = norm(status), cat = st ? stClass({status: st, close_date: ''}) : '';
  if (parseDate(close)) return cat !== 'finish' ? 'FINISH' : null;
  if (cat === 'finish' && !(closing && !norm(close))) return null;
  if (!['', 'wait', 'work', 'finish'].includes(cat)) return null;
  const want = norm(contractor) && parseDate(bump) ? 'בעבודה' : 'בהמתנה';
  if ((cat === 'work' && want === 'בעבודה') || (cat === 'wait' && want === 'בהמתנה')) return null;
  return want;
}
function onEdit(col) {
  const c = S.card;
  if (col === 'city') { const dl = $('#dl-site'); if (dl) dl.innerHTML = lookupValues('site', normCity(inputOf('city').value)).map(v => `<option value="${esc(v)}">`).join(''); }
  if (col === 'sent_by') { const dl = $('#dl-sent_group'); if (dl) dl.innerHTML = lookupValues('channel', norm(inputOf('sent_by').value)).map(v => `<option value="${esc(v)}">`).join(''); }
  if (col === 'sent_by' || col === 'sent_group') { const dl = $('#dl-inspector'); if (dl && inputOf('sent_group')) dl.innerHTML = inspectorValues(inputOf('sent_group').value).map(v => `<option value="${esc(v)}">`).join(''); }
  if (isTech() && (col === 'status' || col === 'close_date') && c.id != null && !S.readonly) {   // 1.73: FINISH only via «סגור תקלה»
    const v0 = values(), wantFin = col === 'status' ? stClass({status: v0.status, close_date: ''}) === 'finish' : !!parseDate(v0.close_date);
    if (wantFin && stClass(c.before) !== 'finish') {
      inputOf('status').value = c.before.status || ''; if (inputOf('close_date')) inputOf('close_date').value = c.before.close_date || '';
      toast('לסגירה — «✓ סגור תקלה» (תמונה + מיקום)', 3500); updateSave(); closeByTech(); return;
    }
  }
  if (col === 'status') {                 // a closed status fills the close date (if empty)
    const st = stClass({status: inputOf('status').value, close_date: ''});
    const cd = inputOf('close_date');
    if (st === 'finish' && cd && !norm(cd.value)) { cd.value = nowText(); toast('תאריך סגירה מולא: ' + cd.value); }
    else if (st !== 'finish' && cd && norm(cd.value) && canEdit('close_date')) { cd.value = ''; toast('הטיקט נפתח מחדש — תאריך הסגירה נמחק'); }   // 1.71
  }
  if (DATE_COLS.has(col)) { const el = inputOf(col); el.classList.toggle('bad', !!norm(el.value) && !parseDate(el.value)); }
  if ((col === 'contractor' || col === 'escalation_date' || col === 'close_date') && !S.readonly) {   // 1.24–1.25 / 10.38–10.39
    const st = inputOf('status'), v = values();
    let want = st && autoStatus(v.status, v.contractor, v.escalation_date, v.close_date, col === 'close_date');
    if (want && want !== norm(st.value)) { st.value = want; toast('סטטוס: ' + want); }
  }
  if (col === 'fdt') {
    const el = inputOf('fdt'); el.classList.toggle('bad', isDupFdt(el.value));
    if (c.id == null) { clearTimeout(c.draftT); c.draftT = setTimeout(() => { if (S.card === c) { track(); renderDupBar(); } }, 600); }   // 1.63
  }
  updateSave();
  const dirty = changedCols(values()).length > 0;
  if (dirty !== c.dirty) { c.dirty = dirty; track(); renderOthersBar(); }
}
// ───────────── 1.66 / 11.45: the technician closes a fault in 3 steps — on the spot (live GPS only) ─────────────
const WZ_ADDR = [['city', 'עיר'], ['street', 'רחוב'], ['house', 'בית'], ['entrance', 'כניסה'], ['site', 'מתחם'], ['cabinet', 'ארונית']];
const WZ_FAR = 300;                       // m — farther from the saved cabinet → a warning (not a stop)
const WZ_STEPS = ['טיקט וכתובת', 'עבודה', 'סגירה'];   // 1.74
const WZ_STATUS = ['FINISH', 'המשך טיפול'];
function distM(a, b) {                   // metres between two [lat, lng]
  if (!a || !b) return null;
  const R = 6371000, r = x => x * Math.PI / 180, dLa = r(b[0] - a[0]), dLo = r(b[1] - a[1]);
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(r(a[0])) * Math.cos(r(b[0])) * Math.sin(dLo / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)));
}
const mText = m => m == null ? '' : m >= 1000 ? (m / 1000).toFixed(1) + ' ק״מ' : m + ' מ׳';
function wzCode(W) {                      // קוד תקלה — as the table does it: by the fault (and the cable of a קרע סיב)
  const fault = norm(W.v.fault), byCable = fiberCode(fault, W.v.solution);
  if (byCable) return byCable;
  const opts = faultCodes(fault), cur = norm(W.v.infrastructure);
  return cur || opts[0] || '';
}
function wzSavedCab(W) {                  // [lat, lng] of the cabinet saved for everybody (by the address in step 1)
  const key = resolveCab(W.v.site, W.v.cabinet), r = key && S.cabs ? S.cabs.get(key) : null;
  return r ? parseGeo(r.geo) : null;
}
function wzFixes(W) {                     // the address fields the technician corrected: [[label, was, now]]
  return WZ_ADDR.filter(([c]) => norm(W.v[c]) !== norm(W.before[c])).map(([c, l]) => [l, norm(W.before[c]), norm(W.v[c])]);
}
// 1.67: the closing message of the technician — a fixed template (as Alex sends it), not the admin's V fields;
// no קוד תקלה (HP 30…) — not for everybody; a corrected address field shows what it was
const WZ_MSG = [['site', 'מתחם'], ['city', 'עיר'], ['street', 'רחוב'], ['house', 'בית'], ['entrance', 'כניסה'], ['cabinet', 'ארונית'],
  ['work_type', 'סוג העבודה'], ['fault', 'זיהוי תקלה'], ['bezeq_order', "מס' הזמנה בזק"], ['close_type', 'סוג סגירת התקלה'], ['solution', 'פתרון']];
const WZ_MSG_OPT = new Set(['entrance']);          // only when filled
function wzMessage(W, v) {
  const lines = [], fix = new Set(WZ_ADDR.map(([k]) => k).filter(k => norm(W.v[k]) !== norm(W.before[k])));
  const ltr = x => x && !/[\u0590-\u05ff]/.test(x) ? '\u2066' + x + '\u2069' : x;
  if (norm(v.fdt)) lines.push(`*מס' טיקט: ${norm(v.fdt)}*`, '\u200f━━━━━━━━━━━━');
  for (const [c, l] of WZ_MSG) {
    if (c === 'bezeq_order' && MISSING.has(c)) continue;
    const parts = String(v[c] || '').split('\n').map(x => x.trim()).filter(Boolean);
    if (fix.has(c)) {
      lines.push(`*${l}:* ${ltr(parts[0] || '—')} _(תוקן בשטח, היה: ${ltr(norm(W.before[c])) || '—'})_`);
      continue;
    }
    if (!parts.length && WZ_MSG_OPT.has(c)) continue;
    lines.push(parts.length ? `*${l}:* ${ltr(parts[0])}` : `*${l}:*`, ...parts.slice(1).map(x => '\u200f' + x));
  }
  if (norm(W.v.status) !== 'FINISH') lines.push(`*סטטוס:* ${norm(W.v.status)}`);
  return lines.join('\n');
}
async function wzOldPhotos(W) {          // the photos the ticket had before the closing — they go to the group too
  const out = [];
  for (const r of (W.hadRows || []).slice(0, 10)) {
    try { const b = await S.cloud.photoBlob(r.path); out.push(new File([b], String(r.path).split('/').pop() || 'photo.jpg', {type: b.type || 'image/jpeg'})); } catch {}
  }
  return out;
}
// 1.74 (Edi): the closing for everybody — 3 screens by the parts of the card (טיקט + כתובת → עבודה → סגירה), then
// «התקלה נסגרה» with «שלח סגירה ב-WhatsApp». A technician changes only what he could (TECH_EDIT; the address — marked
// «תוקן»), and he still must give the GPS of the cabinet, of the fault and a photo. The full card stays for viewing.
const WZ_PARTS = [
  [['🎫', 'טיקט', ['fdt', 'entry_date', 'sent_by', 'sent_group']], ['📍', 'כתובת', ['site', 'city', 'street', 'house', 'entrance', 'cabinet']]],
  [['🔧', 'עבודה', ['work_type', 'fault', 'contractor', 'escalation_date', 'bezeq_order', 'fault_place']]],
  [['✅', 'סגירה', ['close_type', 'status', 'infrastructure', 'inspector', 'close_date', 'solution', 'notes']]]];
const WZ_PAIR = new Set(['city', 'street', 'house', 'entrance', 'close_type', 'status', 'infrastructure', 'inspector']);   // two in a row (short values)
const WZ_FIN_REQ = ['close_type', 'infrastructure', 'close_date', 'solution'];
const wzAddrKey = new Set(WZ_ADDR.map(([k]) => k));
function wzEditable(W, c) {
  if (MISSING.has(c) || S.readonly) return false;
  return W.tech ? (wzAddrKey.has(c) || TECH_EDIT.has(c)) : canEdit(c);
}
function wzReq(W, c) {                     // is this field missing (red)
  const fin = norm(W.v.status) === 'FINISH';
  if (c === 'status') return !norm(W.v.status);
  if (c === 'cabinet') return W.tech && !norm(W.v.cabinet);
  if (c === 'fdt') return !norm(W.v.fdt);
  if (!fin || !WZ_FIN_REQ.includes(c)) return false;
  if (c === 'infrastructure') return !norm(wzCode(W));
  if (c === 'close_date') return !parseDate(W.v.close_date);
  return !norm(W.v[c]);
}
function wzOk(W, step) {
  const fields = WZ_PARTS[step - 1].flatMap(p => p[2]);
  if (fields.some(c => wzReq(W, c))) return false;
  if (W.tech && step === 1) return !!W.cab;
  if (W.tech && step === 2) return !!(W.fault && (!W.photoReq || W.files.length + W.had > 0));
  return true;
}
async function closeByTech() {            // 1.44 → 1.66 → 1.74: the closing in 3 screens (everybody)
  const c = S.card; if (!c || c.id == null || S.readonly) return;
  const v = values();
  let had = 0, hadRows = [];
  if (S.photosOk === true) { try { hadRows = await S.cloud.photos(c.id); had = hadRows.length; } catch {} }
  const tech = isTech();
  const W = {id: c.id, step: 1, before: Object.assign({}, v), v: Object.assign({}, v), tech, cab: null, fault: null, files: [], geos: [],
    had, hadRows, photoReq: tech && S.photosOk === true, busy: false, done: false};
  if (stClass({status: v.status, close_date: ''}) !== 'finish' && (!tech || WZ_STATUS.includes('FINISH'))) W.v.status = 'FINISH';
  if (!parseDate(W.v.close_date)) W.v.close_date = nowText();
  W.v.infrastructure = wzCode(W);
  S.wiz = W;
  document.body.classList.add('wizon');
  wzRender();
}
function wzClose() { const el = $('#wiz'); if (el) el.remove(); S.wiz = null; document.body.classList.remove('wizon'); }
function wzField(W, c) {
  const ed = wzEditable(W, c), val = W.v[c] ?? '', req = wzReq(W, c);
  const ch = W.tech && wzAddrKey.has(c) && norm(val) !== norm(W.before[c]);
  const ltr = DATE_COLS.has(c) || ['fdt', 'house', 'cabinet', 'site', 'close_type', 'status', 'infrastructure'].includes(c) && !/[֐-׿]/.test(val) ? ' ltr' : '';
  const ro = ed ? '' : ' readonly';
  let input;
  if (c === 'status' && ed) {
    const opts = W.tech ? WZ_STATUS : statusValues();
    input = `<select data-w="${c}">${(opts.includes(val) || !val ? opts : [val, ...opts]).map(x => `<option${x === val ? ' selected' : ''}>${esc(x)}</option>`).join('')}</select>`;
  } else if (c === 'close_type' && ed && lookupValues('close_type').length) {
    const opts = lookupValues('close_type');
    input = `<select data-w="${c}"><option value="">— בחר —</option>${(val && !opts.includes(val) ? [val, ...opts] : opts).map(x => `<option${x === val ? ' selected' : ''}>${esc(x)}</option>`).join('')}</select>`;
  } else if (MULTI.has(c)) {
    input = `<textarea data-w="${c}" class="wz-ta"${ro} placeholder="${ed ? 'לחץ לכתיבה…' : ''}">${esc(val)}</textarea>`;
  } else {
    const list = ed && (LOOKUP[c] || c === 'infrastructure') ? ` list="dl-${c}"` : '';
    const v2 = c === 'infrastructure' ? wzCode(W) : val;
    const ph = c === 'fault_place' ? 'תיאור קצר (לא חובה) — ריתוך בארון 104…' : DATE_COLS.has(c) ? (DATE_ONLY.has(c) ? 'dd/mm/yyyy' : 'dd/mm/yyyy HH:MM') : '';
    input = `<input data-w="${c}" class="${ltr.trim()}" value="${esc(v2)}"${list}${ro} autocomplete="off"${DATE_COLS.has(c) ? ' inputmode="numeric"' : ''} placeholder="${esc(ph)}">`;
  }
  const btn = (id, html, cls = '') => `<button class="wz-ib ${cls}" type="button" data-b="${id}">${html}</button>`;
  const extra = c === 'site' ? btn('folder', '📁') : c === 'cabinet' ? btn('waze', 'Waze', 'waze') : c === 'contractor' || c === 'inspector' ? btn('call-' + c, '📞')
    : c === 'close_date' && ed ? btn('now', 'עכשיו', 'txt') : c === 'fault_place' && W.fault ? '' : '';
  const was = ch ? `<div class="wz-was">תוקן · היה: <s>${esc(W.before[c] || '—')}</s></div>` : '';
  return `<div class="wz-f${req ? ' req' : ''}${ch ? ' chg' : ''}${ed ? '' : ' ro'}${WZ_PAIR.has(c) ? ' half' : ''}" data-f="${c}"><label>${esc(c === 'fault_place' ? 'מקום התקלה' : LABEL[c])}${req || (c === 'cabinet' && W.tech) || (WZ_FIN_REQ.includes(c) && norm(W.v.status) === 'FINISH') || c === 'status' ? ' <i class="st">*</i>' : ''}${c === 'infrastructure' && ed ? ' <span class="wz-auto">אוטומטי</span>' : ''}</label>
    <div class="wz-row">${input}${extra}</div>${was}${c === 'solution' && ed ? '<button class="wz-chip" type="button" data-b="fiber">✂ קרע סיב…</button>' : ''}</div>`;
}
function wzGps(kind, g, title, help) {
  return `<div class="wz-gps${g ? ' ok' : ''}"><div><b>${g ? '✓ נשמר' : 'עוד לא נשמר'}</b><small>${g
    ? `${g.src === 'photo' ? '📷 מהתמונה · ' : ''}<bdi dir="ltr">${esc(g.geo)}</bdi>${g.acc ? ` · ±${g.acc} מ׳` : ''} · ${esc(g.at.slice(11))}${g.dist != null ? ' · ' + mText(g.dist) + ' מהארונית' : ''}`
    : esc(help)}</small></div><button class="btn b" data-gps="${kind}" type="button">${g ? '📍 שוב' : '📍 ' + esc(title)}</button></div>`;
}
function wzRender() {
  const W = S.wiz; if (!W) return;
  let el = $('#wiz');
  if (!el) { el = document.createElement('div'); el.id = 'wiz'; document.body.appendChild(el); }
  const r = W.before, st = W.step;
  const steps = `<div class="wz-steps">${WZ_STEPS.map((t, i) => { const n = i + 1, d = W.done || n < st;
    return `<div class="${d ? 'done' : n === st ? 'on' : ''}"><i></i>${d ? '✓ ' : ''}${n}. ${t}</div>`; }).join('')}</div>`;
  const top = `<div class="wz-top"><h1><span>סגירת תקלה · ${esc(r.fdt)}</span><button class="wz-x" id="wzx" type="button">✕</button></h1>
      <div class="wz-sub">${esc([W.v.city, [W.v.street, W.v.house].filter(Boolean).join(' ')].filter(Boolean).join(', '))}${W.v.contractor ? ' · ' + esc(W.v.contractor) : ''}</div>${steps}</div>`;
  if (W.done) {                            // «התקלה נסגרה» + WhatsApp
    const fin = norm(W.v.status) === 'FINISH';
    el.innerHTML = `${top}<div class="wz-body"><div class="wz-done"><div class="ok">✓</div><h2>${fin ? 'התקלה נסגרה' : 'נשמר'}</h2>
      <p>${fin ? `הטיקט נשמר בסטטוס FINISH<br><bdi dir="ltr">${esc(W.v.close_date)}</bdi>` : 'סטטוס: ' + esc(W.v.status)}</p>
      <button class="btn wz-wa" id="wzwa" type="button">✆ שלח סגירה ב-WhatsApp</button>
      ${W.group ? `<div class="wz-grp">לקבוצה: ${esc(W.group)}</div>` : ''}
      <div class="wz-prev">${esc(W.msg).replace(/\*/g, '').replace(/\n/g, '<br>')}${W.nFiles ? `<br>📷 ${W.nFiles} תמונות` : ''}</div></div></div>
      <div class="wz-bar"><button class="btn wz-fin" id="wzend" type="button">סיום</button></div>`;
    $('#wzx').onclick = $('#wzend').onclick = () => { wzClose(); renderList(); };
    $('#wzwa').onclick = () => whatsapp(W.msg, fin ? 'נסגר ✓ — שלח לקבוצה' : 'נשמר — שלח לקבוצה', W.v.sent_group, W.id,
      {files: W.waFiles || [], kept: true, note: W.tech ? 'הודעת סגירה של טכנאי — בלי קוד תקלה. התמונות מצורפות.' : undefined});
    return;
  }
  let body = '';
  for (const [ic, title, cols] of WZ_PARTS[st - 1]) {
    body += `<div class="wz-card"><h3>${ic} ${title}</h3><div class="wz-grid">${cols.map(c => wzField(W, c)).join('')}</div></div>`;
  }
  if (st === 1 && W.tech) {
    const saved = wzSavedCab(W);
    body += `<div class="wz-card${W.cab ? '' : ' need'}"><h3>📌 מיקום הארונית (GPS) *</h3>
      ${wzGps('cab', W.cab, 'אני ליד הארונית', 'עמוד ליד הארונית ולחץ — המיקום נלקח מה-GPS של הטלפון עכשיו')}
      ${W.cab && W.cab.dist != null && W.cab.dist > WZ_FAR ? `<div class="wz-warn">⚠ אתה ${mText(W.cab.dist)} מהמיקום השמור של הארונית. בדוק שאתה ליד הארונית הנכונה.</div>` : ''}
      ${!saved && W.cab ? '<div class="wz-note">אין עדיין מיקום שמור לארונית — המיקום הזה יישמר לכולם.</div>' : ''}</div>`;
  }
  if (st === 2) {
    const n = W.files.length + W.had;
    body += `<div class="wz-card${W.photoReq && !n ? ' need' : ''}"><h3>📷 תמונות${W.photoReq ? ' * <span class="wz-small">(לפחות אחת)</span>' : ''}</h3>
      <div class="wz-photos">${W.files.map((f, i) => `<span class="wz-ph"><img src="${URL.createObjectURL(f)}" alt=""><button data-x="${i}" type="button">✕</button></span>`).join('')}
        <label class="wz-ph add">＋<small>הוסף</small><input type="file" id="wzadd" accept="image/*" multiple hidden></label></div>
      ${W.had ? `<div class="wz-note">כבר שמורות בטיקט: ${W.had}</div>` : ''}<div class="wz-note">📍 המיקום של התמונה ממלא את מקום התקלה</div></div>`;
    if (W.tech || W.fault) body += `<div class="wz-card${W.tech && !W.fault ? ' need' : ''}"><h3>📍 איפה בדיוק הייתה התקלה (GPS)${W.tech ? ' *' : ''}</h3>
      ${wzGps('fault', W.fault, 'אני במקום התקלה', 'עמוד במקום התקלה ולחץ — המיקום נלקח מה-GPS של הטלפון עכשיו')}</div>`;
  }
  const ok = wzOk(W, st), last = st === 3;
  el.innerHTML = `${top}<div class="wz-body" id="wzbody">${body}</div>
    <div class="wz-bar"><button class="btn wz-back" id="wzback" type="button">→ חזרה</button>
      <button class="btn ${last ? 'wz-close' : 'wz-next'}${ok && !W.busy ? '' : ' dis'}" id="wznext" type="button">${W.busy ? 'שומר…' : last ? '✓ סגירה' : 'הבא ←'}</button></div>`;
  wzHook();
}
function wzHook() {
  const W = S.wiz, el = $('#wiz');
  const soft = () => { const next = $('#wznext'); if (next) next.classList.toggle('dis', !wzOk(W, W.step) || W.busy); };
  el.querySelectorAll('[data-w]').forEach(i => {
    const c = i.dataset.w, ev = i.tagName === 'SELECT' ? 'onchange' : 'oninput';
    i[ev] = () => {
      W.v[c] = i.value;
      if (c === 'fault' || c === 'solution') { if (c === 'fault') W.v.infrastructure = ''; W.v.infrastructure = wzCode(W); }
      if (W.tech && ['site', 'cabinet'].includes(c) && W.cab) { const sv = wzSavedCab(W); W.cab.dist = sv ? distM(parseGeo(W.cab.geo), sv) : null; }
      if (i.tagName === 'SELECT') return wzRender();
      const f = i.closest('.wz-f'), ch = W.tech && wzAddrKey.has(c) && norm(i.value) !== norm(W.before[c]);
      f.classList.toggle('req', wzReq(W, c)); f.classList.toggle('chg', ch);
      let w = f.querySelector('.wz-was');
      if (ch && !w) { w = document.createElement('div'); w.className = 'wz-was'; f.appendChild(w); }
      if (w) { if (ch) w.innerHTML = `תוקן · היה: <s>${esc(W.before[c] || '—')}</s>`; else w.remove(); }
      const code = el.querySelector('[data-w="infrastructure"]'); if (code && c !== 'infrastructure') code.value = wzCode(W);
      soft();
    };
  });
  el.querySelectorAll('[data-b]').forEach(b => b.onclick = e => {
    e.preventDefault();
    const k = b.dataset.b;
    if (k === 'now') { W.v.close_date = nowText(); return wzRender(); }
    if (k === 'folder') { if (inputOf('site')) inputOf('site').value = W.v.site; if (inputOf('city')) inputOf('city').value = W.v.city; return openSiteFolder(); }
    if (k === 'waze') { const url = wazeUrl(W.v); return url ? window.open(url, '_blank') : toast('אין כתובת: מלא «רחוב»'); }
    if (k.startsWith('call-')) { const c = k.slice(5); return contactSheet(norm(W.v[c]), LABEL[c]); }
    if (k === 'fiber') return fiberForm(W.v.solution, t => { W.v.solution = t; W.v.infrastructure = wzCode(W); wzRender(); });
  });
  el.querySelectorAll('[data-gps]').forEach(b => b.onclick = async () => {
    b.disabled = true; b.textContent = 'מאתר…';
    try {
      const g = await myPlace(), p = [g[0], g[1]], at = nowText(), kind = b.dataset.gps;
      const cabP = kind === 'cab' ? wzSavedCab(W) : (W.cab ? parseGeo(W.cab.geo) : wzSavedCab(W));
      const far = placeFar(p, cabP);                                     // 1.73: not from home
      if (far) { wzRender(); return info(kind === 'cab' ? 'מיקום הארונית' : 'מקום התקלה', farText(far)); }
      W[kind] = {geo: geoText(p), acc: g[2], at, dist: cabP ? distM(p, cabP) : null};
      if (g[2] > 100) toast(`הדיוק נמוך (±${g[2]} מ׳) — אם אפשר, צא החוצה ונסה שוב`, 5000);
    } catch (e) { info('מיקום', e.message + (W.tech ? '\n\nהמיקום נלקח רק מה-GPS של הטלפון — בלי זה אי אפשר לסגור את התקלה.' : '')); }
    wzRender();
  });
  const add = $('#wzadd'); if (add) add.onchange = async e => {
    const fs = [...(e.target.files || [])]; e.target.value = ''; if (!fs.length) return;
    toast('מכין תמונות…');
    for (const f of fs) {
      const g = await photoGeo(f);                                       // 1.73: the place at the moment of the photo
      W.files.push(await shrinkImage(f, 1600, 0.72)); W.geos.push(g);
      if (g && !W.fault && (g.acc == null || g.acc <= 100)) {
        const p = parseGeo(g.geo), ref = W.cab ? parseGeo(W.cab.geo) : wzSavedCab(W), far = placeFar(p, ref);
        if (far) toast(farText(far), 6000);
        else { W.fault = {geo: g.geo, acc: g.acc == null ? 0 : g.acc, at: g.at, dist: ref ? distM(p, ref) : null, src: 'photo'}; toast('📍 מקום התקלה נלקח מהתמונה', 3000); }
      }
    }
    wzRender();
  };
  el.querySelectorAll('[data-x]').forEach(b => b.onclick = () => { W.files.splice(+b.dataset.x, 1); W.geos.splice(+b.dataset.x, 1); wzRender(); });
  const leave = async () => { if (await ask('סגירת תקלה', 'לצאת? מה שמילאת כאן לא יישמר.', 'צא', 'המשך למלא')) wzClose(); };
  $('#wzx').onclick = leave;
  $('#wzback').onclick = () => { if (W.step === 1) return leave(); $('#toast').classList.add('hidden'); W.step--; wzRender(); };
  $('#wznext').onclick = async () => {
    if (W.busy) return;
    if (!wzOk(W, W.step)) {                // what is missing — the red ones
      el.querySelectorAll('.need, .req').forEach(x => { x.classList.add('shake'); setTimeout(() => x.classList.remove('shake'), 500); });
      const first = el.querySelector('.need, .req'); if (first) first.scrollIntoView({block: 'center', behavior: 'smooth'});
      return toast('יש למלא את השדות המסומנים באדום', 3000);
    }
    $('#toast').classList.add('hidden');   // the «fill the red ones» note belongs to the screen that is left
    if (W.step < 3) { W.step++; wzRender(); $('#wzbody').scrollTop = 0; return; }
    await wzSubmit();
  };
}
function wzResult(W) {                    // → {after (all the columns), changed, check (close_check JSON), cab (to save) }
  const c = S.card, after = Object.assign({}, c.before, W.v), fin = norm(W.v.status) === 'FINISH';
  for (const k of DB_COLS) after[k] = norm(after[k]);
  for (const k of DB_COLS) if (!wzEditable(W, k) && !['infrastructure', 'fault_geo', 'close_check'].includes(k)) after[k] = norm(c.before[k]);
  after.infrastructure = wzEditable(W, 'infrastructure') ? norm(wzCode(W)) : norm(c.before.infrastructure);
  if (!fin && W.tech) after.close_date = norm(c.before.close_date);
  if (W.fault) after.fault_geo = W.fault.geo;
  const check = W.tech ? {by: myName(), at: nowText(), status: after.status, cab: W.cab, fault: W.fault, fixes: wzFixes(W), photos: W.files.length + W.had} : null;
  if (check && !MISSING.has('close_check')) after.close_check = JSON.stringify(check);
  const changed = DB_COLS.filter(x => !MISSING.has(x) && norm(after[x]) !== norm(c.before[x]));
  const key = resolveCab(W.v.site, W.v.cabinet), site = norm(W.v.site), cabinet = norm(W.v.cabinet);
  const cab = W.cab && key && site && cabinet && !wzSavedCab(W) && S.cabOk !== false ? {key, site, cabinet, geo: W.cab.geo, link: ''} : null;
  return {after, changed, check, cab};
}
async function wzSubmit() {
  const W = S.wiz, c = S.card; if (!W || !c) return;
  if (norm(W.v.fdt) !== norm(c.before.fdt) && isDupFdt(W.v.fdt)) return info('טיקט קיים', "מס' טיקט FDT כבר קיים בטיקט אחר.");
  const bad = DB_COLS.filter(x => DATE_COLS.has(x) && wzEditable(W, x) && norm(W.v[x]) && !parseDate(W.v[x]));
  if (bad.length) return info('תאריך שגוי', 'תאריך לא תקין: ' + bad.map(x => LABEL[x] || x).join(', ') + '\nהפורמט: dd/mm/yyyy או dd/mm/yyyy HH:MM');
  W.busy = true; wzRender();
  const {after, changed, cab} = wzResult(W);
  const msg = W.tech ? wzMessage(W, after) : message(after), id = c.id, files = W.files.slice(), geos = W.geos.slice();
  try {
    if (changed.length) {
      const res = await saveChanges(c, after, changed);
      if (!res) { W.busy = false; return wzRender(); }
    }
    c.dirty = false;
    if (cab) { try { const row = await S.cloud.saveCab(cab); S.cabs = S.cabs || new Map(); S.cabs.set(cab.key, row); } catch {} }
    if (files.length) { try { await uploadPhotos(id, files, geos); } catch (e) { toast('התמונות לא נשמרו בטיקט: ' + (e.message || e), 5000); } }
  } catch (e) {
    W.busy = false;
    if (e instanceof OfflineError) {      // no internet on the spot: kept on the phone, sent when the connection is back
      await pendingAdd({id, version: c.rec._v, body: recToDb(after, changed), cab, files: await Promise.all(files.map(blobToData)), geos, fdt: after.fdt});
      wzClose(); closeCard();
      info('אין חיבור', `הסגירה של טיקט ${after.fdt} נשמרה בטלפון ותישלח לבד כשיחזור האינטרנט (המיקום והשעה — מהמקום).\nאת ההודעה ל-WhatsApp שלח כשיש קליטה.`);
      return;
    }
    wzRender();
    if (e instanceof DupError) return info('טיקט קיים', "מס' טיקט FDT כבר קיים בשרת.");
    if (e && e.deleted) return info('סגירה', 'הטיקט נמחק על ידי משתמש אחר.');
    if (e instanceof AuthError) return sessionEnded();
    return info('השמירה נכשלה', errText(e));
  }
  W.busy = false; W.done = true; W.msg = msg; W.group = groupTitle(after.sent_group || '') || after.sent_group;
  W.waFiles = [...await wzOldPhotos(W), ...files]; W.nFiles = W.waFiles.length;
  wzRender();
}
// offline closings — localStorage, sent again on «online» / at the start
const PENDING_KEY = 'tm_pending_close';
const blobToData = b => new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(b); });
const dataToBlob = d => fetch(d).then(r => r.blob());
function pendingList() { try { return JSON.parse(localStorage.getItem(PENDING_KEY) || '[]'); } catch { return []; } }
function pendingSave(l) { try { localStorage.setItem(PENDING_KEY, JSON.stringify(l)); } catch { toast('אין מקום בטלפון לשמור את הסגירה', 5000); } }
async function pendingAdd(x) { const l = pendingList().filter(p => p.id !== x.id); l.push(x); pendingSave(l); }
async function pendingFlush() {
  if (pendingFlush.busy || S.readonly || !S.cloud || !navigator.onLine) return 0;
  const l = pendingList(); if (!l.length) return 0;
  pendingFlush.busy = true; let sent = 0;
  try {
    for (const p of l) {
      try {
        const cur = await S.cloud.getTicket(p.id);
        if (cur) {
          let row = await S.cloud.updateTicket(p.id, +cur.version, p.body);
          if (!row) { const again = await S.cloud.getTicket(p.id); row = again ? await S.cloud.updateTicket(p.id, +again.version, p.body) : null; }
          if (row) applyRow(row);
          if (p.cab) { try { await S.cloud.saveCab(p.cab); } catch {} }
          if (p.files && p.files.length && S.photosOk !== false) await uploadPhotos(p.id, await Promise.all(p.files.map(dataToBlob)), p.geos || []);
        }
        pendingSave(pendingList().filter(x => x.id !== p.id)); sent++;
        toast(`הסגירה של טיקט ${p.fdt} נשלחה`, 4000);
      } catch (e) { if (e instanceof OfflineError) break; }
    }
  } finally { pendingFlush.busy = false; }
  if (sent) renderList();
  return sent;
}
window.addEventListener('online', () => setTimeout(pendingFlush, 1500));
function updateSave() {
  markClosing();
  const v = values(), ch = new Set(changedCols(v));
  for (const c of COLS) { const f = $('#f-' + c); if (f) f.classList.toggle('changed', ch.has(c)); }
  const fp = $('#f-fault_place'); if (fp) fp.classList.toggle('changed', ch.has('fault_place') || ch.has('fault_geo'));   // 1.52
  const b = $('#save');
  if (b) { b.disabled = S.readonly || S.card.deleted || ch.size === 0; b.textContent = ch.size ? `שמור (${ch.size})` : 'שמור'; }
}
function isDupFdt(v) {
  const k = norm(v).toLowerCase(), own = S.card.rec ? S.card.rec.fdt.toLowerCase() : null;
  if (!k || k === own) return false;
  for (const r of S.recs.values()) if (r.fdt.toLowerCase() === k) return true;
  return false;
}
function setBanner(el, html) {      // a message above the fields must not move the field being typed in
  if (!el || el.innerHTML === html) return;
  const f = document.activeElement, keep = f && f !== document.body && el.parentNode && !el.contains(f);
  const y0 = keep ? f.getBoundingClientRect().top : 0;
  el.innerHTML = html;
  if (keep) { const d = f.getBoundingClientRect().top - y0; if (Math.abs(d) > 1) window.scrollBy(0, d); }
}
function renderOthersBar() {
  const el = $('#others'); if (!el || !S.card || S.card.id == null) return;
  const o = othersOn(S.card.id);
  if (!o.length) { setBanner(el, ''); return; }
  const editing = o.filter(x => x[1]).map(x => x[0]), viewing = o.filter(x => !x[1]).map(x => x[0]);
  let t = [];
  if (editing.length) t.push('⚠ ' + editing.join(', ') + ' עורך/ת את הטיקט הזה כרגע');
  if (viewing.length) t.push(viewing.join(', ') + ' צופה בטיקט הזה');
  setBanner(el, `<div class="banner ${editing.length ? 'warn' : 'info'}">${esc(t.join(' · '))}${editing.length && S.card.dirty ? '<br>בשמירה תתבקש לאשר אם אותם שדות השתנו.' : ''}</div>`);
}
function remoteUpdate(rec) {
  const c = S.card;
  if (!rec || !c.rec || rec._v <= c.rec._v) return;
  const diff = COLS.filter(x => !same(rec[x], c.rec[x]));
  const who = userName(rec._ub);
  if (!diff.length) { c.rec = {...rec}; return; }
  if (!c.dirty) {
    c.rec = {...rec}; c.before = Object.fromEntries(COLS.map(x => [x, rec[x]]));
    renderCard();
    setBanner($('#remote'), `<div class="banner info">ℹ ${esc(who)} עדכן/ה את הטיקט. הכרטיס רוענן: ${esc(diff.map(x => LABEL[x]).join(', '))}</div>`);
  } else {
    c.remote = rec;
    setBanner($('#remote'), `<div class="banner orange">⚠ ${esc(who)} שמר/ה שינויים בזמן שערכת: ${esc(diff.map(x => LABEL[x]).join(', '))}<br><button id="loadr">טען ערכים חדשים</button></div>`);
    $('#loadr').onclick = async () => {
      if (!await ask('טעינת ערכים', 'השינויים שלך בכרטיס יימחקו ויוצגו הערכים מהשרת. להמשיך?')) return;
      c.rec = {...c.remote}; c.before = Object.fromEntries(COLS.map(x => [x, c.remote[x]])); c.dirty = false; renderCard(); track();
    };
  }
}
function remoteDeleted() {
  S.card.deleted = true;
  setBanner($('#remote'), '<div class="banner warn">⚠ הטיקט נמחק על ידי משתמש אחר. אי אפשר לשמור בו שינויים.</div>');
  updateSave();
}
async function closeCard() {
  if (S.card && S.card.dirty && !S.readonly && !await ask('שינויים לא נשמרו', 'לסגור את הכרטיס בלי לשמור?', 'סגור בלי לשמור', 'המשך לערוך', true)) return;
  const back = S.card && S.card.backTo;                   // 1.69: opened from «כאן כבר עבדו» → back to that ticket
  if (back != null && S.recs.has(back)) { openCard(back); return; }
  renderList();
}

// ───────────── big editor for תשתית / פתרון / הערות: half a screen to type, one tap to save ─────────────
function openTextEditor(col) {
  const el = inputOf(col);
  if (!el || $('#bigedit')) return;
  const ro = !canEdit(col) || (S.card && S.card.deleted);
  const isNew = S.card && S.card.id == null;
  const ov = document.createElement('div');
  ov.id = 'bigedit';
  ov.className = 'bigedit';
  ov.innerHTML = `<div class="bigpanel">
      <div class="bighead"><b>${esc(LABEL[col])}</b><span>${esc(S.card && S.card.rec ? 'טיקט ' + S.card.rec.fdt : 'טיקט חדש')}</span></div>
      <textarea id="bigtext" dir="rtl" ${ro ? 'readonly' : ''}>${esc(el.value)}</textarea>
      <div class="bigbtns">${ro ? '' : `<button class="btn save" id="bigsave">${isNew ? 'אישור' : 'שמור'}</button>`}<button class="btn" id="bigcancel">${ro ? 'סגור' : 'ביטול'}</button></div>
    </div>`;
  document.body.appendChild(ov);
  document.body.classList.add('noscroll');
  guard();
  const ta = $('#bigtext');
  const close = () => { ov.remove(); document.body.classList.remove('noscroll'); unguard(); };
  $('#bigcancel').onclick = close;
  ov.addEventListener('click', e => { if (e.target === ov) close(); });
  if (!ro) {
    setTimeout(() => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }, 30);
    $('#bigsave').onclick = () => {
      el.value = ta.value.replace(/\s+$/, '');
      close();
      onEdit(col);
      if (isNew) { toast('נוסף לכרטיס — לחץ "שמור" לשמירת הטיקט'); return; }
      if (changedCols(values()).length) save();           // existing ticket: saved at once
    };
  }
}

async function save() {
  const c = S.card, v = values(), changed = changedCols(v);
  if (!changed.length || S.readonly) return;
  if (!norm(v.fdt)) return info('חסר נתון', "יש להזין מס' טיקט FDT.");
  if (isDupFdt(v.fdt)) return info('טיקט קיים', "מס' טיקט FDT כבר קיים בטיקט אחר.");
  const bad = COLS.filter(x => DATE_COLS.has(x) && norm(v[x]) && !parseDate(v[x]));
  if (bad.length) return info('תאריך שגוי', 'תאריך לא תקין: ' + bad.map(x => LABEL[x]).join(', ') + '\nהפורמט: dd/mm/yyyy או dd/mm/yyyy HH:MM');
  const btn = $('#save'); btn.disabled = true; btn.textContent = 'שומר...';
  try {
    if (c.id == null) {
      const row = await S.cloud.insertTicket(recToDb(v, DB_COLS));
      applyRow(row);
      toast('הטיקט החדש נשמר');
      c.dirty = false; renderList(); return;
    }
    const res = await saveChanges(c, v, changed);
    if (!res) { updateSave(); return; }
    toast(res.merged.length ? `נשמר. בינתיים ${res.merged.join(', ')} שינה/תה שדות אחרים — שני השינויים נשמרו.` : 'נשמר', 3500);
    c.dirty = false; renderList();
  } catch (e) {
    updateSave();
    if (e instanceof DupError) return info('טיקט קיים', "מס' טיקט FDT כבר קיים בשרת.");
    if (e && e.deleted) { remoteDeleted(); return info('שמירה', 'הטיקט נמחק על ידי משתמש אחר — השינויים לא נשמרו.'); }
    if (e instanceof AuthError) return sessionEnded();
    return info('השמירה נכשלה', errText(e) + '\nהכרטיס נשאר פתוח — אפשר לנסות שוב.');
  }
}
async function saveChanges(c, after, changed) {
  const body = recToDb(after, changed), before = c.before, merged = [];
  let version = c.rec._v, forced = false;
  for (let i = 0; i < 5; i++) {
    const row = await S.cloud.updateTicket(c.id, version, body);
    if (row) { applyRow(row); return {merged}; }
    const curRow = await S.cloud.getTicket(c.id);
    if (!curRow) { const e = new Error('deleted'); e.deleted = true; throw e; }
    const cur = dbToRec(curRow);
    const conflicts = changed.filter(x => !same(cur[x], before[x]) && !same(cur[x], after[x]));
    if (conflicts.length && !forced) {
      const det = conflicts.map(x => `• ${LABEL[x]}: עכשיו בשרת «${cur[x] || '—'}»`).join('\n');
      if (!await ask('שינוי מקביל', `${userName(cur._ub)} שינה/תה את אותם שדות:\n${det}\n\nלדרוס עם הערכים שלך?`, 'דרוס', 'ביטול', true)) { applyRow(curRow); return null; }
      forced = true;
    } else if (!conflicts.length) { const n = userName(cur._ub); if (!merged.includes(n)) merged.push(n); }
    version = cur._v;
  }
  throw new CloudError('השרת עסוק — נסה שוב.');
}
function applyRow(row) {
  const r = dbToRec(row), cur = S.recs.get(r.id);
  if (!cur || cur._v <= r._v) { S.recs.set(r.id, r); S.raw.set(r.id, row); }
  saveCache();
}

// ───────────── 1.54 / 11.21: reminders (for everybody) ─────────────
function remState(r) {                   // 1.57: a reminder without a date and time = {due: false, at: null}
  const at = r && r.remind_at ? parseDate(r.remind_at) : null;
  return at ? {due: at <= new Date(), at} : r && norm(r.remind_text || '') ? {due: false, at: null} : null;
}
function remEarly(r) {                    // [[Date, key]] of the more (earlier) times, oldest first — 1.55: 'dd/mm/yyyy HH:MM;…'
  const m = remState(r); if (!m || !m.at) return [];
  return String(r.remind_before || '').split(/[;,]/).map(k => k.trim()).filter(Boolean).map(k => {
    let t = new Date(m.at);
    if (k === 'd1') t.setDate(t.getDate() - 1); else if (k === 'am') t.setHours(8, 0, 0, 0);
    else if (/^\d+$/.test(k)) t.setMinutes(t.getMinutes() - +k); else t = parseDate(k);
    return t && t < m.at ? [t, k] : null;
  }).filter(Boolean).sort((a, b) => a[0] - b[0]);
}
const dtLocal = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
const pad2 = n => String(n).padStart(2, '0');
const fmtDateT = d => `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;   // always with the time
function remLabel(rm) {
  if (rm.due) return '⏰ עכשיו';
  if (!rm.at) return '⏰ תזכורת';
  const a = rm.at, n = new Date(), hm = `${pad2(a.getHours())}:${pad2(a.getMinutes())}`;
  return '⏰ ' + (a.toDateString() === n.toDateString() ? hm : `${pad2(a.getDate())}/${pad2(a.getMonth() + 1)} ${hm}`);
}
async function remUpdate(id, changes) {       // straight to the server (not through the card's «שמור»)
  let rec = S.recs.get(id); if (!rec) return false;
  const cols = Object.keys(changes), body = recToDb(changes, cols);
  try {
    for (let i = 0; i < 3; i++) {
      const row = await S.cloud.updateTicket(id, rec._v, body);
      if (row) { applyRow(row); if (S.card && S.card.id === id) { cols.forEach(c => { S.card.rec[c] = S.recs.get(id)[c]; S.card.before[c] = S.recs.get(id)[c]; }); S.card.rec._v = S.recs.get(id)._v; } return true; }
      const cur = await S.cloud.getTicket(id); if (!cur) return false;
      applyRow(cur); rec = S.recs.get(id);
    }
  } catch (e) { if (e instanceof AuthError) { sessionEnded(); return false; } info('תזכורת', 'לא נשמר:\n' + errText(e)); }
  return false;
}
const remClear = () => ({remind_at: '', remind_text: '', remind_by: '', remind_before: ''});
// ---------- 1.65 / 11.44: photos of the ticket (SQL 29) ----------
const photoWhen = p => { const d = new Date(p && p.created_at); return isNaN(d) ? '' : `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
const PHOTO_URLS = new Map();          // path -> object URL (this session)
async function photoUrl(path) {
  if (!PHOTO_URLS.has(path)) PHOTO_URLS.set(path, URL.createObjectURL(await S.cloud.photoBlob(path)));
  return PHOTO_URLS.get(path);
}
async function uploadPhotos(tid, files, geos = []) {
  const out = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i], small = f.type === 'image/jpeg' && f.size < 400000 ? f : await shrinkImage(f, 1600, 0.72);
    out.push(await S.cloud.addPhoto(tid, small, myName(), geos[i] || null));
  }
  return out;
}
// ───────────── 1.73: where a photo was taken — the camera's GPS in the file (EXIF), or the phone now (a fresh photo) ─────────────
const PLACE_MAX = 500;                     // m — a technician's fault place farther from the cabinet is refused (Edi)
const FRESH_MS = 10 * 60e3;                // a photo made in the last 10 min = made here and now
async function exifGps(file) {             // → [lat, lng] from the JPEG EXIF, or null
  try {
    const b = new DataView(await file.slice(0, 256 * 1024).arrayBuffer());
    if (b.getUint16(0) !== 0xFFD8) return null;
    let o = 2;
    while (o + 4 < b.byteLength) {
      const m = b.getUint16(o), len = b.getUint16(o + 2);
      if (m === 0xFFE1 && b.getUint32(o + 4) === 0x45786966) {          // APP1 "Exif"
        const t = o + 10, le = b.getUint16(t) === 0x4949;
        const u16 = x => b.getUint16(x, le), u32 = x => b.getUint32(x, le);
        const ifd = x => { const n = u16(x), e = {}; for (let i = 0; i < n; i++) { const p = x + 2 + i * 12; e[u16(p)] = {type: u16(p + 2), cnt: u32(p + 4), off: p + 8}; } return e; };
        const ifd0 = ifd(t + u32(t + 4)); if (!ifd0[0x8825]) return null;
        const g = ifd(t + u32(ifd0[0x8825].off));
        const rat = (e, k) => { const a = t + u32(e.off) + k * 8; return u32(a) / (u32(a + 4) || 1); };
        const dms = e => e && e.cnt >= 3 ? rat(e, 0) + rat(e, 1) / 60 + rat(e, 2) / 3600 : null;
        let lat = dms(g[2]), lng = dms(g[4]);
        if (lat == null || lng == null || (!lat && !lng)) return null;
        if (g[1] && String.fromCharCode(b.getUint8(g[1].off)) === 'S') lat = -lat;
        if (g[3] && String.fromCharCode(b.getUint8(g[3].off)) === 'W') lng = -lng;
        return [r6(lat), r6(lng)];
      }
      if ((m & 0xFF00) !== 0xFF00) break;
      o += 2 + len;
    }
  } catch {}
  return null;
}
async function photoGeo(file) {            // → {geo, acc, src, at} or null
  const e = await exifGps(file);
  if (e) return {geo: geoText(e), acc: null, src: 'exif', at: nowText()};
  if (Date.now() - (file.lastModified || 0) > FRESH_MS) return null;      // an old picture from the gallery — no place
  try { const g = await myPlace(); return {geo: geoText([g[0], g[1]]), acc: g[2], src: 'gps', at: nowText()}; } catch { return null; }
}
const placeFar = (p, ref) => { const d = p && ref ? distM(p, ref) : null; return d != null && d > PLACE_MAX ? d : 0; };
const farText = d => `המיקום ${mText(d)} מהארונית — הוא לא נשמר.\nמקום התקלה נשמר רק כשאתה במקום העבודה (עד ${PLACE_MAX} מ׳ מהארונית).`;
async function photoBox() {
  const box = $('#photobox'); if (!box || !S.card) return;
  const c = S.card;
  if (c.id == null || S.readonly || S.photosOk === false) { box.innerHTML = ''; return; }
  let rows;
  try { rows = await S.cloud.photos(c.id); S.photosOk = true; }
  catch (e) {
    if (e instanceof CloudError && !(e instanceof OfflineError) && !(e instanceof AuthError) && (e.status === 404 || /ticket_photos|PGRST205|42P01/.test(e.message + e.code))) S.photosOk = false;
    box.innerHTML = ''; return;
  }
  if (S.card !== c) return;
  c.photos = rows;
  box.innerHTML = `<div class="photobox"><div class="phead"><b>📷 תמונות${rows.length ? ` (${rows.length})` : ''}</b>
      <label class="btn photo">＋ הוסף<input type="file" id="phadd" accept="image/*" multiple hidden></label></div>
      <div class="pgrid">${rows.map((p, i) => `<button class="pth" data-i="${i}" type="button"><img alt="" data-path="${esc(p.path)}"></button>`).join('')}</div></div>`;
  box.querySelectorAll('img[data-path]').forEach(async img => { try { img.src = await photoUrl(img.dataset.path); } catch {} });
  box.querySelectorAll('.pth').forEach(b => b.onclick = e => { e.preventDefault(); photoView(c, +b.dataset.i); });
  $('#phadd').onchange = async e => {
    const add = [...(e.target.files || [])]; e.target.value = '';
    if (!add.length) return;
    const geos = []; for (const f of add) geos.push(await photoGeo(f));                  // 1.73: at the moment of the photo
    photoBox.geos = geos;
    const fg = inputOf('fault_geo'), first = geos.find(g => g && (g.acc == null || g.acc <= 100));
    if (isTech() && fg && !norm(fg.value) && first && canEdit('fault_geo')) {
      const far = placeFar(parseGeo(first.geo), cabPoint());
      if (far) toast(farText(far), 6000); else { fg.value = first.geo; onEdit('fault_geo'); placeRefresh(); toast('מקום התקלה נלקח מהתמונה — לשמירה לחץ «שמור»', 4000); }
    }
    toast(`מעלה ${add.length} תמונות…`);
    try { await uploadPhotos(c.id, add, photoBox.geos || []); toast('התמונות נשמרו בטיקט'); }
    catch (err) { info('תמונות', 'התמונות לא נשמרו: ' + (err.message || err) + (err instanceof OfflineError ? '\nנסה שוב כשיש חיבור.' : '')); }
    photoBox();
  };
}
function photoView(c, i) {
  const rows = c.photos || []; if (!rows[i]) return;
  const p = rows[i], office = !isTech() && !S.readonly;
  const s = sheet(`<h3>תמונה ${i + 1} / ${rows.length}</h3><div class="pbig"><img id="pbig" alt=""></div>
    <div class="hint">${esc(p.by_name || '')} · <bdi dir="ltr">${esc(photoWhen(p))}</bdi>${p.geo ? ` · 📍 ${p.geo_src === 'exif' ? 'מהמצלמה' : 'GPS'}${p.geo_acc ? ` ±${p.geo_acc} מ׳` : ''} <button class="wazebtn" id="pwaze" type="button">Waze</button>` : ''}</div>
    <div class="btns">${i > 0 ? '<button class="btn" id="pprev">▶</button>' : ''}${i < rows.length - 1 ? '<button class="btn" id="pnext">◀</button>' : ''}
    ${office ? '<button class="btn danger" id="pdel">🗑 מחק</button>' : ''}<button class="btn" id="pclose">סגור</button></div>`);
  photoUrl(p.path).then(u => { const im = s.querySelector('#pbig'); if (im) im.src = u; }).catch(() => {});
  s.querySelector('#pclose').onclick = closeSheet;
  const pw = s.querySelector('#pwaze'); if (pw) pw.onclick = () => { const g = parseGeo(p.geo); if (g) window.open(wazeLL(g), '_blank'); };
  const pv = s.querySelector('#pprev'); if (pv) pv.onclick = () => photoView(c, i - 1);
  const nx = s.querySelector('#pnext'); if (nx) nx.onclick = () => photoView(c, i + 1);
  const dl = s.querySelector('#pdel');
  if (dl) dl.onclick = async () => {
    closeSheet();
    if (!await ask('תמונות', 'למחוק את התמונה? אי אפשר לשחזר.', 'מחק', 'ביטול')) return;
    try { await S.cloud.deletePhoto(p); toast('התמונה נמחקה'); } catch (e) { info('תמונות', 'לא נמחק: ' + (e.message || e)); }
    photoBox();
  };
}
function remBox() {
  const box = $('#rembox'); if (!box || !S.card) return;
  const c = S.card, rec = c.id != null ? S.recs.get(c.id) || c.rec : null, off = MISSING.has('remind_at') || S.readonly || c.id == null;
  const rm = remState(rec);
  if (!rm) { box.innerHTML = off ? '' : '<button class="rembtn" id="remset" type="button">⏰ תזכורת</button>'; }
  else box.innerHTML = `<div class="remcard${rm.due ? ' due' : ''}"><div><b>${esc(remLabel(rm))}</b>${rec.remind_at ? ` · <bdi dir="ltr">${esc(rec.remind_at)}</bdi>` : ' · בלי תאריך ושעה'}</div>
      <div class="remtext">${esc(rec.remind_text || 'תזכורת')}</div>${rec.remind_by ? `<div class="remby">${esc(rec.remind_by)}</div>` : ''}
      ${off ? '' : '<div class="btns"><button class="btn save" id="remdone" type="button">✓ בוצע</button><button class="btn" id="remset" type="button">שנה</button></div>'}</div>`;
  const set = $('#remset'); if (set) set.onclick = e => { e.preventDefault(); remSheet(c.id); };
  const done = $('#remdone'); if (done) done.onclick = async e => { e.preventDefault(); if (await remUpdate(c.id, remClear())) { toast('התזכורת בוצעה'); remBox(); } };
}
function remSheet(id) {
  const rec = S.recs.get(id), rm = remState(rec);
  const d = rm && rm.at ? rm.at : new Date(Date.now() + 3600e3);
  const local = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${rm && rm.at ? pad2(d.getMinutes()) : '00'}`;
  sheet(`<h3>⏰ תזכורת · טיקט ${esc(rec.fdt)}</h3>
    <label class="rnt"><input type="checkbox" id="rnt"${rm && !rm.at ? ' checked' : ''}> תזכורת בלי תאריך ושעה</label>
    <div id="rwhen">
    <div class="hint">מתי:</div><input id="rdt" type="datetime-local" value="${local}" class="ltr">
    <div class="hint">תזכורות נוספות:</div><div id="rextra">${remEarly(rec).map(x => `<div class="xrow"><input type="datetime-local" class="rx" value="${dtLocal(x[0])}"><button class="btn" type="button" data-xdel>✕</button></div>`).join('')}</div>
    <button class="rembtn" id="radd" type="button">+ להוסיף תזכורת</button>
    </div>
    <div class="hint">מה להזכיר:</div><textarea id="rtx" rows="4" placeholder="למשל: להתקשר ללקוח">${esc(rec.remind_text || '')}</textarea>
    <div class="hint">התזכורת לכולם — גם במחשב.</div>
    <div class="btns"><button class="btn save" id="rok">שמור</button>${rm ? '<button class="btn red" id="rdel">מחק</button>' : ''}<button class="btn" id="rno">ביטול</button></div>`);
  $('#rno').onclick = () => closeSheet();
  const nt = () => { $('#rwhen').classList.toggle('off', $('#rnt').checked); };
  $('#rnt').onchange = nt; nt();
  const hookDel = () => document.querySelectorAll('[data-xdel]').forEach(b => b.onclick = () => b.closest('.xrow').remove());
  hookDel();
  $('#radd').onclick = () => {
    const base = $('#rdt').value ? new Date($('#rdt').value) : new Date(Date.now() + 3600e3);
    const t = new Date(base); t.setDate(t.getDate() - 1); if (t < new Date()) t.setTime(Date.now() + 3600e3);
    $('#rextra').insertAdjacentHTML('beforeend', `<div class="xrow"><input type="datetime-local" class="rx" value="${dtLocal(t)}"><button class="btn" type="button" data-xdel>✕</button></div>`);
    hookDel();
  };
  if ($('#rdel')) $('#rdel').onclick = async () => { closeSheet(); if (await remUpdate(id, remClear())) remBox(); };
  $('#rok').onclick = async () => {
    if ($('#rnt').checked) {                  // 1.57: just a reminder — stays on the ticket until «בוצע», no alert
      const t = norm($('#rtx').value); if (!t) { toast('כתוב מה להזכיר'); return; }
      closeSheet();
      if (await remUpdate(id, {remind_at: '', remind_text: t, remind_by: myName(), remind_before: ''})) { toast('התזכורת נשמרה'); remBox(); }
      return;
    }
    const v = $('#rdt').value; if (!v) return;
    const text = norm($('#rtx').value) || 'תזכורת';
    const all = [v, ...[...document.querySelectorAll('.sheet .rx')].map(x => x.value).filter(Boolean)].map(x => new Date(x)).filter(d => !isNaN(d))
      .sort((a, b) => a - b).filter((d, i, a) => !i || d - a[i - 1]);         // the latest = the main time (the purple card)
    const main = all[all.length - 1], more = all.slice(0, -1).map(fmtDateT).join(';');
    closeSheet();
    if (await remUpdate(id, {remind_at: fmtDateT(main), remind_text: text, remind_by: myName(), remind_before: more})) { toast('התזכורת נשמרה'); remBox(); }
  };
}
function remDue() {                       // the due reminders — once per opening of the app (per time)
  if (!S.loaded || S.view !== 'list' || document.querySelector('.sheet')) return;
  S.remShown = S.remShown || new Set();
  const now = new Date(), sig = r => { const m = remState(r); if (!m || !m.at) return null; if (m.due) return r.id + '|' + r.remind_at;
    const past = remEarly(r).filter(x => x[0] <= now); return past.length ? r.id + '|' + r.remind_at + '|' + past[past.length - 1][1] : null; };
  const due = [...S.recs.values()].filter(r => { const g = sig(r); return g && !S.remShown.has(g); });
  if (!due.length) return;
  due.forEach(r => S.remShown.add(sig(r)));
  const one = r => `<div class="remcard${remState(r).due ? ' due' : ''}"><div><b>טיקט <bdi dir="ltr">${esc(r.fdt)}</bdi></b> · ${esc([r.city, [r.street, r.house].filter(Boolean).join(' ')].filter(Boolean).join(' · '))}</div>
      ${remState(r).due ? '' : `<div class="remby">תזכורת נוספת · האחרונה: <bdi dir="ltr">${esc(r.remind_at)}</bdi></div>`}
      <div class="remtext">${esc(r.remind_text || 'תזכורת')}</div>
      <div class="btns"><button class="btn save" data-r="done" data-id="${r.id}">✓ בוצע</button><button class="btn" data-r="open" data-id="${r.id}">פתח</button></div>
      ${S.readonly || MISSING.has('remind_at') ? '' : `<div class="btns snz"><select class="rlater" data-id="${r.id}"><option value="">⏰ דחה ▾</option>${[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => `<option value="${n}">${n === 1 ? 'שעה' : n === 2 ? 'שעתיים' : n + ' שעות'}</option>`).join('')}</select><button class="btn" data-r="when" data-id="${r.id}">📅 תאריך ושעה…</button></div>
      <div class="xrow rwhen" hidden><input type="datetime-local" class="rwt" value="${dtLocal(new Date(Date.now() + 3600e3))}"><button class="btn save" data-r="whenok" data-id="${r.id}">דחה</button></div>`}</div>`;
  sheet(`<h3>⏰ תזכורות (${due.length})</h3>${due.slice(0, 6).map(one).join('')}<div class="btns"><button class="btn" id="rclose">סגור</button></div>`);
  $('#rclose').onclick = () => closeSheet();
  const finish = async (b, id, changes) => {
    b.closest('.remcard').classList.add('gone');
    const ok = await remUpdate(id, changes);
    if (ok && !document.querySelector('.sheet .remcard:not(.gone)')) closeSheet();
    if (S.view === 'list') renderListBody();
  };
  document.querySelectorAll('.sheet [data-r]').forEach(b => b.onclick = async () => {
    const id = +b.dataset.id, a = b.dataset.r, card = b.closest('.remcard');
    if (a === 'open') { closeSheet(); return openCard(id); }
    if (a === 'when') { card.querySelector('.rwhen').hidden = false; return; }          // 1.57: the calendar + time
    if (a === 'whenok') { const d = new Date(card.querySelector('.rwt').value); if (isNaN(d)) return; return finish(b, id, {remind_at: fmtDateT(d)}); }
    return finish(b, id, remClear());
  });
  document.querySelectorAll('.sheet .rlater').forEach(sel => sel.onchange = () => {   // 1.57: «דחה ▾» 1 … 10 hours
    const n = +sel.value; if (!n) return;
    finish(sel, +sel.dataset.id, {remind_at: fmtDateT(new Date(Date.now() + n * 3600e3))});
  });
}

// ───────────── 1.52: places in the card ─────────────
function resolveCab(site, cab) {      // 1.53: without «מתחם» — the one saved cabinet (or the one מתחם of earlier faults) with this number
  const key = cabKey(site, cab);
  if (!key || norm(site)) return key;
  const num = key.split('|')[1];
  let c = new Set([...(S.cabs ? S.cabs.keys() : [])].filter(k => k.split('|')[1] === num && !k.startsWith('|')));
  if (!c.size && S.recs) c = new Set([...S.recs.values()].filter(r => (r.fault_place || r.fault_geo) && norm(r.site) && cabKey('', r.cabinet) === key).map(r => cabKey(r.site, r.cabinet)));
  return c.size === 1 ? [...c][0] : key;
}
const cabNow = () => { if (!S.card) return {key: '', site: '', cab: ''}; const v = values(); return {key: resolveCab(v.site, v.cabinet), site: norm(v.site), cab: norm(v.cabinet)}; };
const cabPoint = () => { const k = cabNow().key, r = k && S.cabs ? S.cabs.get(k) : null; return r ? parseGeo(r.geo) : null; };
function pastFaults(key, exceptId) {
  const out = [...S.recs.values()].filter(r => r.id !== exceptId && (r.fault_place || r.fault_geo) && cabKey(r.site, r.cabinet) === key);
  return out.sort((a, b) => (parseDate(b.entry_date) || 0) - (parseDate(a.entry_date) || 0));
}
function placeRefresh() {
  if (!S.card || !$('#f-cabinet')) return;
  const {key} = cabNow(), cp = cabPoint(), off = S.cabOk === false || MISSING.has('fault_geo');
  const cw = $('#cabwaze'), cpb = $('#cabpin');
  if (cw) { cw.disabled = !cp; cw.classList.toggle('off', !cp); }
  if (cpb) { cpb.disabled = !key || S.cabOk === false; cpb.textContent = cp ? '📍 שנה מיקום' : '📍 מיקום הארונית'; }
  histKick();                                   // 1.69
  const g = inputOf('fault_geo'), fp = parseGeo(g ? g.value : '');
  ['#fwaze', '#fmaps'].forEach(id => { const b = $(id); if (b) { b.disabled = !fp; b.classList.toggle('off', !fp); } });
  const line = $('#fgeo'); if (line) line.innerHTML = fp ? `📍 <bdi dir="ltr">${fp[0].toFixed(5)}, ${fp[1].toFixed(5)}</bdi>` : '';
  if (off) { const f = $('#f-fault_place'); if (f && MISSING.has('fault_geo')) f.classList.add('hidden'); if (cpb && S.cabOk === false) cpb.classList.add('hidden'); }
}
// ───────────── 1.69 / 11.46: «🔁 כאן כבר עבדו» — earlier faults at the same ארונית (first) and within 100 m ─────────────
const PLACE_RADIUS = 100;
const CANCEL_RX = /בוטל|ביטול|cancel/i;
function histPoint(r) {                 // the place of a ticket: fault GPS → cabinet GPS of the closing on the spot → its cabinet
  const ck = closeCheck(r), k = cabKey(r.site, r.cabinet), cr = k && S.cabs ? S.cabs.get(k) : null;
  return parseGeo(r.fault_geo || '') || parseGeo((ck && ck.cab && ck.cab.geo) || '') || (cr ? parseGeo(cr.geo) : null);
}
function histLocal(key, point, exceptId) {   // the same rules as place_history() in 32_place_history.sql (office, without SQL 32)
  if (!point && key && S.cabs && S.cabs.get(key)) point = parseGeo(S.cabs.get(key).geo);
  if (!key && !point) return [];
  const out = [];
  for (const r of (S.recs ? S.recs.values() : [])) {
    if ((exceptId != null && r.id === exceptId) || CANCEL_RX.test(r.status || '')) continue;
    const same = !!key && cabKey(r.site, r.cabinet) === key, p = histPoint(r), d = distM(point, p);
    if (same || (d != null && d <= PLACE_RADIUS)) out.push({...r, same_cab: same, dist: d, geo: p ? `${p[0].toFixed(6)},${p[1].toFixed(6)}` : '', photos: null});
  }
  const t = r => { const d = parseDate(serverDateText(r.entry_date)) || parseDate(r.entry_date); return d ? d.getTime() : -Infinity; };
  return out.sort((a, b) => (b.same_cab - a.same_cab) || (t(b) - t(a)) || ((b.id || 0) - (a.id || 0)));
}
async function histLoad(key, point, exceptId) {
  if (S.histSql !== false && !S.readonly) {
    try {
      const [site, cab] = key ? key.split('|') : ['', ''];
      const r = await S.cloud.rpc('place_history', {p_site: site || '', p_cabinet: cab || '', p_geo: point ? `${point[0]},${point[1]}` : '',
                                                    p_exclude: exceptId == null ? null : exceptId, p_radius: PLACE_RADIUS});
      if (Array.isArray(r)) { S.histSql = true; return r; }
    } catch (e) {
      if (e instanceof AuthError) throw e;
      if (e.status === 404 || e.code === 'PGRST202' || e.code === '42883') S.histSql = false;
      else if (!(e instanceof OfflineError)) console.warn('place_history', e);
    }
  }
  return isTech() ? [] : histLocal(key, point, exceptId);    // a technician sees only his tickets — the history needs SQL 32
}
function histKick() {
  clearTimeout(histKick.t);
  histKick.t = setTimeout(async () => {
    const c = S.card; if (!c || !$('#histbox')) return;
    const {key} = cabNow(), g = inputOf('fault_geo'), own = parseGeo(g ? g.value : '');
    const sig = `${key}|${own ? own.join(',') : ''}`;
    if (c.histSig === sig && c.hist) return renderHist();
    c.histSig = sig;
    let rows = [];
    try { rows = await histLoad(key, own, c.id); } catch {}
    if (S.card !== c || c.histSig !== sig) return;
    c.hist = rows;
    renderHist();
  }, 450);
}
const HIST_RECENT_DAYS = 182, HIST_BAD_DAYS = 30, HIST_BAD = 3;      // Edi: 3+ faults in a month → a problem place (red)
function histRecent(h, days = HIST_RECENT_DAYS) { const lim = Date.now() - days * 864e5;
  return h.filter(r => { const d = parseDate(serverDateText(r.entry_date) || norm(r.entry_date)); return d && d.getTime() >= lim; }).length; }
const histDay = r => { const t = serverDateText(r.entry_date) || norm(r.entry_date); return t.slice(0, 10); };
function renderHist() {
  const box = $('#histbox'), c = S.card; if (!box || !c) return;
  const h = c.hist || [];
  if (!h.length) { box.innerHTML = ''; return; }
  const same = h.filter(r => r.same_cab).length, near = h.length - same;
  const last = histDay(h[0]) || '—', recent = histRecent(h), month = histRecent(h, HIST_BAD_DAYS), bad = month >= HIST_BAD;
  box.innerHTML = `<div class="histbar${bad ? ' bad' : ''}"><div class="htxt">${bad ? '⚠ <b>מקום בעייתי</b> · ' : '🔁 '}<b>כאן כבר עבדו: ${h.length}</b> · אחרון <bdi dir="ltr">${esc(last)}</bdi>
      <div class="hsub">${[`חודש: <b>${month}</b>`, `6 חודשים: <b>${recent}</b>`, same ? `ארונית: <b>${same}</b>` : '', near ? `בסביבה (עד ${PLACE_RADIUS} מ׳): <b>${near}</b>` : ''].filter(Boolean).join(' · ')}</div></div>
      <button class="btn hbtn" id="histopen" type="button">פרטים</button></div>`;
  $('#histopen').onclick = e => { e.preventDefault(); histSheet(); };
}
const distText = d => d == null ? '' : d >= 1000 ? `${(d / 1000).toFixed(1)} ק״מ` : `${d} מ׳`;
function histItem(r) {
  const p = parseGeo(r.geo || ''), addr = [r.street, r.house].map(norm).filter(Boolean).join(' '), cab = [r.site, r.cabinet].map(norm).filter(Boolean).join(' / ');
  const line = [norm(r.contractor), norm(r.fault), addr, !r.same_cab && cab ? 'ארונית ' + cab : ''].filter(Boolean).join(' · ');
  const place = [norm(r.fault_place), !r.same_cab && r.dist != null ? distText(r.dist) + ' מכאן' : ''].filter(Boolean).join(' · ');
  return `<div class="hitem"><div class="hhead"><b class="fdt f-${stClass(r)}"><bdi dir="ltr">${esc(r.fdt)}</bdi></b> · <bdi dir="ltr">${esc(histDay(r) || '—')}</bdi> · ${esc(norm(r.status))}${r.photos ? ` · 📷 ${r.photos}` : ''}</div>
    ${line ? `<div class="hline">${esc(line)}</div>` : ''}
    ${norm(r.solution) ? `<div class="hsol"><b>פתרון:</b> ${esc(norm(r.solution))}</div>` : ''}
    ${place || p ? `<div class="hplace">${place ? '📍 ' + esc(place) : ''}${p ? `<button class="wazebtn" type="button" data-ll="${esc(r.geo)}">Waze</button>` : ''}</div>` : ''}
    ${!isTech() && S.recs && S.recs.has(+r.id) ? `<button class="btn hopen" type="button" data-open="${+r.id}">פתח טיקט</button>` : ''}</div>`;
}
function histSheet() {
  const h = (S.card && S.card.hist) || []; if (!h.length) return;
  const same = h.filter(r => r.same_cab), near = h.filter(r => !r.same_cab);
  const s = sheet(`<h3>🔁 כאן כבר עבדו</h3><div class="hlist">
      ${same.length ? `<div class="hsec">🗄 אותה ארונית · ${same.length}</div>${same.map(histItem).join('')}` : ''}
      ${near.length ? `<div class="hsec">📍 בסביבה (עד ${PLACE_RADIUS} מ׳) · ${near.length}</div>${near.map(histItem).join('')}` : ''}</div>
      <div class="btns"><button class="btn" id="hclose">סגור</button></div>`);
  s.querySelectorAll('[data-ll]').forEach(b => b.onclick = e => { e.preventDefault(); const p = parseGeo(b.dataset.ll); if (p) window.open(wazeLL(p), '_blank'); });
  s.querySelectorAll('[data-open]').forEach(b => b.onclick = e => { e.preventDefault(); histOpen(+b.dataset.open); });
  $('#hclose').onclick = closeSheet;
}
async function histOpen(id) {                    // 1.69: the office opens the earlier ticket; «חזרה» comes back here
  const c = S.card; if (!c || !S.recs.has(id)) return;
  closeSheet();
  if (c.dirty && !S.readonly && !await ask('שינויים לא נשמרו', 'לעבור לטיקט הקודם בלי לשמור?', 'עבור בלי לשמור', 'המשך לערוך', true)) return;
  const from = c.id;
  openCard(id);
  if (S.card && from != null) S.card.backTo = from;
}
function placeHook() {
  if (!$('#f-cabinet')) return;
  let timer = null, asked = '';
  const kick = () => { placeRefresh(); clearTimeout(timer); timer = setTimeout(async () => {       // the newest place of this cabinet
    const {key} = cabNow(); if (!key || key === asked || S.cabOk === false || S.readonly) return; asked = key;
    try { const r = await S.cloud.getCab(key); S.cabs = S.cabs || new Map(); if (r && r.geo) S.cabs.set(key, r); else S.cabs.delete(key); S.cabOk = true; placeRefresh(); } catch {}
  }, 400); };
  ['site', 'cabinet'].forEach(c => inputOf(c) && inputOf(c).addEventListener('input', kick));
  const stop = e => { e.preventDefault(); e.stopPropagation(); };
  const cw = $('#cabwaze'); if (cw) cw.onclick = e => { stop(e); const p = cabPoint(); if (p) window.open(wazeLL(p), '_blank'); else toast('אין עדיין מיקום שמור לארונית — 📍 לשמירה'); };
  const cpb = $('#cabpin'); if (cpb) cpb.onclick = e => { stop(e); pinCabinet(); };
  const fw = $('#fwaze'); if (fw) fw.onclick = e => { stop(e); const p = parseGeo(inputOf('fault_geo').value); if (p) window.open(wazeLL(p), '_blank'); };
  const fm = $('#fmaps'); if (fm) fm.onclick = e => { stop(e); const p = parseGeo(inputOf('fault_geo').value); if (p) window.open(gmapsLL(p), '_blank'); };
  const fp = $('#fpin'); if (fp) fp.onclick = e => { stop(e); pinFault(); };
  kick();
}
function myPlace() {                    // GPS of the phone → [lat, lng, accuracy m]
  return new Promise((ok, bad) => {
    if (!navigator.geolocation) return bad(new Error('אין GPS בדפדפן הזה'));
    navigator.geolocation.getCurrentPosition(p => ok([r6(p.coords.latitude), r6(p.coords.longitude), Math.round(p.coords.accuracy || 0)]),
      e => bad(new Error(e.code === 1 ? 'אין הרשאה למיקום — אפשר בהגדרות הדפדפן / האתר' : 'המיקום לא התקבל — נסה שוב בחוץ')),
      {enableHighAccuracy: true, timeout: 20000, maximumAge: 0});
  });
}
function placeSheet(title, cur, note) {  // → {geo, link} / {deleted: true} / null
  return new Promise(resolve => {
    const p0 = parseGeo(cur || '');
    sheet(`<h3>📍 ${esc(title)}</h3>
      <button class="btn gps" id="pgps">📍 המיקום שלי עכשיו (GPS)</button>
      <div class="hint">או הדבק קישור מ-WhatsApp / Google Maps / Waze, או קואורדינטות:</div>
      <input id="plink" class="ltr" placeholder="https://… או 32.18415, 34.87102" value="${esc(p0 ? geoText(p0) : '')}" autocomplete="off">
      <div class="geoline" id="pstat"></div>
      ${note ? `<div class="hint">${esc(note)}</div>` : ''}
      <div class="btns"><button class="btn save" id="pok" disabled>שמור</button><button class="btn" id="ptest" disabled>Waze לבדיקה</button>
      ${p0 ? '<button class="btn red" id="pdel">מחק</button>' : ''}<button class="btn" id="pno">ביטול</button></div>`);
    let point = p0;
    const stat = (t, bad) => { const el = $('#pstat'); el.textContent = t; el.classList.toggle('bad', !!bad); $('#pok').disabled = !point; $('#ptest').disabled = !point; };
    const parse = () => { const t = $('#plink').value.trim(); point = parseGeo(t);
      if (point || !t) stat(point ? `✓ ${point[0].toFixed(5)}, ${point[1].toFixed(5)}` : '');
      else stat(isShortLink(t) ? 'קישור מקוצר — אי אפשר לקרוא ממנו נקודה בטלפון. השתמש ב«המיקום שלי» (או שמור מהמחשב).' : 'לא נמצא מיקום בטקסט הזה', true); };
    $('#plink').addEventListener('input', parse);
    parse();
    const done = v => { closeSheet.cb = null; closeSheet(); resolve(v); };
    closeSheet.cb = () => resolve(null);
    $('#pgps').onclick = async () => { stat('מאתר מיקום…'); try { const g = await myPlace(); point = [g[0], g[1]]; $('#plink').value = geoText(point);
      stat(`✓ ${point[0].toFixed(5)}, ${point[1].toFixed(5)}` + (g[2] ? ` · דיוק ±${g[2]} מ׳` : '')); } catch (e) { point = null; stat(e.message, true); } };
    $('#ptest').onclick = () => point && window.open(wazeLL(point), '_blank');
    $('#pok').onclick = () => { const t = $('#plink').value.trim(); done({geo: geoText(point), link: /^https?:\/\//i.test(t) ? t : ''}); };
    if ($('#pdel')) $('#pdel').onclick = () => done({deleted: true});
    $('#pno').onclick = () => done(null);
  });
}
async function pinCabinet() {
  const {site, cab} = cabNow(), key = cabKey(site, cab);
  if (!cab || !site) return info('מיקום הארונית', 'מלא «ארונית» ו«מתחם» — אותו מספר ארונית יש גם במתחמים אחרים.');
  const cur = S.cabs && S.cabs.get(key);
  const r = await placeSheet(`מיקום הארונית · ${site ? site + ' / ' : ''}${cab}`, cur ? cur.geo : '', 'נשמר מיד לכולם — גם במחשב. בפעם הבאה Waze ייקח ישר לארונית.');
  if (!r) return;
  try {
    S.cabs = S.cabs || new Map();
    if (r.deleted) { await S.cloud.deleteCab(key); S.cabs.delete(key); toast('מיקום הארונית נמחק'); }
    else { const row = await S.cloud.saveCab({key, site, cabinet: cab, geo: r.geo, link: r.link}); S.cabs.set(key, row); toast('מיקום הארונית נשמר לכולם'); }
    S.cabOk = true;
  } catch (e) { if (e instanceof AuthError) return sessionEnded(); info('לא נשמר', errText(e)); }
  placeRefresh();
}
async function pinFault() {
  const g = inputOf('fault_geo'); if (!g) return;
  const r = await placeSheet('מקום התקלה' + (S.card.rec ? ' · טיקט ' + S.card.rec.fdt : ''), g.value, 'נשמר עם הטיקט — בלחיצה על «שמור».');
  if (!r) return;
  if (!r.deleted && isTech()) { const far = placeFar(parseGeo(r.geo), cabPoint()); if (far) return info('מקום התקלה', farText(far)); }   // 1.73
  g.value = r.deleted ? '' : r.geo;
  onEdit('fault_geo');
  placeRefresh();
}

// ───────────── WhatsApp / history / settings ─────────────
function wazeUrl(v) {            // 1.22 / 10.36: רחוב + בית + עיר → Waze navigation; '' without a street
  const street = norm(v.street); if (!street) return '';
  const addr = [street, norm(v.house)].filter(Boolean).join(' '), city = normCity(v.city);
  return 'https://waze.com/ul?q=' + encodeURIComponent(city ? `${addr}, ${city}` : addr) + '&navigate=yes';
}
function gmapsUrl(v) {           // 1.26 / 10.43: Google Maps search; '' without a street
  const street = norm(v.street); if (!street) return '';
  const addr = [street, norm(v.house)].filter(Boolean).join(' '), city = normCity(v.city);
  return 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(city ? `${addr}, ${city}` : addr);
}
function openGmaps() {
  const url = gmapsUrl(values());
  if (!url) { toast('אין כתובת: מלא «רחוב»'); return; }
  window.open(url, '_blank');
}
// ───────────── 1.39 / 10.64: folder of the מתחם in SharePoint ─────────────
// The admin's computer sends the list of folders under …\++מפות++\אופטיקה\HOT (app_settings 'maps_index':
// [library web address, path of HOT inside it, 'city/site', …]); the phone finds the folder like the desktop (tm_maps.py)
// and opens it on the web (OneDrive app or browser).
const MAP_SEP = [' ', '_', '(', '.', ' -', '-'];
const MAP_VER = /[\s_-]*v\d+$/i;
const mapName = s => String(s || '').replace(/_/g, ' ').split(/\s+/).filter(Boolean).join(' ').toLowerCase();
function mapsIndex() {
  const v = S.maps;
  if (!Array.isArray(v) || v.length < 2 || !v[0]) return null;
  if (mapsIndex.src !== v) {
    const idx = new Map(), rels = v.slice(2).filter(Boolean);
    for (const rel of rels) { const n = rel.split('/').pop().trim().toLowerCase(); if (!idx.has(n)) idx.set(n, []); idx.get(n).push(rel); }
    mapsIndex.c = {lib: v[0], sub: v[1] || '', idx, all: new Set(rels)}; mapsIndex.src = v;
  }
  return mapsIndex.c;
}
// 1.61 / 11.39: the essence of a site name — «GH-HRZL0138_V2», «HRZL0138_V2», «hrzl138 v2» → HRZL138|V2
function siteCore(name) {
  let s = String(name || '').trim().toUpperCase(), t;
  while ((t = s.replace(/^[A-Z]{1,5}-(?=[A-Z])/, '')) !== s) s = t;
  const m = s.match(/^([A-Z]{2,})0*(\d+)/);
  if (!m) return ['', ''];
  const v = s.slice(m[0].length).match(/[\s_-]V0*(\d+)(?![\dA-Z])/);
  return [m[1] + String(+m[2]), v ? 'V' + (+v[1]) : ''];
}
function siteFoldersCore(site, city, anyVer = true) {
  const m = mapsIndex(), [code, ver] = siteCore(site);
  if (!m || !code) return [];
  const same = [], other = [], c = mapName(city);
  for (const [name, ps] of m.idx) { const [c2, v2] = siteCore(name); if (c2 === code) (v2 === ver ? same : other).push(...ps); }
  const parent = p => { const a = p.split('/'); return a.length > 1 ? a[a.length - 2] : ''; };
  const inCity = p => !!c && mapName(parent(p)) === c;
  return (same.length ? same : anyVer ? other : []).sort((a, b) => (inCity(a) ? 0 : 1) - (inCity(b) ? 0 : 1) || (a < b ? -1 : a > b ? 1 : 0));
}
function siteFolders(site, city) {
  const m = mapsIndex();
  site = String(site || '').trim(); city = String(city || '').trim();
  if (!m || !site) return [];
  if (city && m.all.has(`${city}/${site}`)) return [`${city}/${site}`];
  const key = site.toLowerCase(), c = mapName(city);
  const exact = new Set(m.idx.get(key) || []), loose = new Set();
  if (!exact.size || c)                         // «GB-HDRA2409 ישן» — the code and then anything
    for (const [name, ps] of m.idx)
      if (name.startsWith(key) && MAP_SEP.some(s => name.slice(key.length, key.length + 2).startsWith(s))) ps.forEach(p => loose.add(p));
  const parent = p => { const a = p.split('/'); return a.length > 1 ? a[a.length - 2] : ''; };
  const inCity = p => !!c && mapName(parent(p)) === c;
  let hits = new Set([...exact, ...loose]);
  if (exact.size && ![...loose].some(inCity)) hits = exact;   // a «code + text» folder counts only in the own city
  const out = [...hits].sort((a, b) => (inCity(a) ? 0 : 1) - (inCity(b) ? 0 : 1) || (exact.has(a) ? 0 : 1) - (exact.has(b) ? 0 : 1)
                                    || (a < b ? -1 : a > b ? 1 : 0));
  if (out.length) return out;
  const core = siteFoldersCore(site, city, false);             // 1.61: with or without GH- / GB-, 0138 = 138 (the same version)
  if (core.length) return core;
  const base = site.replace(MAP_VER, '');
  if (base && base !== site) { const b = siteFolders(base, city); if (b.length) return b; }   // «GB-NATN016-V2» → «GB-NATN016»
  return siteFoldersCore(site, city);
}
function folderUrl(rel) {
  const m = mapsIndex(), u = new URL(m.lib), lib = u.pathname.replace(/\/+$/, '');
  const id = [decodeURIComponent(lib), m.sub, rel].filter(Boolean).join('/');
  return `${u.origin}${lib}/Forms/AllItems.aspx?id=${encodeURIComponent(id)}`;
}
function openSiteFolder() {
  const site = ((inputOf('site') || {}).value || '').trim(), city = ((inputOf('city') || {}).value || '').trim();
  if (!site) { toast('השדה «מתחם» ריק — בחר מתחם קודם.'); return; }
  if (!mapsIndex()) { toast('רשימת התיקיות עוד לא נשלחה מהמחשב של המנהל.', 4000); return; }
  const hits = siteFolders(site, city);
  if (!hits.length) { toast(`לא נמצאה תיקייה בשם ${site}`, 4000); return; }
  if (hits.length === 1) { window.open(folderUrl(hits[0]), '_blank'); return; }
  const s = sheet(`<h3>תיקיית מתחם</h3><p>נמצאו כמה תיקיות בשם ${esc(site)}:</p><div class="folders">${hits.map(h =>
    `<a class="btn dark" target="_blank" rel="noopener" href="${esc(folderUrl(h))}" dir="auto">${esc(h)}</a>`).join('')}</div>
    <div class="btns"><button class="btn" id="fclose">ביטול</button></div>`);
  s.querySelectorAll('a').forEach(a => a.addEventListener('click', () => setTimeout(closeSheet, 300)));
  s.querySelector('#fclose').onclick = closeSheet;
}
// ───────────── 1.41 / 10.70: «עובדים» — contacts (read only on the phone; the admin edits on the computer) ─────────────
const PERSON_SEL = 'id,kind,first_name,last_name,email,phone,contractor,user_id,extra,active';
async function loadPeople() {
  if (S.readonly) return;
  try {
    S.people = await S.cloud.fetchAll('people', `select=${PERSON_SEL}&order=first_name,last_name,id`);
    const f = await S.cloud.loadSetting('people_fields');
    S.peopleFields = (Array.isArray(f) ? f : []).map(x => { const [key, label, type] = String(x).split('|'); return {key, label, type: type || 'text'}; })
      .filter(x => x.key && x.label);
    S.peopleOk = true;
  } catch (e) { if (e instanceof AuthError) throw e; S.peopleOk = !(e && /people|PGRST205/.test(String(e.message || e))); }
}
const personName = p => [p.first_name, p.last_name].map(x => norm(x)).filter(Boolean).join(' ') || '—';
function waPhone(phone) {                   // 050-123 4567 → 972501234567
  let d = String(phone || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('0')) d = '972' + d.slice(1);
  return d;
}
const telPhone = phone => String(phone || '').replace(/[^\d+]/g, '');
function personFor(name) {
  const n = norm(name); if (!n) return null;
  const act = (S.people || []).filter(p => p.active !== false);
  return act.find(p => same(p.contractor, n)) || act.find(p => same(personName(p), n)) || null;
}
function contactLinks(p) {
  const tel = telPhone(p.phone), wa = waPhone(p.phone), em = norm(p.email);
  return `${tel ? `<a class="cl call" href="tel:${esc(tel)}">📞 התקשר</a>` : ''}${wa ? `<a class="cl wa" target="_blank" rel="noopener" href="https://wa.me/${wa}">WhatsApp</a>` : ''}${em ? `<a class="cl mail" href="mailto:${esc(em)}">✉ אימייל</a>` : ''}`;
}
function personSheet(p, ticketMsg = '') {
  const rows = [['תפקיד', p.kind], ['טלפון', p.phone], ['אימייל', p.email], ['קבלן מבצע', p.contractor]]
    .concat((S.peopleFields || []).map(f => [f.label, (p.extra || {})[f.key]])).filter(([, v]) => norm(v));
  const s = sheet(`<h3>${esc(personName(p))}</h3><div class="pinfo">${rows.map(([k, v]) => `<div><span>${esc(k)}</span><b dir="auto">${esc(v)}</b></div>`).join('')}</div>
    ${ticketMsg && waPhone(p.phone) ? `<a class="cl wa sendt" target="_blank" rel="noopener" href="https://wa.me/${waPhone(p.phone)}?text=${encodeURIComponent(ticketMsg)}">שלח את הטיקט ל${esc(personName(p))}</a>` : ''}
    <div class="clinks">${contactLinks(p)}</div><div class="btns"><button class="btn" id="pclose">סגור</button></div>`);
  s.querySelector('#pclose').onclick = closeSheet;
  s.querySelectorAll('a.cl').forEach(a => a.addEventListener('click', () => setTimeout(closeSheet, 300)));
}
async function contactSheet(name, label = 'קבלן מבצע') {
  if (!name) { toast(`השדה «${label}» ריק`); return; }
  const p = personFor(name);
  if (!p) { toast(`אין פרטי קשר ל-«${name}». המנהל מוסיף אותם ב«עובדים» בתוכנית במחשב.`, 4500); return; }
  if (!S.readonly) { try { await loadWaSetting(); } catch {} }
  personSheet(p, S.card ? message(values()) : '');       // 1.43: «שלח את הטיקט ל…» — straight to this person
}
// ───────────── 1.62 / 11.41: «מי כונן היום» — the date of the duty (07:00 – 07:00) and everybody on duty that day ─────────────
const DUTY_CHANGE_HOUR = 7;                       // before 07:00 it is still yesterday's duty
const HE_DAYS = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];
function dutyDayNow() { const d = new Date(Date.now() - DUTY_CHANGE_HOUR * 3600e3); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function dutyName(p) { const n = personName(p); return n !== '—' ? n : (norm(p.contractor) || '—'); }
async function todayDutyData() {
  try {
    const r = await S.cloud.rpc('duty_today');                     // SQL 28: for everybody, a technician too
    if (r && typeof r === 'object' && !Array.isArray(r)) return r;
  } catch (e) {
    if (e instanceof OfflineError || e instanceof AuthError) throw e;
    if (!(e.status === 404 || e.code === 'PGRST202' || e.code === '42883')) throw e;
  }
  if (isTech()) return {missing: true};                            // a technician reads «עובדים» only through SQL 28
  const day = dutyDayNow();
  const slots = await S.cloud.fetchAll('duty_slots', `select=day,slot,person_id,note&day=eq.${day}&order=slot`);
  const sp = await S.cloud.fetchAll('duty_special', `select=day,kind,name&day=eq.${day}`).catch(() => []);
  if (!S.people) await loadPeople();
  const by = new Map((S.people || []).map(p => [+p.id, p]));
  return {day, special: sp[0] || null, people: slots.filter(x => x.person_id).map(x => ({...(by.get(+x.person_id) || {}), slot: x.slot, note: x.note}))};
}
function dutyTitle(iso, special) {
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number), dt = new Date(y, m - 1, d), nx = new Date(y, m - 1, d + 1);
  const sp = special && (special.name || special.kind) ? ` · ${special.name || special.kind}` : '';
  return [`יום ${HE_DAYS[dt.getDay()]} ${pad(d)}/${pad(m)}/${y}${sp}`,
          `כוננות משעה ${pad(DUTY_CHANGE_HOUR)}:00 עד ${pad(DUTY_CHANGE_HOUR)}:00 ביום ${pad(nx.getDate())}/${pad(nx.getMonth() + 1)}`];
}
async function todayDutySheet() {
  if (S.readonly) { toast('אין חיבור — «מי כונן היום» זמין רק כשמחוברים'); return; }
  const [t0, h0] = dutyTitle(dutyDayNow());
  const s = sheet(`<h3>מי כונן היום</h3><div class="dutyday" id="dday">${esc(t0)}</div><div class="dutyhours" id="dhours">${esc(h0)}</div>
    <div id="dlist"><div class="loading">טוען…</div></div><div class="btns"><button class="btn wa" id="dshare" disabled>📷 שלח צילום</button><button class="btn" id="dclose">סגור</button></div>`);
  s.querySelector('#dclose').onclick = closeSheet;
  let d;
  try { d = await todayDutyData(); }
  catch (e) {
    if (e instanceof AuthError) { closeSheet(); sessionEnded(); return; }
    if ($('#dlist')) $('#dlist').innerHTML = `<div class="loading">${e instanceof OfflineError ? 'אין חיבור לשרת' : 'לא נטען: ' + esc(e.message || e)}</div>`;
    return;
  }
  if (!$('#dlist')) return;                                         // closed meanwhile
  if (d.missing) { $('#dlist').innerHTML = '<div class="loading">המנהל צריך להריץ פעם אחת את 28_duty_today.sql בשרת.</div>'; return; }
  const [t, h] = dutyTitle(d.day, d.special);
  $('#dday').textContent = t; $('#dhours').textContent = h;
  const ps = [...(d.people || [])].sort((a, b) => (+a.slot || 0) - (+b.slot || 0));
  $('#dlist').innerHTML = ps.map(p => `<div class="person duty"><div class="pmain"><b>${esc(dutyName(p))}</b>
      ${p.phone ? `<span dir="ltr" class="ph">${esc(p.phone)}</span>` : ''}${norm(p.note) ? `<span class="dnote">${esc(p.note)}</span>` : ''}</div>
      <div class="clinks">${contactLinks({phone: p.phone})}</div></div>`).join('') || '<div class="loading">אין כוננים בלוח ליום הזה.</div>';
  const sh = $('#dshare');                                          // 1.64 / 11.43: one picture to whoever you choose
  if (sh && ps.length) { sh.disabled = false; sh.onclick = () => shareDutyPicture(t, h, ps); }
}
function dutyPicture(title, hours, ps) {
  const W = 720, pad = 28, rowH = 92, cv = document.createElement('canvas');
  const H = pad + 50 + 36 + ps.length * (rowH + 12) + pad;
  cv.width = W * 2; cv.height = H * 2;
  const g = cv.getContext('2d'); g.scale(2, 2); g.direction = 'rtl'; g.textAlign = 'right';
  const font = (w, px) => `${w} ${px}px "Segoe UI", Arial, sans-serif`;
  g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
  g.fillStyle = '#263445'; g.font = font(700, 30); g.fillText(title, W - pad, pad + 32);
  g.fillStyle = '#6b7785'; g.font = font(400, 20); g.fillText(hours, W - pad, pad + 72);
  let y = pad + 96;
  for (const p of ps) {
    g.fillStyle = '#f4f6f8'; g.strokeStyle = '#dde3e9'; g.lineWidth = 1.5;
    g.beginPath(); g.roundRect ? g.roundRect(pad, y, W - 2 * pad, rowH, 12) : g.rect(pad, y, W - 2 * pad, rowH); g.fill(); g.stroke();
    g.fillStyle = '#263445'; g.font = font(700, 26); g.textAlign = 'right'; g.fillText(dutyName(p), W - pad - 18, y + 38);
    if (p.phone) { g.font = font(400, 22); g.textAlign = 'left'; g.direction = 'ltr'; g.fillText(p.phone, pad + 18, y + 74); g.direction = 'rtl'; g.textAlign = 'right'; }
    if (norm(p.note)) { g.fillStyle = '#8a6d1a'; g.font = font(400, 20); g.fillText(p.note, W - pad - 18, y + 74); }
    y += rowH + 12;
  }
  return cv;
}
async function shareDutyPicture(title, hours, ps) {
  const cv = dutyPicture(title, hours, ps);
  const blob = await new Promise(r => cv.toBlob(r, 'image/png'));
  const files = [new File([blob], 'konenut.png', {type: 'image/png'})];
  if (canShareFiles(files)) {
    try { await navigator.share({files}); return true; } catch (e) { if (e && e.name === 'AbortError') return false; }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'konenut.png'; a.click();   // no share — download
  toast('התמונה נשמרה — שלח אותה ב-WhatsApp');
  return false;
}
function renderPeople() {
  S.view = 'people'; S.card = null; S.pick = null; track(); guard();
  if ($('#pickbar')) $('#pickbar').remove();
  S.pq = S.pq || ''; S.pkind = S.pkind || 'all';
  app().innerHTML = `<div class="screen">
    <div class="top"><div class="toprow"><div class="title"><button class="back" id="pback">→</button><span>עובדים</span></div></div></div>
    ${S.peopleOk === false ? '<div class="banner grey">הטבלה «עובדים» עוד לא קיימת בשרת (16_people.sql).</div>' : ''}
    <input id="pq" class="search" type="search" placeholder="🔍  חיפוש: שם, טלפון, קבלן…" value="${esc(S.pq)}">
    <div class="chips" id="pkinds"></div><div class="count" id="pcount"></div><div class="list" id="plist"></div></div>`;
  $('#pback').onclick = () => history.back();
  $('#pq').oninput = e => { S.pq = e.target.value; renderPeopleBody(); };
  renderPeopleBody();
  if (!S.readonly) loadPeople().then(() => { if (S.view === 'people') renderPeopleBody(); saveCache(); }).catch(() => {});
}
function renderPeopleBody() {
  const all = (S.people || []).filter(p => p.active !== false);
  const kinds = ['all', ...new Set(['קבלן', 'משתמש', 'מפקח', 'אחר', ...all.map(p => norm(p.kind)).filter(Boolean)])];
  $('#pkinds').innerHTML = kinds.map(k => `<button class="chip ${S.pkind === k ? 'on' : ''}" data-k="${esc(k)}">${k === 'all' ? 'הכל' : esc(k)} <b>${k === 'all' ? all.length : all.filter(p => norm(p.kind) === k).length}</b></button>`).join('');
  $('#pkinds').querySelectorAll('[data-k]').forEach(b => b.onclick = () => { S.pkind = b.dataset.k; renderPeopleBody(); });
  const words = norm(S.pq).toLowerCase().split(/\s+/).filter(Boolean);
  const text = p => [personName(p), p.kind, p.phone, p.email, p.contractor, ...Object.values(p.extra || {})].join(' ').toLowerCase();
  const rows = all.filter(p => (S.pkind === 'all' || norm(p.kind) === S.pkind) && words.every(w => text(p).includes(w)))
    .sort((a, b) => personName(a).localeCompare(personName(b), 'he'));
  $('#pcount').textContent = `${rows.length} עובדים`;
  $('#plist').innerHTML = rows.map(p => `<div class="person" data-id="${p.id}"><div class="pmain"><b>${esc(personName(p))}</b>
      <span>${esc([p.kind, p.contractor && !same(p.contractor, personName(p)) ? 'קבלן: ' + p.contractor : ''].filter(Boolean).join(' · '))}</span>
      <span dir="ltr" class="ph">${esc(p.phone || '')}</span></div><div class="clinks">${contactLinks(p)}</div></div>`).join('') ||
    `<div class="loading">${S.readonly ? 'אין נתונים במצב לא מקוון' : 'אין עובדים להצגה'}</div>`;
  $('#plist').querySelectorAll('.person').forEach(el => el.querySelector('.pmain').onclick = () => {
    const p = (S.people || []).find(x => x.id === +el.dataset.id); if (p) personSheet(p); });
}
// ───────────── 1.40 / 10.67: long press on a ticket — the same actions as the right click on the computer ─────────────
const DUP_SKIP = new Set(['fdt', 'entry_date', 'status', 'contractor', 'escalation_date', 'close_type', 'infrastructure',
                          'close_date', 'solution', 'notes']);
const WA_MULTI_SEP = '\n\n\u200f= = = = = = = = = = = = = = =\n\n';     // several tickets in one message
const STATUS_MENU = ['בהמתנה', 'בעבודה', 'המשך טיפול', 'FINISH'];
function longPress(el, fn, ms = 550) {
  let t = null, x = 0, y = 0;
  const stop = () => { clearTimeout(t); t = null; };
  el.addEventListener('pointerdown', e => { x = e.clientX; y = e.clientY; stop(); el._lp = false; t = setTimeout(() => { t = null; if (!el.isConnected || sheetOpen()) return; el._lp = true; fn(); }, ms); });   // 1.72: not after the screen changed
  el.addEventListener('pointermove', e => { if (t && Math.hypot(e.clientX - x, e.clientY - y) > 10) stop(); });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach(k => el.addEventListener(k, stop));
  el.addEventListener('contextmenu', e => { e.preventDefault(); if (!el._lp) { stop(); el._lp = true; fn(); } });
}
function statusValues() {
  return STATUS_MENU.concat(lookupValues('status').filter(v => stClass({status: v, close_date: ''}) === 'other' && !STATUS_MENU.includes(v)));
}
const recsMessage = rs => rs.map(r => message(r)).join(WA_MULTI_SEP);
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); return true; }
  catch { const ta = document.createElement('textarea'); ta.value = t; document.body.appendChild(ta); ta.select();
          const ok = document.execCommand('copy'); ta.remove(); return ok; }
}
async function copyRecs(rs) {
  if (!S.readonly) loadWaSetting().catch(() => {});
  S.copied = rs.map(r => ({...r}));
  await copyText(recsMessage(rs));
  toast(rs.length > 1 ? `הועתקו ${rs.length} טיקטים` : `הועתק טיקט ${rs[0].fdt}`);
}
async function sendRecs(rs, person) {
  const num = person ? waPhone(person.phone) : '';
  const t = recsMessage(rs);           // 1.43: no waiting here — a window opened after a network wait may be blocked
  if (!S.readonly) loadWaSetting().catch(() => {});
  if (t) window.open(`https://wa.me/${num}?text=` + encodeURIComponent(t), '_blank');
}
function rowMenu(id) {
  const r = S.recs.get(id); if (!r) return;
  const ro = S.readonly || isTech();
  const s = sheet(`<h3>טיקט ${esc(r.fdt)}</h3><p class="sub">${esc([r.city, r.street, r.house].filter(Boolean).join(' '))}</p>
    <div class="menu">
      <button class="mi" data-m="open">פתח</button>
      <button class="mi" data-m="copy">העתק</button>
      ${personFor(r.contractor) && waPhone(personFor(r.contractor).phone) ? `<button class="mi wa" data-m="sendc">שלח לקבלן: ${esc(personName(personFor(r.contractor)))}</button>` : ''}
      <button class="mi wa" data-m="send">שלח ב-WhatsApp… (בחירת איש קשר)</button>
      ${ro ? (S.readonly ? '' : '<button class="mi" data-m="status">סטטוס ‹</button>') : '<button class="mi" data-m="dup">שכפל לטיקט חדש</button><button class="mi" data-m="status">סטטוס ‹</button><button class="mi" data-m="contr">קבלן מבצע ‹</button>'}
      ${isTech() ? '' : '<button class="mi" data-m="pick">☑ בחר כמה טיקטים</button>'}
    </div><div class="btns"><button class="btn" data-m="close">ביטול</button></div>`);
  s.querySelectorAll('[data-m]').forEach(b => b.onclick = () => {
    const m = b.dataset.m; closeSheet();
    if (m === 'open') openCard(id);
    else if (m === 'copy') copyRecs([r]);
    else if (m === 'send') sendRecs([r]);
    else if (m === 'sendc') sendRecs([r], personFor(r.contractor));
    else if (m === 'dup') { openCard(null, r); faultChanged(); }
    else if (m === 'status') statusMenu([r]);
    else if (m === 'contr') contractorMenu([r]);
    else if (m === 'pick') { S.pick = new Set([id]); renderListBody(); }
  });
}
function pickSheet(title, values, current) {
  return new Promise(res => {
    const s = sheet(`<h3>${esc(title)}</h3><div class="menu">${values.map((v, i) =>
      `<button class="mi${same(v, current) ? ' cur' : ''}" data-i="${i}">${same(v, current) ? '✓ ' : ''}${esc(v)}</button>`).join('')}</div>
      <div class="btns"><button class="btn" data-i="-1">ביטול</button></div>`);
    closeSheet.cb = () => res(null);
    s.querySelectorAll('[data-i]').forEach(b => b.onclick = () => { closeSheet.cb = null; closeSheet(); const i = +b.dataset.i; res(i >= 0 ? values[i] : null); });
  });
}
async function statusMenu(rs) {
  const v = await pickSheet(rs.length > 1 ? `סטטוס — ${rs.length} טיקטים` : 'סטטוס', statusValues(), rs.length === 1 ? rs[0].status : null);
  if (v) await setStatusRecs(rs, v);
}
async function contractorMenu(rs) {
  const vals = lookupValues('contractor');
  if (!vals.length) return info('קבלן מבצע', 'רשימת הקבלנים ריקה.');
  const v = await pickSheet(rs.length > 1 ? `קבלן מבצע — ${rs.length} טיקטים` : 'קבלן מבצע', vals, rs.length === 1 ? rs[0].contractor : null);
  if (v) await setContractorRecs(rs, v);
}
async function changeRecs(rs, change, title) {
  // change(rec) → {col: value}; saved one by one like a card save (history, parallel changes). Returns the saved count.
  if (S.readonly || !rs.length) return 0;
  const busy = [...new Set(rs.flatMap(r => othersOn(r.id).filter(([, ed]) => ed).map(([n]) => n)))];
  if (busy.length && !await ask(title, `${busy.join(', ')} עורך/ת כרגע ${rs.length > 1 ? 'חלק מהטיקטים האלה' : 'את הטיקט הזה'}.\nלשנות בכל זאת?`, 'שנה', 'ביטול', true)) return 0;
  let n = 0;
  for (const r0 of rs) {
    const r = S.recs.get(r0.id) || r0, upd = change(r);
    const before = Object.fromEntries(COLS.map(c => [c, r[c]])), after = {...before, ...upd};
    const changed = COLS.filter(c => norm(after[c]) !== norm(before[c]));
    if (!changed.length) continue;
    try {
      const res = await saveChanges({id: r.id, rec: r, before}, after, changed);
      if (res) n++;
    } catch (e) {
      if (e instanceof AuthError) { sessionEnded(); return n; }
      if (e && e.deleted) continue;
      await info(title, errText(e)); break;
    }
  }
  return n;
}
async function setStatusRecs(rs, status) {
  const fin = stClass({status, close_date: ''}) === 'finish', now = nowText();
  if (fin && isTech()) {                  // 1.73: a technician closes only through «סגור תקלה» (photo + GPS)
    const r = rs.find(x => stClass(x) !== 'finish'); if (!r) return renderListBody();
    toast('לסגירה — «✓ סגור תקלה» (תמונה + מיקום)', 3500); openCard(r.id); setTimeout(() => { if (S.card && S.card.id === r.id) closeByTech(); }, 300); return;
  }
  const n = await changeRecs(rs, r => fin ? {status, close_date: norm(r.close_date) ? r.close_date : now} : {status, close_date: ''}, 'שינוי סטטוס');
  if (!n) return renderListBody();
  toast(`סטטוס ${status}: ${n} טיקטים`);
  if (fin) {
    const need = COLS.filter(c => reqFields().close.has(LABEL[c]));
    const miss = rs.map(r => S.recs.get(r.id) || r).map(r => [r.fdt, need.filter(c => !norm(r[c])).map(c => LABEL[c])]).filter(x => x[1].length);
    if (miss.length) await info('FINISH', 'נסגר, אבל חסרים שדות לסגירה:\n\n' + miss.slice(0, 10).map(([f, l]) => `טיקט ${f}: ${l.join(', ')}`).join('\n'));
  }
  renderListBody();
}
async function setContractorRecs(rs, name) {
  const today = nowText().slice(0, 10);
  const n = await changeRecs(rs, r => {
    const bump = norm(r.escalation_date) ? r.escalation_date : today;
    const upd = {contractor: name, escalation_date: bump};
    const st = autoStatus(r.status, name, bump, r.close_date, false);
    if (st) upd.status = st;
    return upd;
  }, 'קבלן מבצע');
  if (n) toast(`קבלן מבצע ${name}: ${n} טיקטים`);
  renderListBody();
}
// selection of several tickets
function togglePick(id) {
  if (!S.pick) return;
  if (S.pick.has(id)) S.pick.delete(id); else S.pick.add(id);
  renderListBody();
}
function pickedRecs() { return [...(S.pick || [])].map(id => S.recs.get(id)).filter(Boolean); }
function renderPickBar() {
  let bar = $('#pickbar');
  if (!S.pick || S.view !== 'list') { if (bar) bar.remove(); if ($('#new')) $('#new').classList.remove('hidden'); return; }
  if (!bar) { bar = document.createElement('div'); bar.id = 'pickbar'; bar.className = 'pickbar'; document.body.appendChild(bar); }
  if ($('#new')) $('#new').classList.add('hidden');
  const n = S.pick.size, ro = S.readonly, dis = n ? '' : 'disabled';
  bar.innerHTML = `<div class="pk-top"><b>${n} נבחרו</b><button class="pk-x" data-p="x">✕ סיום</button></div>
    <div class="pk-btns"><button data-p="copy" ${dis}>העתק</button><button class="wa" data-p="send" ${dis}>שלח</button>
    ${ro ? '' : `<button data-p="status" ${dis}>סטטוס</button><button data-p="contr" ${dis}>קבלן</button>`}</div>`;
  bar.querySelectorAll('[data-p]').forEach(b => b.onclick = async () => {
    const p = b.dataset.p, rs = pickedRecs();
    if (p === 'x') { S.pick = null; renderListBody(); return; }
    if (!rs.length) return;
    if (p === 'copy') copyRecs(rs);
    else if (p === 'send') sendRecs(rs);
    else if (p === 'status') statusMenu(rs);
    else if (p === 'contr') contractorMenu(rs);
  });
}
function openWaze() {
  const url = wazeUrl(values());
  if (!url) { toast('אין כתובת: מלא «רחוב»'); return; }
  window.open(url, '_blank');
}
function message(v) {             // same as the desktop (10.25): only fields with V (admin's choice), table order
  const off = new Set(S.waOff || []), lines = [];
  const cols = COLS.filter(c => !off.has(LABEL[c]));    // 1.21 / 10.33: a field with V goes also when empty
  // no icon: WhatsApp Web/Desktop turns emoji that come through wa.me into «�»; RLM keeps the line on the right
  if (cols.includes('fdt') && norm(v.fdt)) lines.push(`*מס' טיקט: ${norm(v.fdt)}*`, '\u200f━━━━━━━━━━━━');
  for (const c of cols) {
    if (c === 'fdt') continue;
    const parts = String(v[c]).split('\n').map(x => x.trim()).filter(Boolean);
    let first = parts[0] || '';
    if (first && !/[\u0590-\u05ff]/.test(first)) first = '\u2066' + first + '\u2069';     // date / code keeps its own order
    lines.push(first ? `*${LABEL[c]}:* ${first}` : `*${LABEL[c]}:*`, ...parts.slice(1).map(x => '\u200f' + x));   // *…* = bold in WhatsApp
  }
  const pl = placeLines(v, v.id != null ? v.id : (S.card ? S.card.id : null));     // 1.53: Waze links
  if (pl.length) lines.push(...(lines.length ? ['\u200f━━━━━━━━━━━━'] : []), ...pl);
  return lines.join('\n'); }
function closeCheck(v) { try { const o = JSON.parse((v && v.close_check) || ''); return o && typeof o === 'object' ? o : null; } catch { return null; } }
function placeLines(v, id) {       // 1.53 / 11.20: the cabinet, the place of the fault, the latest earlier fault of the cabinet
  const out = [], key = resolveCab(v.site, v.cabinet), cr = key && S.cabs ? S.cabs.get(key) : null, cp = cr ? parseGeo(cr.geo) : null;
  if (cp) out.push(`*מיקום הארונית:* ${wazeLL(cp)}`);
  const own = parseGeo(v.fault_geo || '');
  if (own) out.push(`*מקום התקלה:* ${norm(v.fault_place) ? norm(v.fault_place) + ' — ' : ''}${wazeLL(own)}`);
  const ck = closeCheck(v);                                    // 1.66: what the technician corrected on the spot
  if (ck && ck.fixes && ck.fixes.length) out.push('*תוקן בשטח:* ' + ck.fixes.map(([l, a, b]) => `${l} ${a || '—'} ← ${b || '—'}`).join(', '));
  const past = key && S.recs ? pastFaults(key, id).filter(r => parseGeo(r.fault_geo)) : [];
  if (past.length && !own) { const r = past[0];
    out.push(`*תקלה קודמת בארונית (${(r.entry_date || '').slice(0, 10)}):* ${r.fault_place ? r.fault_place + ' — ' : ''}${wazeLL(parseGeo(r.fault_geo))}`); }
  return out;
}
// 1.45: photos with the message — shrunk on the phone, then shared to WhatsApp (the group is chosen there)
async function shrinkImage(file, max = 1600, q = 0.8) {
  try {
    const bmp = await createImageBitmap(file, {imageOrientation: 'from-image'});
    const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round(bmp.width * k)); cv.height = Math.max(1, Math.round(bmp.height * k));
    cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
    const blob = await new Promise(r => cv.toBlob(r, 'image/jpeg', q));
    if (!blob) return file;
    return new File([blob], String(file.name || 'photo').replace(/\.[^.]+$/, '') + '.jpg', {type: 'image/jpeg'});
  } catch { return file; }
}
const canShareFiles = files => !!(navigator.share && navigator.canShare && navigator.canShare({files}));
// 1.46 / 10.76: the ticket's group (נשלח בקבוצה) + groups that also want the closing (⚙ «קבוצות» on the computer)
function closeTargets(group) {
  const g = norm(group), out = g ? [g] : [];
  for (const x of S.closeGroups || []) {
    const i = String(x).indexOf('|'); if (i < 0) continue;
    const a = norm(String(x).slice(0, i)), b = norm(String(x).slice(i + 1));
    if (g && b && groupKey(a) === groupKey(g) && !out.some(o => groupKey(o) === groupKey(b))) out.push(b);
  }
  return out;
}
// 1.58 / 11.27: the invite link of a group (⚙ «קבוצות» on the computer) — the group opens itself
const GROUP_LINK_RX = /https?:\/\/chat\.whatsapp\.com\/(?:invite\/)?[A-Za-z0-9_-]{10,}/i;
function groupLinkOf(group) {
  const k = groupKey(group); if (!k) return '';
  for (const x of S.groupLinks || []) {
    const i = String(x).indexOf('|'); if (i < 0) continue;
    const m = String(x).slice(i + 1).match(GROUP_LINK_RX);
    if (m && groupKey(String(x).slice(0, i)) === k) return m[0].replace(/^http:/i, 'https:');
  }
  return '';
}
const groupTitle = g => String(g || '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
async function whatsapp(msgIn, head, groupIn, tidIn, opts = {}) {
  if (!S.readonly) { try { await loadWaSetting(); saveCache(); } catch {} }   // newest choice of the admin
  const msg = typeof msgIn === 'string' ? msgIn : message(values());
  const targets = closeTargets(typeof groupIn === 'string' ? groupIn : (S.card ? values().sent_group : ''));
  let files = (opts.files || []).slice(), kept = !!opts.kept;     // 1.66: the photos of the closing are there already (and kept)
  const tid = tidIn != null ? tidIn : (S.card && S.card.id != null ? S.card.id : null);   // 1.65: keep the photos in the ticket too
  const keepOk = tid != null && !S.readonly && S.photosOk === true;   // known only after the card listed its photos
  const s = sheet(`<h3>${esc(head || 'הודעה ל-WhatsApp')}</h3><p style="color:#6b7785;font-size:12.5px;margin-bottom:6px">${esc(opts.note || 'השדות בהודעה נקבעים על ידי המנהל (סימוני V בתוכנית במחשב).')}</p><textarea id="wamsg" dir="rtl">${esc(msg)}</textarea>
    <div class="photos"><label class="btn photo">📷 הוסף תמונות<input type="file" id="waphotos" accept="image/*" multiple hidden></label><div class="thumbs" id="thumbs"></div>${keepOk ? '<label class="keepph"><input type="checkbox" id="wakeep" checked> לשמור את התמונות גם בטיקט</label>' : ''}</div>
    ${targets.length ? `<div class="targets">${targets.map((g, i) => `<button class="btn wa tgt" data-t="${i}">שלח לקבוצה: ${esc(groupTitle(g))}${groupLinkOf(g) ? ' 🔗' : ''}</button>`).join('')}
      <p class="hint">${targets.some(groupLinkOf) ? '🔗 — הקבוצה נפתחת בעצמה, ההודעה מועתקת: לחץ בשדה ההודעה ← הדבק ← שלח. ' : ''}${targets.some(g => !groupLinkOf(g)) ? 'בלי 🔗 — שם הקבוצה מועתק, ב-WhatsApp אפשר להדביק אותו בחיפוש.' : ''}${targets.length > 1 ? ' יש לשלוח לכל הקבוצות.' : ''}</p></div>` : ''}
    <div class="btns"><button class="btn wa" id="wasend">${targets.length ? 'שלח (בחירה)' : 'שלח'}</button><button class="btn" id="wacopy">העתק</button><button class="btn" id="waclose">סגור</button></div>`);
  const keep = async () => {                // 1.65: once, in the background — the share must start at the tap
    if (kept || !files.length || !keepOk || !(s.querySelector('#wakeep') || {}).checked) return;
    kept = true;
    const list = files.slice();
    uploadPhotos(tid, list).then(() => { toast(`${list.length} תמונות נשמרו בטיקט`); if (S.card && S.card.id === tid) photoBox(); })
      .catch(e => { kept = false; toast('התמונות לא נשמרו בטיקט: ' + (e.message || e), 5000); });
  };
  const sendTo = async (t, group) => {      // files → share sheet of the phone; text only → WhatsApp contact picker
    setTimeout(keep, 0);
    const link = group && !files.length ? groupLinkOf(group) : '';
    if (link) {                               // 1.58: the group opens by its link, the message waits on the clipboard
      let copied = true;
      try { await navigator.clipboard.writeText(t); } catch { copied = false; }
      window.open(link, '_blank');
      toast(copied ? 'ההודעה הועתקה — בקבוצה: הדבק ← שלח' : 'הקבוצה נפתחת — העתק את ההודעה ידנית', 5000);
      return true;
    }
    if (group) { try { navigator.clipboard.writeText(groupTitle(group)).catch(() => {}); } catch {} }
    if (files.length) {
      if (canShareFiles(files)) {
        try { await navigator.share({files, text: t}); return true; }
        catch (e) { if (!(e && e.name === 'AbortError')) toast('השיתוף נכשל: ' + (e && e.message || e), 4000); return false; }
      }
      toast('הטלפון לא מאפשר לשלוח תמונות מכאן — ההודעה נשלחת, צרף את התמונות ב-WhatsApp', 5000);
    }
    if (t) window.open('https://wa.me/?text=' + encodeURIComponent(t), '_blank');
    return true;
  };
  s.querySelectorAll('[data-t]').forEach(b => b.onclick = async () => {
    const g = targets[+b.dataset.t];
    if (await sendTo($('#wamsg').value.trim(), g)) { b.classList.add('done'); b.textContent = '✓ נשלח: ' + groupTitle(g); }
  });
  const thumbs = () => {
    s.querySelector('#thumbs').innerHTML = files.map((f, i) => `<span class="th"><img src="${URL.createObjectURL(f)}" alt=""><button data-x="${i}">✕</button></span>`).join('');
    s.querySelectorAll('[data-x]').forEach(b => b.onclick = () => { files.splice(+b.dataset.x, 1); thumbs(); });
    s.querySelector('#wasend').textContent = (files.length ? `שלח עם ${files.length} תמונות` : 'שלח') + (targets.length ? ' (בחירה)' : '');
  };
  if (files.length) thumbs();
  s.querySelector('#waphotos').onchange = async e => {
    const add = [...(e.target.files || [])];
    e.target.value = '';
    if (!add.length) return;
    toast('מכין תמונות…');
    for (const f of add) files.push(await shrinkImage(f));
    thumbs();
  };
  s.querySelector('#wasend').onclick = async () => { if (await sendTo($('#wamsg').value.trim(), '')) closeSheet(); };
  s.querySelector('#wacopy').onclick = async () => { try { await navigator.clipboard.writeText($('#wamsg').value.trim()); toast('הטקסט הועתק'); } catch { $('#wamsg').select(); document.execCommand('copy'); toast('הטקסט הועתק'); } };
  s.querySelector('#waclose').onclick = closeSheet;
}
async function showHistory(id) {       // 1.70: «יומן שינויים» — a card per change, old crossed out, new bold
  if (S.readonly) return info('יומן שינויים', 'לא זמין במצב לא מקוון.');
  let entries;
  try { entries = await S.cloud.ticketHistory(id); } catch (e) { return info('יומן שינויים', errText(e)); }
  const hidden = new Set(['close_check', 'version', 'updated_at', 'updated_by']);
  const val = (row, c) => DATE_COLS.has(c) ? serverDateText((row || {})[c]) : norm((row || {})[c]);
  const cut = t => t.length > 60 ? t.slice(0, 59) + '…' : t;
  const card = e => {
    const phone = e.action === 'update' && (e.changed || []).includes('close_check') && norm((e.new_row || {}).close_check);
    const badge = phone ? '<span class="hb ok">📱 נסגר בטלפון</span>' : e.action === 'insert' ? '<span class="hb new">➕ נוצר</span>'
      : e.action === 'delete' ? '<span class="hb del">🗑 נמחק</span>' : '';
    const rows = e.action !== 'update' ? [] : (e.changed || []).filter(c => LABEL[c] && !hidden.has(c)).map(c => {
      const a = val(e.old_row, c), b = val(e.new_row, c);
      if (c === 'fault_geo') return `<div class="hr"><span class="hl">${esc(LABEL[c])}</span><b>${!a ? 'נקבעה' : !b ? 'נמחקה' : 'עודכנה'}</b></div>`;
      return `<div class="hr"><span class="hl">${esc(LABEL[c])}</span>${a ? `<s>${esc(cut(a))}</s>` : '<i>—</i>'} ← ${b ? `<b>${esc(cut(b))}</b>` : '<i>—</i>'}</div>`;
    });
    return `<div class="hcard"><div class="hh"><b>👤 ${esc(userName(e.by_user))}</b> <bdi dir="ltr">${esc(localTime(e.at))}</bdi> ${badge}</div>${rows.join('')}</div>`;
  };
  const html = entries.length ? entries.map(card).join('') : '<p>אין רישומים ביומן.</p>';
  const s = sheet(`<h3>🕘 יומן שינויים</h3><div class="hcards">${html}</div><div class="btns"><button class="btn" id="hclose">סגור</button></div>`);
  s.querySelector('#hclose').onclick = closeSheet;
}
async function pushLast() {        // 1.51: the last push that reached this phone (written by sw.js)
  try { const c = await caches.open('tm-diag'); const r = await c.match('diag-last-push'); return r ? await r.json() : null; } catch { return null; }
}
async function pushPanel() {       // 1.48: in ⚙ — on / test / off
  const st = await pushState(), p = $('#pstate'), b = $('#pbtns');
  if (!p || !b) return;
  p.textContent = '🔔 התראות: ' + ({on: 'פעילות ✓', off: 'כבויות', denied: 'חסומות בדפדפן', unsupported: isIOS() ? 'רק מהאפליקציה במסך הבית' : 'אין תמיכה בדפדפן הזה'}[st]);
  const last = await pushLast();
  const lp = $('#plast');
  if (lp) lp.textContent = last ? `התראה אחרונה שהגיעה לטלפון: ${new Date(last.at).toLocaleString('he-IL')} — ${last.title || ''} ${last.shown ? '✓ הוצגה' : '✗ ' + (last.error || 'לא הוצגה')}`
                                : 'התראה אחרונה שהגיעה לטלפון: עדיין לא הגיעה';
  b.innerHTML = st === 'on' ? '<button class="btn" id="ptest">שלח בדיקה</button><button class="btn" id="plocal">בדיקה מקומית</button><button class="btn" id="poff">כבה התראות</button>'
    : (st === 'unsupported' ? '' : '<button class="btn dark" id="pon">הפעל התראות</button>');
  const run = async (fn, ok) => { b.querySelectorAll('button').forEach(x => x.disabled = true); try { await fn(); if (ok) toast(ok); } catch (e) { info('התראות', e.message || errText(e)); } pushPanel(); };
  if ($('#pon')) $('#pon').onclick = () => run(pushEnable, 'ההתראות הופעלו ✓');
  if ($('#poff')) $('#poff').onclick = () => run(pushDisable, 'ההתראות כבויות');
  if ($('#plocal')) $('#plocal').onclick = () => run(async () => {     // 1.51: does this phone show our notifications at all?
    const r = await navigator.serviceWorker.ready;
    await r.showNotification('בדיקה מקומית ✓', {body: 'הטלפון מציג התראות של האפליקציה.', tag: 'tm-local', icon: 'icons/icon-192.png'});
  }, 'נשלחה בדיקה מקומית');
  if ($('#ptest')) $('#ptest').onclick = () => run(async () => {
    const r = await S.cloud.fn('push', {action: 'test'});
    if (!r || !r.sent) throw new Error('הבדיקה לא הגיעה לטלפון' + (r && r.errors && r.errors.length ? ': ' + r.errors.join(', ') : '.'));
  }, 'נשלחה בדיקה — ההתראה תגיע בעוד רגע');
}
function settings() {
  const email = S.cloud.user.email || S.session.email || '';
  const s = sheet(`<div class="set"><h3>הגדרות</h3>
    <p><b>${esc(myName())}</b> (${esc(email)})</p><p>תפקיד: ${S.role === 'admin' ? 'מנהל' : isTech() ? 'טכנאי' : 'משתמש'}</p>
    <p>מצב: ${S.readonly ? 'לא מקוון — קריאה בלבד' : 'מחובר'}</p><p>גרסה: ${APP_VERSION}</p>
    ${isTech() ? `<p id="pstate">🔔 התראות: …</p><p id="plast" style="color:#6b7785;font-size:13px"></p><div class="btns" id="pbtns"></div>` : ''}
    <p style="color:#6b7785">הוספה למסך הבית: iPhone (Safari) — שיתוף ← "הוסף למסך הבית". Android (Chrome) — תפריט ⋮ ← "התקן אפליקציה" / "הוסף למסך הבית".<br>
    ניהול משתמשים והרשאות — בתוכנית במחשב (⚙ הגדרות ← משתמשים).</p>
    <div class="btns"><button class="btn" id="sacc">👤 החלף משתמש</button></div>
    <div class="btns"><button class="btn" id="spw" ${S.readonly ? 'disabled' : ''}>שנה סיסמה</button><button class="btn red" id="sout">התנתק</button></div>
    <div class="btns"><button class="btn" id="sclose">סגור</button></div></div>`);
  s.querySelector('#sclose').onclick = closeSheet;
  s.querySelector('#sacc').onclick = () => { closeSheet(); accountsSheet(); };
  if (isTech()) pushPanel();
  s.querySelector('#sout').onclick = async () => {
    closeSheet();
    if (!await ask('התנתקות', 'להתנתק? בכניסה הבאה תצטרך להזין דוא"ל וסיסמה.', 'התנתק', 'ביטול', true)) return;
    if (S.rt) S.rt.stop();
    clearInterval(S.pollTimer); clearInterval(S.tokTimer);
    await pushDisable();                                   // 1.48: no more notifications of this user here
    await S.cloud.signOut();
    accForget(S.session.email, true);                     // 1.72: off this phone; the other accounts stay
    S.session.rt = ''; saveSession(S.session);
    S.loaded = false; S.card = null; tbReset();
    renderLogin('');
  };
  s.querySelector('#spw').onclick = () => {
    const p = sheet(`<h3>שינוי סיסמה</h3><input id="p1" class="inp" type="password" placeholder="סיסמה חדשה (לפחות 8 תווים)" autocomplete="new-password">
      <input id="p2" class="inp" type="password" placeholder="שוב את הסיסמה החדשה" style="margin-top:8px" autocomplete="new-password">
      <div class="err" id="perr"></div><div class="btns"><button class="btn dark" id="pok">שמור</button><button class="btn" id="pno">ביטול</button></div>`);
    p.querySelector('#pno').onclick = closeSheet;
    p.querySelector('#pok').onclick = async () => {
      const a = $('#p1').value, b = $('#p2').value;
      if (a.length < 8) { $('#perr').textContent = 'לפחות 8 תווים.'; return; }
      if (a !== b) { $('#perr').textContent = 'הסיסמאות אינן זהות.'; return; }
      try { await S.cloud.changePassword(a); closeSheet(); toast('הסיסמה שונתה'); } catch (e) { $('#perr').textContent = errText(e); }
    };
  };
}

// ───────────── 1.75 / 11.58: «משימות» — TaskBack inside Ticket Monitor (SQL 35, the same login) ─────────────
// מנהל → מפקח / אגף → צוות; the report of a צוות waits for its מפקח (✓ אשר / ↩ החזר לצוות); the approved ones go to
// «משימות» on the computer. Shown only to the people that have a role in TaskBack (and to the admin).
const TB_SECS = [['planning', 'תכנון'], ['infra', 'תשתית'], ['optics', 'אופטיקה']];
const TB_SEC_L = Object.fromEntries(TB_SECS);
const TB_ST = ['בהמתנה', 'בטיפול', 'ממתין להתקנה', 'ממתין להפעלה', 'הופעל', 'סיבת אי מסירה'];
const TB_NO = TB_ST[5];
const tbSecSt = k => TB_ST.map(x => (x === 'הופעל' && k !== 'optics') ? 'בוצע' : x);
const tbFin = x => x === 'הופעל' || x === 'בוצע';
const TB_STAGE = {new: 'חדש', supervisor: 'אצל מפקח', team: 'בעבודה', review: 'ממתין לאישור'};
const TB_ROLE = {admin: 'מנהל', manager: 'מנהל', supervisor: 'מפקח', worker: 'צוות'};
const TB_ACT = {assign: '→', report: 'דיווח', approve: 'אישר ✓', return: 'החזיר ↩'};
S.tb = {me: null, jobs: [], pend: [], people: {}, teams: [], depts: [], cfg: {phones: [], reasons: []}, tab: '', cur: null, draft: null, off: false};
function tbReset() { if (S.tb) clearInterval(S.tb.timer); S.tbView = false;
  S.tb = {me: null, jobs: [], pend: [], people: {}, teams: [], depts: [], cfg: {phones: [], reasons: []}, tab: '', cur: null, draft: null, off: false}; }
const tbMgr = () => !!S.tb.me && ['admin', 'manager'].includes(S.tb.me.role);
const tbSup = () => !!S.tb.me && S.tb.me.role === 'supervisor';
const tasksOnly = () => S.role === 'tasks';
const tbPname = u => (S.tb.people[u] || {}).name || userName(u) || '?';
const tbFmt = d => d ? String(d).slice(8, 10) + '.' + String(d).slice(5, 7) : '';
const tbToday = () => new Date().toISOString().slice(0, 10);
const tbOpen = j => (j.items || []).filter(i => !i.done);
const tbDue = j => { const d = tbOpen(j).map(i => i.due).filter(Boolean).sort(); return d[0] || j.due || ''; };
const tbCanAssign = j => tbMgr() || (tbSup() && (j.supervisor_uid === S.tb.me.uid || (!j.supervisor_uid && (j.dept_uids || []).includes(S.tb.me.uid))));
const tbCanReview = j => tbMgr() || (!!j && j.supervisor_uid === S.tb.me.uid);
const tbJobOf = r => S.tb.jobs.find(j => j.task_id === r.task_id);
const tbKey = k => `tb_${k}_${(S.cloud.user || {}).id || ''}`;
const tbMissing = e => e instanceof CloudError && !(e instanceof OfflineError) && !(e instanceof AuthError) && /fw_|PGRST205|42P01|does not exist|not find/i.test(String(e.message) + e.code);
function tbMyTurn(j) {
  if (tbMgr()) return j.stage === 'new' || (j.stage === 'review' && !j.supervisor_uid);
  if (tbSup()) return (j.stage === 'supervisor' && tbCanAssign(j)) || (j.stage === 'review' && j.supervisor_uid === S.tb.me.uid);
  return j.stage === 'team';
}
const tbWaiting = () => (tbMgr() || tbSup() ? S.tb.pend.filter(r => tbCanReview(tbJobOf(r))).length : 0) + S.tb.jobs.filter(tbMyTurn).length;
async function tbInit() {                 // who am I in TaskBack (null = the section is not shown)
  if (S.readonly || !S.cloud || !S.cloud.user || !S.cloud.user.id) return;
  clearInterval(S.tb.timer);
  S.tb = {me: null, jobs: [], pend: [], people: {}, teams: [], depts: [], cfg: {phones: [], reasons: []}, tab: '', cur: null, draft: null, off: false};
  try {
    const r = await S.cloud.req('GET', `/rest/v1/fw_people?select=uid,name,role,active,is_test&uid=eq.${S.cloud.user.id}`);
    const p = (r || [])[0];
    S.tb.me = p && p.active ? {uid: p.uid, name: p.name, role: p.role, test: !!p.is_test}
      : S.role === 'admin' ? {uid: S.cloud.user.id, name: myName(), role: 'admin'} : null;
    try { localStorage.setItem(tbKey('me'), JSON.stringify(S.tb.me)); } catch {}
  } catch (e) {
    if (tbMissing(e)) { S.tb.me = null; S.tb.off = true; return; }          // SQL 35 not run yet
    try { S.tb.me = JSON.parse(localStorage.getItem(tbKey('me')) || 'null'); } catch {}
  }
  if (!S.tb.me) return;
  await tbLoad();
  clearInterval(S.tb.timer);
  S.tb.timer = setInterval(() => { if (!document.hidden && S.view !== 'card') tbLoad(true); }, 60000);
  tbFlush();
  if (S.view === 'list' || S.view === 'tasks') (S.view === 'tasks' || tasksOnly() ? renderTasks() : renderList());
}
async function tbLoad(notify) {
  if (!S.tb.me) return;
  const c = S.cloud, boss = tbMgr() || tbSup();
  try {
    const qs = [c.req('GET', '/rest/v1/fw_jobs?select=*&closed=eq.false&order=due.asc'), c.req('GET', '/rest/v1/fw_config?select=key,value'),
                c.req('GET', '/rest/v1/fw_people?select=uid,name,role,active')];
    if (boss) qs.push(c.req('GET', '/rest/v1/fw_reports?select=*&status=eq.pending&order=id.asc'),
                      c.req('GET', '/rest/v1/fw_teams?select=*'), c.req('GET', '/rest/v1/fw_depts?select=*'));
    const res = await Promise.all(qs);
    const before = new Set(S.tb.jobs.map(j => j.task_id + j.stage)), beforeR = new Set(S.tb.pend.map(r => r.id));
    S.tb.jobs = res[0] || [];
    for (const r of res[1] || []) S.tb.cfg[r.key] = r.value || [];
    S.tb.people = {}; for (const p of res[2] || []) S.tb.people[p.uid] = p;
    if (boss) { S.tb.pend = res[3] || []; S.tb.teams = res[4] || []; S.tb.depts = res[5] || []; }
    try { localStorage.setItem(tbKey('jobs'), JSON.stringify(S.tb.jobs)); localStorage.setItem(tbKey('cfg'), JSON.stringify(S.tb.cfg)); } catch {}
    if (notify) {
      const nr = S.tb.pend.filter(r => !beforeR.has(r.id)), nj = S.tb.jobs.filter(j => !before.has(j.task_id + j.stage) && tbMyTurn(j));
      if (nr.length) toast('🔔 דיווח לאישור: ' + nr.map(r => (tbJobOf(r) || {}).addr || r.task_id).join(', '), 5000);
      else if (nj.length) toast('🔔 משימה חדשה: ' + nj.map(j => j.addr).join(', '), 5000);
    }
  } catch (e) {
    if (e instanceof AuthError) return;
    try { S.tb.jobs = JSON.parse(localStorage.getItem(tbKey('jobs')) || '[]'); S.tb.cfg = JSON.parse(localStorage.getItem(tbKey('cfg')) || '{"phones":[],"reasons":[]}'); } catch {}
    if (notify === false) toast('אין חיבור — מוצגות המשימות האחרונות');
  }
  if (S.view === 'tasks') renderTasksBody();
  else if (S.view === 'list') tbTabsCount();
}
function tbSecTabs(on) {                  // «תקלות | משימות» under the title
  if (!S.tb.me || tasksOnly()) return '';
  const n = tbWaiting();
  return `<div class="sectabs"><button class="${on === 'tickets' ? 'on' : ''}" id="sec-t">תקלות</button><button class="${on === 'tasks' ? 'on' : ''}" id="sec-m">משימות${n ? `<span class="secn" id="secn">${n}</span>` : '<span class="secn hidden" id="secn"></span>'}</button></div>`;
}
function tbTabsCount() { const b = $('#secn'); if (!b) return; const n = tbWaiting(); b.textContent = n; b.classList.toggle('hidden', !n); }
function tbHookTabs() {
  if ($('#sec-t')) $('#sec-t').onclick = () => { S.tbView = false; renderList(); };
  if ($('#sec-m')) $('#sec-m').onclick = () => { S.tbView = true; renderTasks(); };
}
function tbTabsDef() {
  const t = tbToday(), wk = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10), open = j => tbOpen(j).length > 0;
  const pend = S.tb.pend.filter(r => tbCanReview(tbJobOf(r)));
  if (tbMgr()) return [['review', 'לאישור', null, pend.length], ['new', 'חדש', j => j.stage === 'new'],
    ['supervisor', 'אצל מפקח', j => j.stage === 'supervisor'], ['team', 'בעבודה', j => j.stage === 'team' || j.stage === 'review'], ['all', 'הכל', () => true]];
  if (tbSup()) return [['review', 'לאישור', null, pend.length], ['deal', 'לחלוקה', j => j.stage === 'supervisor' && tbCanAssign(j)],
    ['team', 'בעבודה', j => (j.stage === 'team' || j.stage === 'review') && j.supervisor_uid === S.tb.me.uid]];
  return [['today', 'היום', j => open(j) && (!tbDue(j) || tbDue(j) <= t)], ['week', 'השבוע', j => open(j) && (!tbDue(j) || tbDue(j) <= wk)], ['all', 'הכל', () => true]];
}
function renderTasks() {
  if (!S.tb.me) { S.tbView = false; return renderList(); }
  S.view = 'tasks'; S.card = null; S.tb.cur = null; S.tb.draft = null; track(); unguard();
  const role = S.tb.me.test ? 'בודק' : TB_ROLE[S.tb.me.role] || '';
  app().innerHTML = `<div class="screen">
    <div class="top"><div class="toprow"><div class="title"><span>Ticket Monitor</span></div><div class="topbtns"><button class="icon" id="tbref" title="רענן">⟳</button><button class="icon" id="acc" title="החלף משתמש">👤</button><button class="icon" id="set">⚙</button></div></div>
      <div class="sub">${esc(S.tb.me.name || myName())} · ${esc(role)}</div>${tbSecTabs('tasks')}</div>
    <div class="banner orange hidden" id="tbq"></div>
    <div class="chips" id="tbchips"></div><div class="list" id="tblist"></div></div>`;
  $('#set').onclick = settings; $('#acc').onclick = accountsSheet;
  $('#tbref').onclick = () => tbLoad(false);
  tbHookTabs();
  renderTasksBody();
  window.scrollTo(0, 0);
}
function renderTasksBody() {
  const box = $('#tblist'); if (!box) return;
  const defs = tbTabsDef();
  if (!defs.some(d => d[0] === S.tb.tab)) S.tb.tab = defs[0][0];
  $('#tbchips').innerHTML = defs.map(([k, l, f, n]) => `<button class="chip ${k === S.tb.tab ? 'on' : ''}" data-tbt="${k}">${l} (${n ?? S.tb.jobs.filter(f).length})</button>`).join('');
  $('#tbchips').querySelectorAll('[data-tbt]').forEach(b => b.onclick = () => { S.tb.tab = b.dataset.tbt; renderTasksBody(); });
  const d = defs.find(x => x[0] === S.tb.tab);
  if (S.tb.tab === 'review') {
    const ls = S.tb.pend.filter(r => tbCanReview(tbJobOf(r)));
    box.innerHTML = ls.length ? '' : '<div class="tbempty">אין דיווחים לאישור 👍</div>';
    ls.forEach(r => box.appendChild(tbReviewCard(r)));
  } else {
    const ls = S.tb.jobs.filter(d[2]).sort((a, b) => (tbDue(a) || '9') < (tbDue(b) || '9') ? -1 : 1);
    box.innerHTML = ls.length ? '' : '<div class="tbempty">אין משימות 👍</div>';
    ls.forEach(j => box.appendChild(tbJobCard(j)));
  }
  tbTabsCount();
  const q = tbQueue().length, qb = $('#tbq');
  if (qb) { qb.classList.toggle('hidden', !q); qb.textContent = `⏳ ${q} דיווחים ממתינים לשליחה (אין חיבור)`; }
}
function tbWho(j) {
  const a = [];
  if (j.dept && !j.supervisor_uid) a.push('אגף: ' + esc(j.dept));
  if (j.supervisor_name) a.push('מפקח: ' + esc(j.supervisor_name));
  if (j.team) a.push('צוות: ' + esc(j.team));
  return a.join(' · ');
}
const tbStCls = j => j.stage === 'review' ? 'wait' : j.stage === 'team' ? 'work' : j.stage === 'supervisor' ? 'work' : 'new';
function tbJobCard(j) {
  const boss = tbMgr() || tbSup(), its = j.items || [], dn = its.filter(i => i.done).length, d = tbDue(j), late = d && d < tbToday();
  const seen = localStorage.getItem(tbKey('seen_' + j.task_id)), isNew = tbMyTurn(j) && (!seen || seen < j.updated_at);
  const secs = TB_SECS.filter(([k]) => its.some(i => i.section === k)).map(([k, l]) => `<span class="tbsp${tbFin((j.sections || {})[k]) ? ' ok' : ''}">${l} · ${esc((j.sections || {})[k] || 'בהמתנה')}</span>`).join('');
  const e = document.createElement('button');
  e.className = `card tbc tb-${j.return_note && !boss ? 'ret' : tbStCls(j)}`;
  e.innerHTML = `<div class="row1"><span class="fdt">${esc(j.addr)}${j.shared > 1 ? ' 🔗' : ''}</span>${isNew ? '<span class="badge tbnew">חדש</span>'
      : `<span class="badge tbb-${tbStCls(j)}">${boss ? TB_STAGE[j.stage] : j.stage === 'review' ? 'ממתין לאישור' : late ? '⚠ ' + tbFmt(d) : d ? 'יעד ' + tbFmt(d) : ''}</span>`}</div>
    <div class="addr">${esc([j.city, j.mitham, j.cabinet && 'ארונית ' + j.cabinet].filter(Boolean).join(' · '))}${boss && d ? ' · יעד ' + tbFmt(d) : ''}</div>
    ${boss && tbWho(j) ? `<div class="meta">${tbWho(j)}</div>` : ''}
    ${!boss && j.return_note ? `<div class="tbret">↩ הוחזר: ${esc(j.return_note)}</div>` : ''}
    <div class="tbsecs">${secs}${its.length ? `<span class="tbprog">${dn}/${its.length} ✓</span>` : ''}</div>
    ${tbMgr() && j.stage === 'new' ? '<div class="tbbtns"><span class="tbbt bl" data-a="assign">↗ העבר…</span></div>' : ''}
    ${tbSup() && S.tb.tab === 'deal' ? '<div class="tbbtns"><span class="tbbt bl" data-a="assign">👥 העבר לצוות</span><span class="tbbt" data-a="self">🛠 אבצע בעצמי</span></div>' : ''}`;
  e.onclick = ev => { const b = ev.target.closest('[data-a]');
    if (!b) return tbOpenJob(j);
    ev.stopPropagation(); b.dataset.a === 'self' ? tbAssign(j, 'self', '') : tbAssignSheet(j); };
  return e;
}
function tbReportLines(r, j) {
  const its = Object.fromEntries(((j || {}).items || []).map(i => [i.id, i])), out = [];
  for (const [k, v] of Object.entries(r.sections || {})) out.push(`<b>${TB_SEC_L[k] || k}: ${esc(v)}</b>`);
  for (const x of r.items_done || []) out.push((x.done ? '✓ ' : '☐ ') + esc((its[x.id] || {}).text || '#' + x.id));
  for (const [k, v] of Object.entries(r.notes || {})) out.push(`הערות ${TB_SEC_L[k] || k}: ${esc(v)}`);
  if (r.reason && r.reason.kind) out.push(`סיבת אי מסירה: ${esc(r.reason.kind)} ${esc(r.reason.text || '')} ${esc(r.reason.phone || '')}`);
  return out.join('<br>') || 'ללא שינויים';
}
function tbReviewCard(r) {
  const j = tbJobOf(r) || {addr: '#' + r.task_id, items: [], city: ''}, e = document.createElement('div');
  e.className = 'card tbc tb-wait';
  e.innerHTML = `<div class="row1"><span class="fdt">${esc(j.addr)}</span><span class="badge tbb-wait">ממתין לאישור</span></div>
    <div class="addr">${esc([j.city, j.cabinet && 'ארונית ' + j.cabinet, r.team || tbPname(r.by_uid), tbFmt(r.created_at)].filter(Boolean).join(' · '))}</div>
    ${tbMgr() && j.supervisor_name ? `<div class="meta">מפקח: ${esc(j.supervisor_name)}</div>` : ''}
    <div class="tbrsum">${tbReportLines(r, j)}</div>
    ${(r.photos || []).length ? '<div class="tbthumbs" data-th></div>' : ''}
    <div class="tbbtns"><span class="tbbt g" data-a="ok">✓ אשר</span><span class="tbbt r" data-a="ret">↩ החזר לצוות</span>${tbJobOf(r) ? '<span class="tbbt" data-a="open">✎ פתח</span>' : ''}</div>`;
  if ((r.photos || []).length) tbThumbs(e.querySelector('[data-th]'), r.photos);
  e.onclick = ev => { const b = ev.target.closest('[data-a]'); if (!b) return;
    if (b.dataset.a === 'ok') tbReview(r, true, '');
    else if (b.dataset.a === 'ret') tbReturnSheet(r);
    else tbOpenJob(tbJobOf(r)); };
  return e;
}
async function tbThumbs(box, photos) {
  for (const p of photos.slice(0, 8)) {
    try {
      const b = await (await S.cloud.bin('GET', `/storage/v1/object/authenticated/fw-photos/${p.path}`)).blob(), u = URL.createObjectURL(b);
      const a = document.createElement('span'); a.className = 'tbth'; a.style.backgroundImage = `url(${u})`;
      a.onclick = ev => { ev.stopPropagation(); window.open(u, '_blank'); };
      box.appendChild(a);
    } catch {}
  }
}
async function tbRpc(name, args) {
  try { return await S.cloud.req('POST', `/rest/v1/rpc/${name}`, args); }
  catch (e) { return e instanceof OfflineError ? 'offline' : (e.message || 'error'); }
}
async function tbReview(r, ok, note) {
  const res = await tbRpc('fw_review', {p_id: r.id, p_ok: ok, p_note: note || ''});
  closeSheet();
  if (res !== 'ok') toast(res === 'already' ? 'הדיווח כבר טופל' : res === 'offline' ? 'אין חיבור — נסה שוב' : 'לא בוצע — ' + res, 4000);
  else toast(ok ? '✓ אושר — עובר למשרד' : '↩ הוחזר לצוות');
  await tbLoad();
}
function tbReturnSheet(r) {
  const s = sheet(`<h3>↩ החזר לצוות — מה לתקן?</h3><textarea id="tbretn" class="inp" rows="3" placeholder="למשל: חסרה תמונה של הארונית"></textarea>
    <div class="btns"><button class="btn red" id="tbretgo">החזר</button><button class="btn" id="tbretno">ביטול</button></div>`);
  s.querySelector('#tbretno').onclick = closeSheet;
  s.querySelector('#tbretgo').onclick = () => { const n = $('#tbretn').value.trim(); if (!n) return toast('כתוב מה לתקן'); tbReview(r, false, n); };
}
function tbAssignSheet(j) {
  let h = `<h3>↗ העבר: ${esc(j.addr)}</h3><div class="tbopts">`;
  if (tbMgr()) {
    const sups = Object.values(S.tb.people).filter(p => p.role === 'supervisor' && p.active);
    if (sups.length) h += '<div class="tboh">מפקח</div>' + sups.map(p => `<button class="tbopt" data-k="supervisor" data-t="${esc(p.uid)}">👷 ${esc(p.name)}</button>`).join('');
    if (S.tb.depts.length) h += '<div class="tboh">אגף — לכל המפקחים שלו</div>' + S.tb.depts.map(d => `<button class="tbopt" data-k="dept" data-t="${esc(d.name)}">🏢 ${esc(d.name)}<small>${esc((d.supervisors || []).map(tbPname).join(', '))}</small></button>`).join('');
  }
  const my = tbMgr() ? S.tb.teams : S.tb.teams.filter(t => t.supervisor_uid === S.tb.me.uid);
  if (my.length) h += `<div class="tboh">צוות${tbMgr() ? ' — ישירות (המנהל מאשר)' : ''}</div>` + my.map(t => `<button class="tbopt" data-k="team" data-t="${esc(t.name)}">👥 ${esc(t.name)}<small>${esc((t.members || []).map(tbPname).join(', '))}</small></button>`).join('');
  h += '<div class="tboh">אחר</div><button class="tbopt" data-k="self" data-t="">🛠 אבצע בעצמי</button></div>';
  const s = sheet(h);
  s.querySelectorAll('[data-k]').forEach(b => b.onclick = () => tbAssign(j, b.dataset.k, b.dataset.t));
}
async function tbAssign(j, kind, target) {
  const res = await tbRpc('fw_assign', {p_task: j.task_id, p_kind: kind, p_target: target});
  closeSheet();
  if (res !== 'ok') return toast(res === 'offline' ? 'אין חיבור — נסה שוב' : 'לא בוצע — ' + res, 4000);
  toast('✓ הועבר');
  await tbLoad();
  if (kind === 'self') { const f = S.tb.jobs.find(x => x.task_id === j.task_id); if (f) return tbOpenJob(f); }
  if (S.view === 'tbjob') renderTasks();
}
// ---------- the task: sections, ✓ items, notes, photos (GPS of the moment), סיבת אי מסירה → «שלח דיווח» ----------
function tbOpenJob(j) {
  S.view = 'tbjob'; S.tb.cur = j; guard();
  try { localStorage.setItem(tbKey('seen_' + j.task_id), j.updated_at || ''); } catch {}
  const dr = S.tb.draft = {dirty: false, sections: {...(j.sections || {})}, done: {}, notes: {}, reason: {kind: '', text: '', phone: ''}, photos: []};
  for (const i of j.items || []) dr.done[i.id] = !!i.done;
  const q = encodeURIComponent(`${j.addr} ${j.city}`), boss = tbMgr() || tbSup();
  app().innerHTML = `<div class="screen">
    <div class="top"><div class="toprow"><div class="title"><button class="back" id="tbback">→</button><span>${esc(j.addr)}</span></div><span class="tbrole">${esc(S.tb.me.test ? 'בודק' : TB_ROLE[S.tb.me.role] || '')}</span></div>
      <div class="sub">${esc([j.city, j.mitham && 'מתחם ' + j.mitham, j.cabinet && 'ארונית ' + j.cabinet, j.units && "יח' דיור " + j.units, tbDue(j) && 'יעד ' + tbFmt(tbDue(j)), boss && j.team && 'צוות: ' + j.team].filter(Boolean).join(' · '))}</div></div>
    <div class="tbacts"><a class="tbab waze" href="https://waze.com/ul?q=${q}&navigate=yes" target="_blank">Waze</a><a class="tbab" href="https://www.google.com/maps/search/?api=1&query=${q}" target="_blank">🗺 מפה</a><button class="tbab" id="tboff">📞 משרד</button>${tbCanAssign(j) ? '<button class="tbab" id="tbas">↗ העבר</button>' : ''}</div>
    ${j.return_note ? `<div class="tbret big">↩ הוחזר ע"י המפקח: ${esc(j.return_note)}</div>` : ''}
    <div id="tbsecs"></div>
    <div class="bottom"><button class="btn save tbsend" id="tbsend">✓ שלח דיווח</button></div></div>`;
  $('#tbback').onclick = async () => { if (S.tb.draft && S.tb.draft.dirty && !await ask('הדיווח לא נשלח', 'לצאת בלי לשלוח?', 'צא', 'המשך', true)) return; renderTasks(); };
  $('#tboff').onclick = tbOffice;
  if ($('#tbas')) $('#tbas').onclick = () => tbAssignSheet(j);
  $('#tbsend').onclick = tbSend;
  tbRenderJob();
  window.scrollTo(0, 0);
}
function tbRenderJob() {
  const j = S.tb.cur, dr = S.tb.draft, box = $('#tbsecs'); if (!j || !box) return;
  const used = TB_SECS.filter(([k]) => (j.items || []).some(i => i.section === k));
  box.innerHTML = '';
  for (const [k, lab] of (used.length ? used : TB_SECS.filter(([k]) => k !== 'planning'))) {
    const st = dr.sections[k] || 'בהמתנה';
    let h = `<div class="tbsh tb-${k}"><span>${lab}</span><select data-k="${k}">${tbSecSt(k).map(x => `<option${x === st ? ' selected' : ''}>${x}</option>`).join('')}</select></div>`;
    for (const i of (j.items || []).filter(i => i.section === k)) {
      const dn = dr.done[i.id];
      h += `<div class="tbit${dn ? ' dn' : ''}" data-id="${i.id}"><span class="tbcb">${dn ? '✓' : ''}</span><span class="tbtx">${esc(i.text)}<small>${i.due ? 'יעד ' + tbFmt(i.due) : ''}${i.done && i.done_at ? ' · בוצע ' + tbFmt(i.done_at) : ''}</small></span></div>`;
    }
    h += `<div class="tbpad"><textarea data-n="${k}" rows="2" placeholder="הערות… (מה נעשה, מה חסר)">${esc(dr.notes[k] || '')}</textarea></div>`;
    if (st === TB_NO) h += tbReasonHtml();
    h += `<div class="tbphotos">${dr.photos.filter(p => p.section === k).map(p => `<span class="tbph" style="background-image:url(${p.url})">${p.lat ? '<i>📍</i>' : ''}<b data-del="${p.id}">✕</b></span>`).join('')}
      <label class="tbph add">＋<small>תמונה</small><input type="file" accept="image/*" data-add="${k}" hidden></label></div>`;
    const s = document.createElement('div'); s.className = 'tbsec'; s.innerHTML = h; box.appendChild(s);
  }
  if ((j.chain || []).length && (tbMgr() || tbSup())) {
    const c = document.createElement('div'); c.className = 'tbchain';
    c.innerHTML = '<b>📜 מסלול המשימה</b>' + j.chain.map(x => `<div>${esc(x.by)} <span>${TB_ACT[x.act] || esc(x.act)}</span> ${esc(x.to)}${x.note ? ' — ' + esc(x.note) : ''} <small>· ${tbFmt(String(x.at || '').slice(0, 10))}</small></div>`).join('');
    box.appendChild(c);
  }
  box.querySelectorAll('select[data-k]').forEach(el => el.onchange = () => { dr.sections[el.dataset.k] = el.value; dr.dirty = true; tbRenderJob(); });
  box.querySelectorAll('.tbit').forEach(el => el.onclick = () => { const id = +el.dataset.id; dr.done[id] = !dr.done[id]; dr.dirty = true; tbAutoStatus(); tbRenderJob(); });
  box.querySelectorAll('textarea[data-n]').forEach(el => el.oninput = () => { dr.notes[el.dataset.n] = el.value; dr.dirty = true; });
  box.querySelectorAll('[data-add]').forEach(el => el.onchange = async e => {
    const f = (e.target.files || [])[0]; e.target.value = ''; if (!f) return;
    const g = await photoGeo(f), blob = await shrinkImage(f, 1600, 0.72), p = g && g.geo ? parseGeo(g.geo) : null;
    dr.photos.push({id: Math.random().toString(36).slice(2), section: el.dataset.add, blob, url: URL.createObjectURL(blob),
      lat: p ? p[0] : null, lng: p ? p[1] : null, at: new Date().toISOString()});
    dr.dirty = true; tbRenderJob();
  });
  box.querySelectorAll('[data-del]').forEach(el => el.onclick = e => { e.preventDefault(); e.stopPropagation(); dr.photos = dr.photos.filter(p => p.id !== el.dataset.del); tbRenderJob(); });
  box.querySelectorAll('[data-r]').forEach(el => el.onclick = () => { dr.reason.kind = el.dataset.r; dr.dirty = true; tbRenderJob(); });
  box.querySelectorAll('[data-rt]').forEach(el => el.oninput = () => { dr.reason[el.dataset.rt] = el.value; dr.dirty = true; });
}
function tbReasonHtml() {
  const dr = S.tb.draft, rs = (S.tb.cfg.reasons && S.tb.cfg.reasons.length) ? S.tb.cfg.reasons : [{text: 'וועד הבית מתנגד', phone: true}, {text: 'בעיית תשתית', phone: false}];
  const sel = rs.find(r => r.text === dr.reason.kind);
  return `<div class="tbrs">${rs.map(r => `<button class="tbrchip${r.text === dr.reason.kind ? ' on' : ''}" data-r="${esc(r.text)}">${esc(r.text)}</button>`).join('')}</div>
    <div class="tbpad"><textarea data-rt="text" rows="2" placeholder="פירוט הסיבה">${esc(dr.reason.text)}</textarea>${sel && sel.phone ? `<input type="tel" data-rt="phone" class="ltr" placeholder="טלפון (למשל ועד הבית)" value="${esc(dr.reason.phone)}">` : ''}</div>`;
}
function tbAutoStatus() {                 // all ✓ → בוצע / הופעל; not all → בטיפול (as the program does)
  const j = S.tb.cur, dr = S.tb.draft;
  for (const [k] of TB_SECS) {
    const its = (j.items || []).filter(i => i.section === k); if (!its.length) continue;
    const all = its.every(i => dr.done[i.id]);
    if (all && !tbFin(dr.sections[k])) dr.sections[k] = k === 'optics' ? 'הופעל' : 'בוצע';
    if (!all && tbFin(dr.sections[k])) dr.sections[k] = 'בטיפול';
    if (!all && dr.sections[k] === 'בהמתנה' && its.some(i => dr.done[i.id])) dr.sections[k] = 'בטיפול';
  }
}
function tbOffice() {
  const ps = S.tb.cfg.phones || [];
  sheet(`<h3>📞 התקשר למשרד</h3>${ps.length ? ps.map(p => `<a class="tbprow" href="tel:${esc(p.phone)}"><span>${esc(p.name)}<small>${esc(p.role ? p.role + ' · ' : '')}${esc(p.phone)}</small></span><b>📞</b></a>`).join('')
    : '<p>אין מספרים</p>'}<div class="btns"><button class="btn" onclick="closeSheet()">סגור</button></div>`);
}
async function tbSend() {
  const j = S.tb.cur, dr = S.tb.draft; if (!j || !dr) return;
  const rep = {task_id: j.task_id, sections: {}, items_done: [], notes: {}, reason: {}, photos: []};
  for (const [k] of TB_SECS) {
    if (dr.sections[k] && dr.sections[k] !== (j.sections || {})[k]) rep.sections[k] = dr.sections[k];
    if ((dr.notes[k] || '').trim()) rep.notes[k] = dr.notes[k].trim();
  }
  for (const i of j.items || []) if (!!dr.done[i.id] !== !!i.done) rep.items_done.push({id: i.id, done: !!dr.done[i.id], at: new Date().toISOString()});
  if (Object.values(dr.sections).includes(TB_NO)) {
    if (!dr.reason.kind) return toast('בחר סיבת אי מסירה');
    rep.reason = {...dr.reason};
  }
  if (!Object.keys(rep.sections).length && !rep.items_done.length && !Object.keys(rep.notes).length && !dr.photos.length && !rep.reason.kind) return toast('אין שינויים לשליחה');
  const b = $('#tbsend'); b.disabled = true; b.textContent = 'שולח…';
  const item = {rep, photos: await Promise.all(dr.photos.map(async p => ({section: p.section, lat: p.lat, lng: p.lng, at: p.at, data: await blobToData(p.blob)})))};
  const ok = await tbSendOne(item);
  const direct = tbMgr() || j.supervisor_uid === S.tb.me.uid;       // מנהל / מפקח on his own task — approved at once
  if (!ok) { const qq = tbQueue(); qq.push(item); tbQueueSet(qq); toast('אין חיבור — הדיווח יישלח לבד כשיחזור', 4000); }
  else toast(direct ? '✓ הדיווח נשלח למשרד' : '✓ נשלח לאישור המפקח', 3000);
  S.tb.draft = null;
  await tbLoad();
  renderTasks();
}
async function tbSendOne(item) {
  try {
    const paths = [];
    for (let n = 0; n < item.photos.length; n++) {
      const p = item.photos[n], path = `${S.cloud.user.id}/${item.rep.task_id}_${Date.now()}_${n}.jpg`;
      await S.cloud.bin('POST', `/storage/v1/object/fw-photos/${path}`, await dataToBlob(p.data), {'Content-Type': 'image/jpeg', 'x-upsert': 'true'});
      paths.push({path, section: p.section, lat: p.lat, lng: p.lng, at: p.at});
    }
    await S.cloud.req('POST', '/rest/v1/fw_reports', {...item.rep, photos: paths}, {Prefer: 'return=minimal'});
    return true;
  } catch (e) { return false; }
}
function tbQueue() { try { return JSON.parse(localStorage.getItem(tbKey('queue')) || '[]'); } catch { return []; } }
function tbQueueSet(q) { try { localStorage.setItem(tbKey('queue'), JSON.stringify(q)); } catch { toast('הזיכרון בטלפון מלא — שלח כשיש חיבור', 5000); } }
async function tbFlush() {
  const q = tbQueue(); if (!q.length || !navigator.onLine || !S.tb.me) return;
  const rest = [];
  for (const it of q) if (!await tbSendOne(it)) rest.push(it);
  tbQueueSet(rest);
  if (rest.length < q.length) { toast('✓ דיווחים ממתינים נשלחו'); tbLoad(); }
}
window.addEventListener('online', () => { if (S.tb && S.tb.me) tbFlush(); });

start();
