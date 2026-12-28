/**
 * ทริปด้วยกัน — backend สำหรับเวอร์ชัน GitHub Pages
 * เก็บข้อมูลใน Google Sheet นี้ รูป/ไฟล์ใน Google Drive และใช้ Google Maps คำนวณระยะทาง/เวลา
 *
 * ติดตั้งครั้งเดียว
 * 1) สร้าง Google Sheet ใหม่ (ว่าง ๆ) > ส่วนขยาย > Apps Script
 * 2) ลบโค้ดเดิม แล้ววางไฟล์นี้ทั้งหมดลงใน Code.gs > กดบันทึก
 * 3) เลือกฟังก์ชัน setup > Run > อนุญาตสิทธิ์ทั้งหมด
 *    (ถ้าขึ้น "Google hasn't verified this app" ให้กด Advanced > Go to ... เพราะเป็นสคริปต์ของคุณเอง)
 * 4) Deploy > New deployment > เลือกชนิด Web app
 *      Execute as: Me
 *      Who has access: Anyone
 *    กด Deploy แล้วคัดลอก Web app URL (ลงท้ายด้วย /exec)
 * 5) เปิดหน้าแอปบน GitHub Pages แล้ววาง URL นี้ในหน้าตั้งค่าครั้งแรก
 *    (หรือใส่ใน config.js ของ repo เพื่อให้ทุกคนใช้ได้ทันที)
 *
 * ถ้าแก้โค้ดนี้ภายหลัง: Deploy > Manage deployments > Edit > Version: New version > Deploy
 *
 * บัญชีผู้ใช้ (ชื่อผู้ใช้ + รหัสผ่าน)
 * - คนแรกที่สมัครคือเจ้าของ ไม่ต้องใช้รหัสเชิญ คนต่อไปต้องมีรหัสเชิญของทริปใดทริปหนึ่ง
 * - ทริปเก่าที่สร้างก่อนมีบัญชี จะย้ายเข้าบัญชีแรกที่ล็อกอินบนเครื่องนั้น
 * - เพื่อนลืมรหัสผ่าน: แก้ชื่อในฟังก์ชัน makeResetCode > Run > ส่งรหัสใน Execution log ให้เพื่อน (ใช้ได้ 24 ชม.)
 */

const APP = 'ทริปด้วยกัน';
const SHEET = 'docs';
const MAX_CELL = 49000;

/* ================= entry points ================= */
function doGet() {
  return out_({ ok: true, app: 'tripitinerary', auth: true });
}

function doPost(e) {
  let req;
  try { req = JSON.parse(e.postData.contents); } catch (x) { return out_({ error: 'bad request' }); }
  try { return out_({ ok: true, result: handle_(req) }); }
  catch (x) { return out_({ error: String((x && x.message) || x) }); }
}

function out_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

/** รันครั้งแรก: สร้างชีต + โฟลเดอร์ + ขอสิทธิ์ Maps/Drive/UrlFetch */
function setup() {
  sheet_();
  rootFolder_();
  Maps.newGeocoder().geocode('Bangkok');
  UrlFetchApp.fetch('https://www.google.com', { muteHttpExceptions: true });
  Logger.log('ติดตั้งเรียบร้อย ไปที่ Deploy > New deployment > Web app ได้เลย');
}

function handle_(req) {
  switch (req.action) {
    case 'signup': return withLock_(() => signup_(req));
    case 'login': return withLock_(() => login_(req));
    case 'reset': return withLock_(() => reset_(req));
  }
  const uid = session_(req.token);
  switch (req.action) {
    case 'pull': return pull_(req.targets || [], uid);
    case 'write': return withLock_(() => write_(req.ops || [], uid));
    case 'password': return withLock_(() => password_(uid, req));
    case 'rename': return withLock_(() => rename_(uid, req.name));
    case 'lookup': return lookup_(req.code, uid);
    case 'join': return withLock_(() => join_(req, uid));
    case 'upload': return upload_(req);
    case 'deleteFile': return deleteFile_(req.id);
    case 'file': return readFile_(req.id);
    case 'route': return route_(req.pairs || [], req.mode || 'driving');
    case 'resolve': return resolve_(req.url);
    default: throw new Error('unknown action');
  }
}

