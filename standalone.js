/* ทริปด้วยกัน — ตัวเชื่อมสำหรับเวอร์ชัน GitHub Pages
 * ทำให้แอปตัวเดียวกับใน Claude ใช้ Google Apps Script (Google Sheet + Drive + Maps) แทนบริการของ Claude
 * ฐานข้อมูล: เก็บเป็นเอกสารใน Sheet อัปเดตจากเพื่อนทุก ~8 วินาที
 */
(function () {
  'use strict';
  window.TRIP_STANDALONE = true;

  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} },
    del(k) { try { localStorage.removeItem(k); } catch (e) {} }
  };
  const API = () => (window.TRIP_API || store.get('tripApi') || '').trim();
  const API_OK = u => /^https:\/\/script\.google\.com\/.+\/exec$/.test(u || '');
  // invite links carry the backend URL, so friends who open one are connected without any setup
  try {
    const u = new URL(location.href), a = u.searchParams.get('api');
    if (a && API_OK(a)) { store.set('tripApi', a); u.searchParams.delete('api'); history.replaceState(null, '', u.pathname + u.search + u.hash); }
  } catch (e) {}
  window.TRIP_INVITE_URL = code => location.origin + location.pathname + '?api=' + encodeURIComponent(API()) + '#join-' + code;
  const rid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

  async function call(action, payload) {
    let res;
    try {
      res = await fetch(API(), {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(Object.assign({ action, token: store.get('tripTok') || '' }, payload || {}))
      });
    } catch (e) { throw { code: 'unavailable', message: 'เชื่อมต่อ Google Sheet ไม่ได้' }; }
    let j;
    try { j = await res.json(); } catch (e) { throw { code: 'unavailable', message: 'Apps Script ตอบกลับไม่ถูกต้อง ตรวจว่า deploy เป็น Web app ให้ Anyone ใช้ได้' }; }
    if (j.error === 'not signed in') { store.del('tripTok'); store.del('tripAcct'); location.reload(); throw { code: 'unauthenticated', message: j.error }; }
    if (j.error) throw { code: j.error === 'not found' ? 'invalid_argument' : 'internal', message: j.error };
    return j.result;
  }

  /* ---------- db: same surface the app uses in Claude ---------- */
  const meta = { fromCache: false, hasPendingWrites: false };
  const snapDoc = (path, d) => ({ id: path.split('/').pop(), exists: !!d, data: () => d || undefined, metadata: meta });
  const snapCol = list => {
    const docs = list.map(x => ({ id: x.id, exists: true, data: () => x.data, metadata: meta }));
    return { docs, size: docs.length, empty: !docs.length, docChanges: () => [], metadata: meta };
  };
  const subs = new Map();
  let sid = 0, timer = null, pulling = false, again = false;

  async function pull() {
    if (!subs.size) return;
    if (pulling) { again = true; return; }
    pulling = true;
    const list = [...subs.entries()];
    try {
      const res = await call('pull', { targets: list.map(([, s]) => s.target) });
      res.forEach((r, i) => {
        const [id, s] = list[i];
        if (!subs.has(id)) return;
        const j = JSON.stringify(r);
        if (j === s.last) return;
        s.last = j;
        try { s.next(s.target.t === 'doc' ? snapDoc(s.target.path, r.exists ? r.data : null) : snapCol(r.docs)); } catch (e) { console.error(e); }
      });
    } catch (e) { console.warn('sync', e); }
    pulling = false;
    if (again) { again = false; pull(); }
  }
  function schedule(ms) {
    clearTimeout(timer);
    timer = setTimeout(async () => { await pull(); schedule(document.hidden ? 30000 : 8000); }, ms);
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) schedule(100); });
  function subscribe(target, next) {
    const id = ++sid;
    subs.set(id, { target, next, last: null });
    schedule(30);
    return () => subs.delete(id);
  }
  async function write(op, path, data) {
    await call('write', { ops: [{ op, path, data: data === undefined ? null : JSON.parse(JSON.stringify(data)) }] });
    schedule(20);
  }
  function docRef(path) {
    return {
      id: path.split('/').pop(), path,
      get: async () => { const [r] = await call('pull', { targets: [{ t: 'doc', path }] }); return snapDoc(path, r.exists ? r.data : null); },
      set: d => write('set', path, d),
      update: d => write('update', path, d),
      delete: () => write('delete', path),
      onSnapshot: next => subscribe({ t: 'doc', path }, next),
      collection: c => query(path + '/' + c, [], 0)
    };
  }
  function query(path, where, lim) {
    return {
      path,
      where: (f, op, v) => query(path, where.concat([[f, op, v]]), lim),
      orderBy() { return this; },
      limit: n => query(path, where, n),
      get: async () => { const [r] = await call('pull', { targets: [{ t: 'col', path, where, limit: lim }] }); return snapCol(r.docs); },
      onSnapshot: next => subscribe({ t: 'col', path, where, limit: lim }, next),
      doc: id => docRef(path + '/' + (id || rid())),
      add: async d => { const r = docRef(path + '/' + rid()); await r.set(d); return r; }
    };
  }
  const db = { doc: docRef, collection: p => query(p, [], 0) };

  /* ---------- who is using this device ---------- */
  let device = store.get('tripUid');
  if (!device) { device = 'u_' + rid() + rid(); store.set('tripUid', device); }
  const acct = () => { try { return JSON.parse(store.get('tripAcct') || 'null'); } catch (e) { return null; } };
  let uid = (store.get('tripTok') && acct() && acct().uid) || device;
  const user = {
    id: async () => uid,
    me: async () => ({ id: uid, name: (acct() && acct().name) || store.get('tripMyName') || '', avatarUrl: '', color: '#0E7A6B', email: null, isOwner: true, canEdit: true }),
    isOwner: async () => true,
    canEdit: async () => true,
    can: async () => true,
    profiles: async ids => Object.fromEntries([].concat(ids).map(i => [i, { id: i, name: '', avatarUrl: '', color: '#0E7A6B', email: null, isMe: i === uid, guest: false }])),
    search: async () => []
  };

  /* ---------- files go to Google Drive ---------- */
  const readB64 = blob => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = rej; r.readAsDataURL(blob); });
  const loadImg = file => new Promise((res, rej) => { const u = URL.createObjectURL(file); const im = new Image(); im.onload = () => { res(im); URL.revokeObjectURL(u); }; im.onerror = rej; im.src = u; });
  async function shrink(file) {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size < 1.5e6) return file;
    try {
      const im = await loadImg(file), sc = Math.min(1, 2000 / Math.max(im.naturalWidth, im.naturalHeight));
      const c = document.createElement('canvas'); c.width = Math.round(im.naturalWidth * sc); c.height = Math.round(im.naturalHeight * sc);
      c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
      const b = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.85));
      return b || file;
    } catch (e) { return file; }
  }
  const assets = {
    async upload(file, opt) {
      const small = await shrink(file);
      if (small.size > 25 * 1024 * 1024) throw { code: 'too_large' };
      const type = small === file ? ((opt && opt.type) || file.type || 'application/octet-stream') : 'image/jpeg';
      const r = await call('upload', { name: file.name || 'file', type, b64: await readB64(small) });
      return { id: r.id, url: window.TRIP_BLOB_URL(r.id), sizeBytes: r.sizeBytes, contentType: r.contentType };
    },
    async delete(id) { return call('deleteFile', { id }); },
    async list() { return { assets: [], usage: {} }; }
  };
  window.TRIP_BLOB_URL = id => 'https://drive.google.com/thumbnail?id=' + encodeURIComponent(id) + '&sz=w1600';
  window.TRIP_FILE_URL = id => 'https://drive.google.com/file/d/' + encodeURIComponent(id) + '/view';
  window.TRIP_FETCH_DATAURL = async id => { const r = await call('file', { id }); return 'data:' + r.type + ';base64,' + r.b64; };

  /* ---------- Google Maps through Apps Script ---------- */
  window.TRIP_ROUTE = (pairs, mode) => call('route', { pairs, mode });
  window.TRIP_RESOLVE = url => call('resolve', { url });

  /* ---------- saving a generated file (PDF) ---------- */
  const downloads = {
    async save({ filename, data }) {
      const blob = data instanceof Blob ? data : new Blob([data]);
      const u = URL.createObjectURL(blob), a = document.createElement('a');
      a.href = u; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(u), 60000);
      return { status: 'saved' };
    }
  };

  /* ---------- first run: ask for the Apps Script URL ---------- */
  function setupScreen(msg) {
    const v = document.getElementById('view');
    if (!v) return;
    v.innerHTML = `<div class="card pad stack" style="margin-top:8px">
      <div><span class="eyebrow">ตั้งค่าครั้งแรก</span><h2 style="font-size:22px">เชื่อมกับ Google Sheet</h2></div>
      <p style="margin:0"><b>ถ้าเพื่อนชวนมา</b> ให้เปิดจากลิงก์เชิญที่เพื่อนส่งให้ จะเข้าได้เลยโดยไม่ต้องตั้งค่า</p>
      <p style="margin:0">ถ้าคุณเป็นเจ้าของ วาง Web app URL ของ Apps Script (ลงท้ายด้วย <span class="num">/exec</span>) ที่ได้จากขั้นตอน Deploy ใน README</p>
      <div class="field"><label for="apiUrl">Web app URL</label><input class="inp num" id="apiUrl" placeholder="https://script.google.com/macros/s/…/exec" value="${API().replace(/"/g, '&quot;')}"></div>
      <div class="hint err" id="apiMsg">${msg || ''}</div>
      <div class="row" style="justify-content:flex-end"><button class="btn pri" id="apiSave">เชื่อมต่อ</button></div></div>`;
    document.getElementById('apiSave').onclick = async () => {
      const u = document.getElementById('apiUrl').value.trim(), m = document.getElementById('apiMsg');
      if (!API_OK(u)) { m.textContent = 'URL ต้องขึ้นต้นด้วย https://script.google.com/ และลงท้ายด้วย /exec'; return; }
      m.className = 'hint'; m.textContent = 'กำลังทดสอบ…';
      try {
        const r = await fetch(u); const j = await r.json();
        if (!j.ok) throw 0;
        store.set('tripApi', u); location.reload();
      } catch (e) { m.className = 'hint err'; m.textContent = 'เชื่อมต่อไม่ได้ ตรวจว่า deploy เป็น Web app และตั้ง Who has access เป็น Anyone'; }
    };
  }
  window.TRIP_RESET_API = () => { store.del('tripApi'); location.reload(); };

  /* ---------- accounts: username + password, kept in the Google Sheet ---------- */
  // the password never leaves the device: it is stretched here (PBKDF2) and only the result is sent
  async function derive(username, pw) {
    const enc = new TextEncoder();
    const k = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: enc.encode('tripitinerary:' + username), iterations: 120000, hash: 'SHA-256' }, k, 256);
    return [...new Uint8Array(bits)].map(x => x.toString(16).padStart(2, '0')).join('');
  }
  function signedIn(r) {
    store.set('tripTok', r.token);
    store.set('tripAcct', JSON.stringify({ uid: r.uid, username: r.username, name: r.name }));
  }
  window.TRIP_ACCOUNT = () => (store.get('tripTok') && acct()) || null;
  window.TRIP_LOGOUT = () => { store.del('tripTok'); store.del('tripAcct'); try { Object.keys(localStorage).filter(k => k.startsWith('tripCache:')).forEach(k => localStorage.removeItem(k)); } catch (e) {} location.hash = ''; location.reload(); };
  window.TRIP_RENAME = async name => { const r = await call('rename', { name }); const a = acct(); store.set('tripAcct', JSON.stringify(Object.assign({}, a, { name: r.name }))); return r; };
  window.TRIP_PASSWORD = async (oldPw, newPw) => { const a = acct(); const r = await call('password', { old: await derive(a.username, oldPw), key: await derive(a.username, newPw) }); signedIn(r); return true; };
  window.TRIP_LOOKUP = code => call('lookup', { code });
  window.TRIP_JOIN = (code, who, name) => call('join', { code, who, name });

  const GATE_PIC = `<svg viewBox="0 0 400 220" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <rect width="400" height="220" fill="#D6E8F7"/><circle cx="312" cy="62" r="30" fill="#F2C14E"/>
    <path d="M0 170 L90 92 L150 140 L220 70 L300 150 L350 118 L400 150 V220 H0Z" fill="#9FC3E3"/>
    <path d="M0 190 L70 150 L140 182 L230 128 L320 186 L400 160 V220 H0Z" fill="#1F3B57"/>
    <path d="M40 214 C120 196 180 210 250 196 S360 200 400 190" stroke="#FBF7EF" stroke-width="3" stroke-dasharray="2 9" stroke-linecap="round" fill="none"/>
    <circle cx="40" cy="214" r="6" fill="#F2C14E"/></svg>`;

  function gate(onDone) {
    const v = document.getElementById('view'), tabs = document.getElementById('tabs');
    if (tabs) tabs.hidden = true;
    const top = document.getElementById('topInner');
    if (top) top.innerHTML = '<h1>ทริปด้วยกัน</h1>';
    const inviteCode = ((location.hash || '').match(/^#join-([A-Za-z0-9]{6})$/) || [])[1] || '';
    let mode = inviteCode ? 'signup' : 'login', keepName = '';
    const T = {
      login: ['เข้าสู่ระบบ', 'เข้าสู่ระบบ'],
      signup: ['สมัครบัญชี', 'สมัครและเข้าใช้งาน'],
      reset: ['ตั้งรหัสผ่านใหม่', 'บันทึกรหัสผ่านใหม่']
    };
    const esc = x => String(x).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    function draw() {
      v.innerHTML = `<div class="gate"><div class="gate-pic">${GATE_PIC}</div><form class="gate-form" novalidate>
        <h2>${T[mode][0]}</h2>
        ${mode === 'reset' ? '<p class="hint">ขอรหัสรีเซ็ตจากเจ้าของแอพ แล้วใส่พร้อมรหัสผ่านใหม่</p>' : ''}
        ${mode === 'signup' ? `<div class="field"><label for="auCode">รหัสเชิญจากเพื่อน 6 ตัว</label><input class="inp num" id="auCode" maxlength="6" autocapitalize="characters" style="text-transform:uppercase;letter-spacing:.15em" value="${esc(inviteCode)}"></div>
          <div class="field"><label for="auName">ชื่อเล่น</label><input class="inp" id="auName" maxlength="40" autocomplete="nickname"></div>` : ''}
        <div class="field"><label for="auUser">ชื่อผู้ใช้</label><input class="inp" id="auUser" autocomplete="username" autocapitalize="none" spellcheck="false" value="${esc(keepName)}">${mode === 'signup' ? '<span class="hint">ตัวอังกฤษหรือตัวเลข 3 ตัวขึ้นไป</span>' : ''}</div>
        ${mode === 'reset' ? '<div class="field"><label for="auReset">รหัสรีเซ็ต</label><input class="inp num" id="auReset" autocomplete="one-time-code" autocapitalize="characters"></div>' : ''}
        <div class="field"><label for="auPw">${mode === 'reset' ? 'รหัสผ่านใหม่' : 'รหัสผ่าน'}</label><div class="pw"><input class="inp" id="auPw" type="password" autocomplete="${mode === 'login' ? 'current' : 'new'}-password"><button type="button" class="btn" id="auEye" aria-pressed="false">ดู</button></div>${mode === 'login' ? '' : '<span class="hint">อย่างน้อย 8 ตัว</span>'}</div>
        <div class="err" id="auMsg" role="alert"></div>
        <button class="btn pri" id="auGo">${T[mode][1]}</button>
        <div class="gate-alt">${mode === 'login' ? '<button type="button" data-m="signup">มีรหัสเชิญ สมัครบัญชีใหม่</button><button type="button" data-m="reset">ลืมรหัสผ่าน</button>' : '<button type="button" data-m="login">มีบัญชีแล้ว เข้าสู่ระบบ</button>'}</div>
       </form></div>`;
      const q = s => v.querySelector(s), msg = q('#auMsg');
      v.querySelectorAll('[data-m]').forEach(b => b.onclick = () => { keepName = q('#auUser').value; mode = b.dataset.m; draw(); v.querySelector('input').focus(); });
      q('#auEye').onclick = () => { const p = q('#auPw'), on = p.type === 'password'; p.type = on ? 'text' : 'password'; q('#auEye').textContent = on ? 'ซ่อน' : 'ดู'; q('#auEye').setAttribute('aria-pressed', on); };
      q('form').onsubmit = async ev => {
        ev.preventDefault();
        const username = q('#auUser').value.trim().toLowerCase(), pw = q('#auPw').value, val = s => (q(s) ? q(s).value.trim() : ''), code = val('#auCode').toUpperCase();
        const bad = (t, s) => { msg.textContent = t; if (s) q(s).focus(); };
        if (mode === 'signup' && code && code.length !== 6) return bad('รหัสเชิญต้องมี 6 ตัว', '#auCode');
        if (mode === 'signup' && !val('#auName')) return bad('ใส่ชื่อเล่นก่อน', '#auName');
        if (!/^[a-z0-9_.]{3,24}$/.test(username)) return bad('ชื่อผู้ใช้ต้องเป็นตัวอังกฤษ ตัวเลข จุด หรือขีดล่าง 3–24 ตัว', '#auUser');
        if (mode === 'login' ? !pw : pw.length < 8) return bad(mode === 'login' ? 'ใส่รหัสผ่านก่อน' : 'รหัสผ่านต้องมีอย่างน้อย 8 ตัว', '#auPw');
        const go = q('#auGo'); go.disabled = true; go.textContent = 'กำลังเข้าใช้งาน'; msg.textContent = '';
        try {
          const r = await call(mode, { username, key: await derive(username, pw), name: val('#auName'), code: mode === 'reset' ? val('#auReset') : code, device });
          signedIn(r);
          if (mode === 'signup' && code && !inviteCode) location.hash = '#join-' + code;
          onDone(r);
        } catch (e) {
          msg.textContent = (e && e.code !== 'unavailable' && e.message) || 'เชื่อมต่อ Google Sheet ไม่ได้';
          go.disabled = false; go.textContent = T[mode][1];
        }
      };
    }
    draw();
  }

  const caps = { db, user, assets, downloads };
  if (!API()) {
    window.claude = { use: () => new Promise(() => {}) };
    document.addEventListener('DOMContentLoaded', () => setupScreen(''));
  } else if (window.TRIP_ACCOUNT()) {
    window.claude = { use: async name => caps[name] || null };
  } else {
    // ask the backend whether it has accounts; an older Apps Script keeps the old no-login mode
    let release;
    const ready = new Promise(r => { release = r; });
    window.claude = { use: async name => { await ready; return caps[name] || null; } };
    const check = fetch(API()).then(r => r.json()).catch(() => ({}));
    document.addEventListener('DOMContentLoaded', async () => {
      const info = await check;
      if (!info.auth) { release(); return; }
      gate(r => { uid = r.uid; release(); });
    });
  }
})();