/* ================= document store (one row per document) ================= */
function sheet_() {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(SHEET);
  if (!sh) {
    sh = ss.insertSheet(SHEET);
    sh.getRange(1, 1, 1, 4).setValues([['path', 'collection', 'json', 'updatedAt']]).setFontWeight('bold');
    sh.setFrozenRows(1);
    sh.getRange('A:C').setNumberFormat('@');
    ss.getSheets().forEach(s => { if (s.getName() !== SHEET && s.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(s); });
  }
  return sh;
}

function load_() {
  const sh = sheet_(), n = sh.getLastRow(), map = {};
  if (n < 2) return map;
  sh.getRange(2, 1, n - 1, 3).getValues().forEach((r, i) => {
    if (!r[0]) return;
    let data = null;
    try { data = JSON.parse(r[2]); } catch (x) { data = null; }
    map[String(r[0])] = { row: i + 2, col: String(r[1]), data: data };
  });
  return map;
}

const parentOf_ = p => p.split('/').slice(0, -1).join('/');
const idOf_ = p => p.split('/').pop();

function match_(data, where) {
  return (where || []).every(w => {
    const v = data ? data[w[0]] : undefined, op = w[1], x = w[2];
    if (op === '==') return v === x;
    if (op === '!=') return v !== x;
    if (op === 'array-contains') return Array.isArray(v) && v.indexOf(x) >= 0;
    if (op === 'in') return Array.isArray(x) && x.indexOf(v) >= 0;
    return true;
  });
}

function pull_(targets, uid) {
  const map = load_();
  return targets.slice(0, 40).map(t => {
    const path = String(t.path || '');
    if (t.t === 'doc') {
      const d = map[path];
      if (!d) return { exists: false, data: null };
      if (!canSee_(map, path, uid)) throw new Error('ไม่มีสิทธิ์ดูทริปนี้');
      return { exists: true, data: d.data };
    }
    if (path !== 'trips' && !canSee_(map, path + '/x', uid)) throw new Error('ไม่มีสิทธิ์ดูทริปนี้');
    let docs = Object.keys(map).filter(p => map[p].col === path && match_(map[p].data, t.where) && (path !== 'trips' || isMember_(map[p].data, uid)))
      .sort().map(p => ({ id: idOf_(p), data: map[p].data }));
    if (t.limit) docs = docs.slice(0, t.limit);
    return { docs: docs };
  });
}

function merge_(a, b) {
  const out = Object.assign({}, a || {});
  Object.keys(b || {}).forEach(k => {
    const v = b[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) out[k] = merge_(out[k], v);
    else out[k] = v;
  });
  return out;
}

function write_(ops, uid) {
  const sh = sheet_(), map = load_(), now = Date.now();
  const del = [];
  ops.forEach(o => {
    const path = String(o.path || '');
    if (!/^[A-Za-z0-9_\-.~:@+]+(\/[A-Za-z0-9_\-.~:@+]+)*$/.test(path) || path.split('/').length % 2) throw new Error('bad path');
    const cur = map[path];
    const parts = path.split('/');
    if (parts[0] !== 'trips') throw new Error('bad path');
    if (parts.length === 2 && !cur) { if (o.op !== 'set' || !isMember_(o.data, uid)) throw new Error('ไม่มีสิทธิ์แก้ทริปนี้'); }
    else if (!canSee_(map, path, uid)) throw new Error('ไม่มีสิทธิ์แก้ทริปนี้');
    if (o.op === 'delete') { if (cur) del.push(cur.row); delete map[path]; return; }
    let data;
    if (o.op === 'update') { if (!cur) throw new Error('not found'); data = merge_(cur.data, o.data); }
    else data = o.data || {};
    const json = JSON.stringify(data);
    if (json.length > MAX_CELL) throw new Error('ข้อมูลรายการนี้ใหญ่เกินไป');
    const row = [path, parentOf_(path), json, now];
    if (cur) { sh.getRange(cur.row, 1, 1, 4).setValues([row]); cur.data = data; }
    else { sh.appendRow(row); map[path] = { row: sh.getLastRow(), col: parentOf_(path), data: data }; }
  });
  del.sort((a, b) => b - a).forEach(r => sh.deleteRow(r));
  return true;
}

function withLock_(fn) {
  const l = LockService.getScriptLock();
  l.waitLock(25000);
  try { return fn(); } finally { SpreadsheetApp.flush(); l.releaseLock(); }
}

/* ================= accounts and permissions ================= */
// The browser sends a PBKDF2 key, never the password. The sheet keeps only a salted SHA-256 of that key.
const USERS = 'users';
const SESSION_DAYS = 30;

function users_() {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(USERS);
  if (!sh) {
    sh = ss.insertSheet(USERS);
    sh.getRange(1, 1, 1, 9).setValues([['username', 'uid', 'name', 'salt', 'hash', 'createdAt', 'fails', 'lockUntil', 'reset']]).setFontWeight('bold');
    sh.setFrozenRows(1);
    sh.getRange('A:E').setNumberFormat('@');
    sh.getRange('I:I').setNumberFormat('@');
  }
  return sh;
}

function findUser_(by, value) {
  const sh = users_(), n = sh.getLastRow();
  if (n < 2) return null;
  const col = by === 'uid' ? 1 : 0;
  const rows = sh.getRange(2, 1, n - 1, 9).getValues();
  for (let i = 0; i < rows.length; i++) {
    if (String(rows[i][col]) === String(value)) {
      const r = rows[i];
      return { row: i + 2, username: String(r[0]), uid: String(r[1]), name: String(r[2]), salt: String(r[3]), hash: String(r[4]), fails: +r[6] || 0, lockUntil: +r[7] || 0, reset: String(r[8] || '') };
    }
  }
  return null;
}

function userCount_() { return Math.max(0, users_().getLastRow() - 1); }

function sha_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)
    .map(b => ('0' + (b & 255).toString(16)).slice(-2)).join('');
}

function secret_() {
  const p = PropertiesService.getScriptProperties();
  let s = p.getProperty('SECRET');
  if (!s) { s = Utilities.getUuid() + Utilities.getUuid(); p.setProperty('SECRET', s); }
  return s;
}

function sign_(text) {
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(text, secret_())).replace(/=+$/, '');
}

/** token = uid.expiry.version.signature; the version changes when the password changes, which signs out other devices */
function token_(u) {
  const body = u.uid + '.' + (Date.now() + SESSION_DAYS * 864e5) + '.' + u.hash.slice(0, 8);
  return body + '.' + sign_(body);
}

function session_(token) {
  const p = String(token || '').split('.');
  if (p.length !== 4) throw new Error('not signed in');
  const body = p.slice(0, 3).join('.');
  if (sign_(body) !== p[3] || +p[1] < Date.now()) throw new Error('not signed in');
  const u = findUser_('uid', p[0]);
  if (!u || u.hash.slice(0, 8) !== p[2]) throw new Error('not signed in');
  return u.uid;
}

function goodKey_(k) { return /^[0-9a-f]{64}$/.test(String(k || '')); }
function cleanName_(n) { return String(n || '').trim().slice(0, 40); }

function result_(u) { return { token: token_(u), uid: u.uid, username: u.username, name: u.name }; }

function signup_(req) {
  const username = String(req.username || '').trim().toLowerCase(), name = cleanName_(req.name), code = String(req.code || '').trim().toUpperCase();
  if (!/^[a-z0-9_.]{3,24}$/.test(username)) throw new Error('ชื่อผู้ใช้ต้องเป็นตัวอังกฤษ ตัวเลข จุด หรือขีดล่าง 3–24 ตัว');
  if (!goodKey_(req.key) || !name) throw new Error('bad request');
  // the first account (the owner) needs no code; everyone after that needs a trip's invite code
  if (userCount_() > 0 && !tripByCode_(load_(), code)) throw new Error('ไม่พบรหัสเชิญนี้ ตรวจกับเพื่อนที่ชวนอีกครั้ง');
  if (findUser_('username', username)) throw new Error('มีคนใช้ชื่อผู้ใช้นี้แล้ว ลองชื่ออื่น');
  const salt = Utilities.getUuid();
  const u = { username: username, uid: 'a_' + Utilities.getUuid().replace(/-/g, '').slice(0, 20), name: name, salt: salt, hash: sha_(salt + req.key) };
  users_().appendRow([u.username, u.uid, u.name, u.salt, u.hash, Date.now(), 0, 0, '']);
  claim_(req.device, u.uid);
  return result_(u);
}

function login_(req) {
  const u = findUser_('username', String(req.username || '').trim().toLowerCase());
  if (!u) throw new Error('ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');
  if (u.lockUntil > Date.now()) throw new Error('ลองผิดหลายครั้งเกินไป รอ 15 นาทีแล้วลองใหม่');
  const sh = users_();
  if (!goodKey_(req.key) || sha_(u.salt + req.key) !== u.hash) {
    const f = u.fails + 1;
    sh.getRange(u.row, 7, 1, 2).setValues([[f >= 5 ? 0 : f, f >= 5 ? Date.now() + 15 * 60000 : 0]]);
    throw new Error(f >= 5 ? 'ลองผิดหลายครั้งเกินไป รอ 15 นาทีแล้วลองใหม่' : 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');
  }
  if (u.fails) sh.getRange(u.row, 7, 1, 2).setValues([[0, 0]]);
  claim_(req.device, u.uid);
  return result_(u);
}

function setKey_(u, key) {
  u.salt = Utilities.getUuid(); u.hash = sha_(u.salt + key);
  const sh = users_();
  sh.getRange(u.row, 4, 1, 2).setValues([[u.salt, u.hash]]);
  sh.getRange(u.row, 7, 1, 3).setValues([[0, 0, '']]);
  return result_(u);
}

function reset_(req) {
  const u = findUser_('username', String(req.username || '').trim().toLowerCase());
  const parts = u ? u.reset.split('|') : [];
  if (!u || parts.length !== 2 || +parts[1] < Date.now() || sha_(String(req.code || '').trim().toUpperCase()) !== parts[0]) throw new Error('รหัสรีเซ็ตไม่ถูกต้องหรือหมดอายุแล้ว');
  if (!goodKey_(req.key)) throw new Error('bad request');
  const out = setKey_(u, req.key);
  claim_(req.device, u.uid);
  return out;
}

function password_(uid, req) {
  const u = findUser_('uid', uid);
  if (!goodKey_(req.old) || sha_(u.salt + req.old) !== u.hash) throw new Error('รหัสผ่านเดิมไม่ถูกต้อง');
  if (!goodKey_(req.key)) throw new Error('bad request');
  return setKey_(u, req.key);
}

function rename_(uid, name) {
  name = cleanName_(name);
  if (!name) throw new Error('ใส่ชื่อเล่นก่อน');
  const u = findUser_('uid', uid);
  users_().getRange(u.row, 3).setValue(name);
  return { name: name };
}

/**
 * Owner tool: run from the Apps Script editor when a friend forgets their password.
 * Change the username below, Run, then send them the code from the log. It works for 24 hours.
 */
function makeResetCode() {
  const username = 'username_here';
  const u = findUser_('username', username.toLowerCase());
  if (!u) throw new Error('ไม่พบชื่อผู้ใช้ ' + username);
  const code = Utilities.getUuid().replace(/-/g, '').slice(0, 8).toUpperCase();
  users_().getRange(u.row, 9).setValue(sha_(code) + '|' + (Date.now() + 864e5));
  Logger.log('รหัสรีเซ็ตของ ' + username + ': ' + code + ' (ใช้ได้ 24 ชั่วโมง)');
}

/* ---------- who may see and change what ---------- */
function isMember_(trip, uid) { return !!trip && Array.isArray(trip.members) && trip.members.indexOf(uid) >= 0; }

function canSee_(map, path, uid) {
  const p = path.split('/');
  if (p[0] !== 'trips' || p.length < 2) return false;
  const t = map['trips/' + p[1]];
  return !!t && isMember_(t.data, uid);
}

function tripByCode_(map, code) {
  if (!/^[A-Z0-9]{6}$/.test(code || '')) return null;
  const k = Object.keys(map).find(p => map[p].col === 'trips' && map[p].data && String(map[p].data.inviteCode || '').toUpperCase() === code);
  return k ? { path: k, id: idOf_(k), data: map[k].data } : null;
}

/** what someone with the invite code sees before joining: names only, no costs or places */
function lookup_(code, uid) {
  const t = tripByCode_(load_(), String(code || '').trim().toUpperCase());
  if (!t) return null;
  return {
    id: t.id, name: t.data.name || '', start: t.data.start || '', end: t.data.end || '', inviteCode: t.data.inviteCode,
    people: (t.data.people || []).map(p => ({ id: p.id, name: p.name, uid: p.uid ? 'joined' : null })),
    member: isMember_(t.data, uid)
  };
}

function join_(req, uid) {
  const map = load_(), t = tripByCode_(map, String(req.code || '').trim().toUpperCase());
  if (!t) throw new Error('ไม่พบรหัสเชิญนี้ ตรวจกับเพื่อนที่ชวนอีกครั้ง');
  const d = t.data, ps = (d.people || []).slice(), who = String(req.who || '');
  const u = findUser_('uid', uid), name = cleanName_(req.name) || (u && u.name) || 'เพื่อน';
  const p = who && who !== '_new' ? ps.find(x => x.id === who) : null;
  if (p) { if (!p.uid) p.uid = uid; else if (p.uid !== uid) p.uids = Array.from(new Set((p.uids || []).concat([uid]))); }
  else ps.push({ id: 'p' + Utilities.getUuid().replace(/-/g, '').slice(0, 10), name: name, uid: uid });
  const members = Array.from(new Set((d.members || []).concat([uid])));
  writeDoc_(map, t.path, Object.assign({}, d, { people: ps, members: members }));
  return { id: t.id };
}

function writeDoc_(map, path, data) {
  const json = JSON.stringify(data);
  if (json.length > MAX_CELL) throw new Error('ข้อมูลรายการนี้ใหญ่เกินไป');
  sheet_().getRange(map[path].row, 1, 1, 4).setValues([[path, parentOf_(path), json, Date.now()]]);
  map[path].data = data;
}

/**
 * Trips made before accounts existed belong to a random id saved on each phone.
 * The first account to sign in on that phone takes those trips over, once.
 */
function claim_(device, uid) {
  device = String(device || '');
  if (!/^u_[a-z0-9]{8,40}$/.test(device)) return;
  const props = PropertiesService.getScriptProperties(), key = 'CLAIM_' + device;
  if (props.getProperty(key)) return;
  props.setProperty(key, uid);
  const map = load_();
  Object.keys(map).forEach(path => {
    const d = map[path].data;
    if (map[path].col !== 'trips' || !isMember_(d, device)) return;
    const swap = x => (x === device ? uid : x);
    const members = Array.from(new Set(d.members.map(swap)));
    const people = (d.people || []).map(p => Object.assign({}, p, { uid: p.uid ? swap(p.uid) : p.uid }, p.uids ? { uids: Array.from(new Set(p.uids.map(swap))) } : {}));
    writeDoc_(map, path, Object.assign({}, d, { members: members, people: people, createdBy: swap(d.createdBy) }));
  });
}

/* ================= files (Google Drive) ================= */
function rootFolder_() {
  const props = PropertiesService.getScriptProperties(), id = props.getProperty('ROOT_FOLDER');
  if (id) { try { const f = DriveApp.getFolderById(id); if (!f.isTrashed()) return f; } catch (x) {} }
  const f = DriveApp.createFolder(APP + ' - ไฟล์แนบ');
  props.setProperty('ROOT_FOLDER', f.getId());
  return f;
}

function upload_(req) {
  const type = String(req.type || 'application/octet-stream');
  const blob = Utilities.newBlob(Utilities.base64Decode(req.b64), type, String(req.name || 'file').slice(0, 120));
  const f = rootFolder_().createFile(blob);
  try { f.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (x) {}
  return { id: f.getId(), contentType: type, sizeBytes: f.getSize() };
}

function inRoot_(file) {
  const rootId = rootFolder_().getId(), it = file.getParents();
  while (it.hasNext()) if (it.next().getId() === rootId) return true;
  return false;
}

function deleteFile_(id) {
  try { const f = DriveApp.getFileById(id); if (inRoot_(f)) f.setTrashed(true); } catch (x) {}
  return { deleted: true };
}

function readFile_(id) {
  const f = DriveApp.getFileById(id);
  if (!inRoot_(f)) throw new Error('not found');
  const b = f.getBlob();
  return { type: b.getContentType(), b64: Utilities.base64Encode(b.getBytes()) };
}

/* ================= Google Maps ================= */
const MODES_ = {
  driving: Maps.DirectionFinder.Mode.DRIVING,
  walking: Maps.DirectionFinder.Mode.WALKING,
  transit: Maps.DirectionFinder.Mode.TRANSIT
};

function point_(df, q, origin) {
  const m = String(q).match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
  if (origin) return m ? df.setOrigin(+m[1], +m[2]) : df.setOrigin(String(q));
  return m ? df.setDestination(+m[1], +m[2]) : df.setDestination(String(q));
}

/** ระยะทาง (เมตร) และเวลา (วินาที) ของแต่ละคู่จุด: pairs = [[from, to], ...] เป็นพิกัด "lat,lng" หรือชื่อสถานที่ */
function route_(pairs, mode) {
  const cache = CacheService.getScriptCache();
  return pairs.slice(0, 25).map(p => {
    const key = 'L_' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, mode + '|' + p[0] + '|' + p[1]));
    const hit = cache.get(key);
    if (hit) return JSON.parse(hit);
    let out;
    try {
      let df = Maps.newDirectionFinder().setMode(MODES_[mode] || MODES_.driving).setLanguage('th');
      df = point_(df, p[0], true);
      df = point_(df, p[1], false);
      const d = df.getDirections();
      if (d.routes && d.routes.length) { const L = d.routes[0].legs[0]; out = { ok: true, m: L.distance.value, s: L.duration.value }; }
      else out = { ok: false };
    } catch (x) { out = { ok: false }; }
    try { cache.put(key, JSON.stringify(out), 21600); } catch (x) {}
    return out;
  });
}

function parseLoc_(s) {
  s = String(s || '');
  const m = s.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/) ||
    s.match(/[?&](?:q|query|ll|destination|daddr|center)=(-?\d+\.\d+)(?:,|%2C)\s*\+?(-?\d+\.\d+)/i) ||
    s.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
  return m ? { lat: +m[1], lng: +m[2] } : null;
}

/** อ่านพิกัดจากลิงก์ Google Maps รวมถึงลิงก์ย่อ maps.app.goo.gl */
function resolve_(url) {
  let u = String(url || '').trim(), name = '';
  if (!/^https?:\/\//i.test(u)) return null;
  for (let i = 0; i < 6; i++) {
    const pm = u.match(/\/place\/([^/@?]+)/);
    if (pm && !name) { try { name = decodeURIComponent(pm[1].replace(/\+/g, ' ')); } catch (x) {} }
    const g = parseLoc_(u);
    if (g) { g.name = name; return g; }
    let r;
    try { r = UrlFetchApp.fetch(u, { followRedirects: false, muteHttpExceptions: true }); } catch (x) { break; }
    const h = r.getHeaders(), loc = h.Location || h.location;
    if (loc) { u = Array.isArray(loc) ? loc[0] : loc; continue; }
    const body = r.getContentText().slice(0, 300000);
    const g2 = parseLoc_((body.match(/https:\/\/www\.google\.[^"'\s]*\/maps[^"'\s]*/) || [''])[0]);
    if (g2) { g2.name = name; return g2; }
    break;
  }
  const q = name || ((u.match(/[?&]q=([^&]+)/) || [])[1] ? decodeURIComponent(u.match(/[?&]q=([^&]+)/)[1].replace(/\+/g, ' ')) : '');
  if (q) {
    const res = Maps.newGeocoder().setLanguage('th').geocode(q);
    if (res.results && res.results.length) {
      const l = res.results[0].geometry.location;
      return { lat: l.lat, lng: l.lng, name: name || q };
    }
  }
  return null;
}
