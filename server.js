// DR Bus Body - ระบบใบเสนอราคา / ใบวางบิล / ใบเสร็จรับเงิน
// ไม่ต้องติดตั้งแพ็กเกจเพิ่ม ใช้ Node.js 18 ขึ้นไปเท่านั้น
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// โหลดค่าจาก .env อัตโนมัติ (ถ้ามี)
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    const lines = fs.readFileSync(envPath, 'utf8').split('\n');
    for (const line of lines) {
      const match = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
      if (match) {
        const key = match[1];
        let val = (match[2] || '').trim().replace(/^['"]|['"]$/g, '');
        if (!process.env[key]) process.env[key] = val;
      }
    }
  }
} catch (e) {}

const PORT = process.env.PORT || 3000;
const DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DIR, 'data.json');
const SECURE = process.env.COOKIE_SECURE === '1'; // ตั้งเป็น 1 เมื่อใช้ผ่าน https
const HOST = process.env.HOST || '0.0.0.0';       // ใช้ 127.0.0.1 เมื่อมี nginx อยู่ด้านหน้า
const TRUST_PROXY = process.env.TRUST_PROXY === '1'; // ตั้งเป็น 1 เมื่ออยู่หลัง nginx / Cloudflare / Render
const DAY = 86400000;

// การตั้งค่า Supabase (สำหรับรันบน Free Cloud เช่น Render หรือ Vercel)
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY || process.env.SUPABASE_ANON_KEY || '';
const USE_SUPABASE = Boolean(SUPABASE_URL && SUPABASE_KEY);

try { fs.mkdirSync(DIR, { recursive: true }); } catch (e) {}

let DB = { docs: {}, customers: {}, jobs: {}, users: {}, company: {}, sessions: {}, files: {}, deposits: {}, parts: {}, stockMoves: {} };
let isLoaded = false;
let loadPromise = null;

// สำรองข้อมูลลง Local Disk (เมื่ออยู่ในสภาพแวดล้อมที่เขียนดิสก์ได้)
function persistLocal() {
  try {
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(DB));
    fs.renameSync(tmp, FILE);
  } catch (e) {
    // ข้ามเมื่อทำงานบนเซิร์ฟเวอร์แบบ Read-only หรือ Ephemeral
  }
}

// ซิงก์ข้อมูลไปยัง Supabase แบบ Asynchronous
async function persistRemote(collection, id, data, isDelete = false) {
  if (!USE_SUPABASE) return;
  try {
    if (isDelete) {
      await fetch(`${SUPABASE_URL}/rest/v1/dr_records?collection=eq.${encodeURIComponent(collection)}&id=eq.${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: {
          'apikey': SUPABASE_KEY,
          'Authorization': `Bearer ${SUPABASE_KEY}`
        }
      });
    } else {
      await fetch(`${SUPABASE_URL}/rest/v1/dr_records`, {
        method: 'POST',
        headers: {
          'apikey': SUPABASE_KEY,
          'Authorization': `Bearer ${SUPABASE_KEY}`,
          'Content-Type': 'application/json',
          'Prefer': 'resolution=merge-duplicates'
        },
        body: JSON.stringify({
          collection,
          id: String(id),
          data: data,
          updated_at: new Date().toISOString()
        })
      });
    }
  } catch (err) {
    console.error(`[Supabase] เกิดข้อผิดพลาดในการบันทึก ${collection}/${id}:`, err.message);
  }
}

// ฟังก์ชันรวมสำหรับบันทึกข้อมูล
function persist(collection, id, data, isDelete = false) {
  persistLocal();
  if (USE_SUPABASE && collection && id) {
    persistRemote(collection, id, data, isDelete);
  }
}

const SEED_DEPOSITS = [
  { id: 'dep-001', company: 'หจก. ดีอาร์.บัสบอดี้', inName: 'ดีอาร์(โอน)', group: 'dr', title: 'ท่าเรือสัตหีบ(รถห้องน้ำ)', name: 'ท่าเรือสัตหีบ(รถห้องน้ำ)', amount: 158250, duration: '-', period: '-', startDate: '', endDate: '', contractStart: '', contractEnd: '', dueDate: '2026-10-28', status: 'ค้ำประกันอยู่', note: '' },
  { id: 'dep-002', company: 'หจก. ดีอาร์.บัสบอดี้', inName: 'ดีอาร์(โอน)', group: 'dr', title: 'ไนท์ซาฟารี', name: 'ไนท์ซาฟารี', amount: 42450, duration: '320 วัน', period: '320 วัน', startDate: '', endDate: '', contractStart: '', contractEnd: '', dueDate: '2026-11-04', status: 'ค้ำประกันอยู่', note: '' }
];

// โหลดข้อมูลเริ่มต้นจาก Local File หรือ Supabase
async function initDB() {
  if (isLoaded) return;
  if (!loadPromise) {
    loadPromise = (async () => {
      // 1. โหลดข้อมูลเดิมจาก Local File ก่อน (ถ้ามี)
      try {
        if (fs.existsSync(FILE)) {
          DB = { ...DB, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) };
        }
      } catch (e) {}

      // 2. หากกำหนดค่า Supabase ไว้ ให้ดึงข้อมูลล่าสุดจาก Supabase
      if (USE_SUPABASE) {
        try {
          console.log('[Supabase] กำลังเชื่อมต่อกับฐานข้อมูลคลาวด์...');
          const res = await fetch(`${SUPABASE_URL}/rest/v1/dr_records?select=collection,id,data,updated_at`, {
            headers: {
              'apikey': SUPABASE_KEY,
              'Authorization': `Bearer ${SUPABASE_KEY}`
            }
          });
          if (res.ok) {
            const rows = await res.json();
            if (rows.length > 0) {
              for (const row of rows) {
                if (row.collection === 'company') {
                  DB.company = row.data || {};
                } else if (DB[row.collection]) {
                  const item = row.data;
                  if (item && typeof item === 'object') {
                    if (row.collection === 'docs' && !item.createdAt && row.updated_at) {
                      item.createdAt = row.updated_at;
                    }
                  }
                  DB[row.collection][row.id] = item;
                }
              }
              console.log(`[Supabase] โหลดข้อมูลเรียบร้อยแล้ว (${rows.length} รายการ)`);
            } else if (Object.keys(DB.users).length > 0) {
              // ฐานข้อมูลบน Supabase ยังว่างเปล่า แต่มีข้อมูลในเครื่อง นำข้อมูลขึ้น Supabase ให้อัตโนมัติ
              console.log('[Supabase] ฐานข้อมูลว่างเปล่า กำลังอัปโหลดข้อมูลจากในเครื่องขึ้น Supabase...');
              const batch = [];
              for (const col of ['docs', 'customers', 'jobs', 'users', 'sessions', 'files', 'deposits', 'parts', 'stockMoves']) {
                for (const [id, val] of Object.entries(DB[col] || {})) {
                  batch.push({ collection: col, id, data: val, updated_at: new Date().toISOString() });
                }
              }
              if (DB.company && Object.keys(DB.company).length > 0) {
                batch.push({ collection: 'company', id: 'profile', data: DB.company, updated_at: new Date().toISOString() });
              }
              if (batch.length > 0) {
                await fetch(`${SUPABASE_URL}/rest/v1/dr_records`, {
                  method: 'POST',
                  headers: {
                    'apikey': SUPABASE_KEY,
                    'Authorization': `Bearer ${SUPABASE_KEY}`,
                    'Content-Type': 'application/json',
                    'Prefer': 'resolution=merge-duplicates'
                  },
                  body: JSON.stringify(batch)
                });
                console.log(`[Supabase] อัปโหลดข้อมูลเริ่มต้นขึ้น Supabase แล้ว (${batch.length} รายการ)`);
              }
            }
          } else {
            console.error('[Supabase] ไม่สามารถดึงข้อมูลได้ (Status):', res.status, await res.text());
          }
        } catch (err) {
          console.error('[Supabase] ไม่สามารถเชื่อมต่อได้:', err.message);
        }
      }
      if (!DB.deposits) DB.deposits = {};
      if (!DB.parts) DB.parts = {};
      if (!DB.stockMoves) DB.stockMoves = {};
      // ลบรายการของดาวรุ่งทราเวลออกทั้งหมด ไม่ให้มีกลุ่มบริษัทอื่น มีแต่ หจก.ดีอาร์.บัสบอดี้
      for (const [id, dep] of Object.entries(DB.deposits)) {
        const text = `${dep.company || ''} ${dep.inName || ''} ${dep.group || ''} ${dep.name || ''} ${dep.title || ''}`;
        if (text.includes('ดาวรุ่ง') || ['dep-003', 'dep-004', 'dep-005', 'dep-006'].includes(id)) {
          delete DB.deposits[id];
          persist('deposits', id, null, true);
        }
      }
      for (const dep of SEED_DEPOSITS) {
        if (!DB.deposits[dep.id] || !DB.deposits[dep.id].title) {
          DB.deposits[dep.id] = { ...(DB.deposits[dep.id] || {}), ...dep };
          persist('deposits', dep.id, DB.deposits[dep.id]);
        }
      }
      isLoaded = true;
    })();
  }
  return loadPromise;
}

const uid = () => crypto.randomBytes(8).toString('hex');
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
const safeEq = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const pub = u => ({ id: u.id, name: u.name, username: u.username, role: u.role });

function json(res, code, obj, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
}

function body(req) {
  return new Promise((ok, no) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > 25e6) { req.destroy(); no(new Error('ไฟล์มีขนาดใหญ่เกินไป')); } });
    req.on('end', () => { try { ok(s ? JSON.parse(s) : {}); } catch (e) { no(e); } });
  });
}

const IDLE_TIMEOUT_MS = 60 * 60 * 1000;      // 60 นาที (Sliding Expiration)
const ABS_TIMEOUT_MS  = 8 * 60 * 60 * 1000;  // 8 ชั่วโมง (Absolute Timeout)
const sessLastPersist = {};
const clearCookieHeader = () => `sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${SECURE ? '; Secure' : ''}`;

function getSession(req) {
  const m = /(?:^|;\s*)sid=([a-f0-9]+)/.exec(req.headers.cookie || '');
  if (!m) return { user: null, sid: null, s: null, reason: null };
  const sid = m[1];
  const s = DB.sessions[sid];
  if (!s) return { user: null, sid: null, s: null, reason: null };
  const now = Date.now();
  const absExp = s.absExp || (s.createdAt ? s.createdAt + ABS_TIMEOUT_MS : s.exp);
  const idleExp = s.lastActive ? (s.lastActive + IDLE_TIMEOUT_MS) : s.exp;
  if (now >= absExp) {
    delete DB.sessions[sid];
    delete sessLastPersist[sid];
    persist('sessions', sid, null, true);
    return { user: null, sid, s: null, reason: 'absolute' };
  }
  if (now >= idleExp) {
    delete DB.sessions[sid];
    delete sessLastPersist[sid];
    persist('sessions', sid, null, true);
    return { user: null, sid, s: null, reason: 'idle' };
  }
  const user = DB.users[s.uid] || null;
  if (!user) {
    delete DB.sessions[sid];
    delete sessLastPersist[sid];
    persist('sessions', sid, null, true);
    return { user: null, sid, s: null, reason: null };
  }
  return { user, sid, s, reason: null };
}

function touchSession(sessObj) {
  if (!sessObj || !sessObj.s || !sessObj.sid) return;
  const now = Date.now();
  const s = sessObj.s;
  const absExp = s.absExp || (s.createdAt ? s.createdAt + ABS_TIMEOUT_MS : now + ABS_TIMEOUT_MS);
  s.createdAt = s.createdAt || (absExp - ABS_TIMEOUT_MS);
  s.absExp = absExp;
  s.lastActive = now;
  s.exp = Math.min(absExp, now + IDLE_TIMEOUT_MS);
  if (now - (sessLastPersist[sessObj.sid] || 0) >= 30000) {
    sessLastPersist[sessObj.sid] = now;
    persist('sessions', sessObj.sid, s);
  }
}

function sessionMeta(s) {
  if (!s) return null;
  const absExp = s.absExp || (s.createdAt ? s.createdAt + ABS_TIMEOUT_MS : s.exp);
  const lastActive = s.lastActive || Date.now();
  return {
    idleMs: IDLE_TIMEOUT_MS,
    absMs: ABS_TIMEOUT_MS,
    lastActive,
    absExp,
    idleExp: Math.min(absExp, lastActive + IDLE_TIMEOUT_MS)
  };
}

function startSession(res, user) {
  const t = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const sess = { uid: user.id, createdAt: now, lastActive: now, absExp: now + ABS_TIMEOUT_MS, exp: now + IDLE_TIMEOUT_MS };
  DB.sessions[t] = sess;
  sessLastPersist[t] = now;
  persist('sessions', t, sess);
  for (const k of Object.keys(DB.sessions)) {
    const sk = DB.sessions[k];
    const kAbs = sk.absExp || (sk.createdAt ? sk.createdAt + ABS_TIMEOUT_MS : sk.exp);
    const kIdle = sk.lastActive ? (sk.lastActive + IDLE_TIMEOUT_MS) : sk.exp;
    if (now >= kAbs || now >= kIdle) {
      delete DB.sessions[k];
      delete sessLastPersist[k];
      persist('sessions', k, null, true);
    }
  }
  return {
    headers: { 'Set-Cookie': `sid=${t}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${8 * 3600}${SECURE ? '; Secure' : ''}` },
    session: sessionMeta(sess)
  };
}

// จำกัดการเดารหัสผ่าน: ผิดเกิน 8 ครั้งใน 10 นาที จะถูกบล็อกชั่วคราว
const fails = {};
const blocked = ip => (fails[ip] || []).filter(t => t > Date.now() - 600000).length >= 8;
const fail = ip => { fails[ip] = (fails[ip] || []).filter(t => t > Date.now() - 600000).concat(Date.now()); };

const admins = () => Object.values(DB.users).filter(u => u.role === 'admin');
const isAdmin = u => u && u.role === 'admin';
const COL = { docs: 'docs', customers: 'customers', jobs: 'jobs', files: 'files', deposits: 'deposits', parts: 'parts', stockMoves: 'stockMoves' };
const BRANCHES = { banpong: 'บ้านโป่ง', chiangmai: 'เชียงใหม่' };
const nextMoveNo = (type, dateStr) => {
  const pre = type === 'receive' ? 'IN' : type === 'transfer' ? 'TR' : 'ISS';
  const d = (dateStr && /^\d{4}-\d{2}/.test(dateStr)) ? dateStr : new Date().toISOString().slice(0, 10);
  const ym = d.slice(2, 4) + d.slice(5, 7);
  const prefix = `${pre}-${ym}-`;
  let maxN = 0;
  for (const mv of Object.values(DB.stockMoves || {})) {
    if (String(mv.moveNo || '').startsWith(prefix)) {
      const n = parseInt(mv.moveNo.slice(prefix.length), 10);
      if (n > maxN) maxN = n;
    }
  }
  return prefix + String(maxN + 1).padStart(3, '0');
};

async function api(req, res, url) {
  const ip = TRUST_PROXY ? (req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.socket.remoteAddress) : req.socket.remoteAddress;
  const sessObj = getSession(req);
  const u = sessObj.user;
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
  const m = req.method, r = parts[1], id = parts[2];

  if (r === 'status' && m === 'GET') {
    const extraHeaders = (!u && sessObj.reason) ? { 'Set-Cookie': clearCookieHeader() } : {};
    return json(res, 200, {
      setup: Object.keys(DB.users).length === 0,
      me: u ? pub(u) : null,
      storage: USE_SUPABASE ? 'supabase' : 'local',
      session: u ? sessionMeta(sessObj.s) : null,
      expiredReason: !u ? (sessObj.reason || null) : null
    }, extraHeaders);
  }

  if (r === 'setup' && m === 'POST') {
    if (Object.keys(DB.users).length) return json(res, 403, { error: 'ตั้งค่าแล้ว' });
    const b = await body(req);
    const username = String(b.username || '').trim().toLowerCase();
    if (!b.name || !username || String(b.password || '').length < 6) return json(res, 400, { error: 'กรอกให้ครบ และรหัสผ่านอย่างน้อย 6 ตัวอักษร' });
    const salt = uid(), nu = { id: uid(), name: String(b.name).trim(), username, role: 'admin', salt, hash: hashPw(b.password, salt) };
    DB.users[nu.id] = nu;
    persist('users', nu.id, nu);
    const started = startSession(res, nu);
    return json(res, 200, { me: pub(nu), session: started.session }, started.headers);
  }

  if (r === 'login' && m === 'POST') {
    if (blocked(ip)) return json(res, 429, { error: 'ลองผิดหลายครั้งเกินไป กรุณารอสักครู่' });
    const b = await body(req);
    const nu = Object.values(DB.users).find(x => x.username === String(b.username || '').trim().toLowerCase());
    if (!nu || !safeEq(hashPw(String(b.password || ''), nu.salt), nu.hash)) { fail(ip); return json(res, 401, { error: 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง' }); }
    const started = startSession(res, nu);
    return json(res, 200, { me: pub(nu), session: started.session }, started.headers);
  }

  if (r === 'logout' && m === 'POST') {
    const c = /(?:^|;\s*)sid=([a-f0-9]+)/.exec(req.headers.cookie || '');
    if (c && DB.sessions[c[1]]) {
      delete DB.sessions[c[1]];
      delete sessLastPersist[c[1]];
      persist('sessions', c[1], null, true);
    }
    return json(res, 200, { ok: true }, { 'Set-Cookie': clearCookieHeader() });
  }

  if (!u) {
    if (sessObj.reason) {
      const msg = sessObj.reason === 'absolute'
        ? 'เซสชันหมดอายุครบระยะเวลาสูงสุด 8 ชั่วโมง กรุณาเข้าสู่ระบบใหม่'
        : 'เซสชันหมดอายุเนื่องจากไม่มีการเคลื่อนไหวเกิน 60 นาที';
      return json(res, 401, { error: msg, reason: sessObj.reason }, { 'Set-Cookie': clearCookieHeader() });
    }
    return json(res, 401, { error: 'กรุณาเข้าสู่ระบบ' });
  }

  const isBgPoll = (r === 'state' && m === 'GET' && url.searchParams.get('bg') === '1');
  if (!isBgPoll) touchSession(sessObj);

  if (r === 'session' && parts[2] === 'ping' && m === 'POST') {
    return json(res, 200, { ok: true, session: sessionMeta(sessObj.s) });
  }

  if (r === 'state' && m === 'GET')
    return json(res, 200, {
      docs: Object.values(DB.docs), jobs: Object.values(DB.jobs), cust: Object.values(DB.customers), files: Object.values(DB.files || {}), deposits: Object.values(DB.deposits || {}), parts: Object.values(DB.parts || {}), stockMoves: Object.values(DB.stockMoves || {}), co: DB.company,
      users: isAdmin(u) ? Object.values(DB.users).map(pub) : [],
      session: sessionMeta(sessObj.s)
    });

  if (r === 'stock' && m === 'POST') {
    const act = parts[2];
    const b = await body(req);

    if (act === 'move') {
      const type = b.type;
      if (!['receive', 'issue', 'transfer'].includes(type)) return json(res, 400, { error: 'ประเภทรายการไม่ถูกต้อง' });
      const fromB = b.fromBranch, toB = b.toBranch;
      if ((type === 'issue' || type === 'transfer') && !BRANCHES[fromB]) return json(res, 400, { error: 'กรุณาระบุสาขาต้นทาง' });
      if ((type === 'receive' || type === 'transfer') && !BRANCHES[toB]) return json(res, 400, { error: 'กรุณาระบุสาขาปลายทาง' });
      if (type === 'transfer' && fromB === toB) return json(res, 400, { error: 'สาขาต้นทางและปลายทางต้องไม่ซ้ำกัน' });
      const requester = String(b.requester || '').trim();
      if (type === 'issue' && !requester) return json(res, 400, { error: 'กรุณาระบุชื่อผู้เบิก' });
      const jobId = type === 'issue' && b.jobId ? String(b.jobId) : '';
      const job = jobId ? DB.jobs[jobId] : null;
      if (jobId && !job) return json(res, 404, { error: 'ไม่พบงานซ่อมที่เลือก' });

      const rawItems = Array.isArray(b.items) ? b.items : [];
      if (!rawItems.length) return json(res, 400, { error: 'กรุณาเพิ่มรายการอะไหล่อย่างน้อย 1 รายการ' });
      const normItems = [];
      const needByPart = {};
      for (const it of rawItems) {
        const pid = String(it.partId || '');
        const qty = Number(it.qty);
        const p = DB.parts[pid];
        if (!p) return json(res, 404, { error: 'ไม่พบรหัสอะไหล่ในระบบ' });
        if (!Number.isFinite(qty) || qty <= 0) return json(res, 400, { error: `จำนวนของ "${p.name}" ต้องมากกว่า 0` });
        needByPart[pid] = (needByPart[pid] || 0) + qty;
        const ucIn = Number(it.unitCost);
        const unitCost = type === 'receive' ? (Number.isFinite(ucIn) && ucIn > 0 ? ucIn : (Number(p.cost) || 0)) : (Number(p.cost) || 0);
        normItems.push({ partId: pid, code: p.code || '', name: p.name, unit: p.unit || 'ชิ้น', qty, unitCost });
      }

      if (type === 'issue' || type === 'transfer') {
        for (const [pid, need] of Object.entries(needByPart)) {
          const p = DB.parts[pid];
          const avail = Number((p.stock && p.stock[fromB]) || 0);
          if (avail < need) {
            return json(res, 400, { error: `สต๊อกสาขา${BRANCHES[fromB]} ไม่พอสำหรับ "${p.name}" (คงเหลือ ${avail} ${p.unit || ''}, ต้องการ ${need})` });
          }
        }
      }

      const moveDate = (b.date && /^\d{4}-\d{2}-\d{2}$/.test(b.date)) ? b.date : new Date().toISOString().slice(0, 10);
      const moveId = uid();
      const moveNo = nextMoveNo(type, moveDate);
      const nowIso = new Date().toISOString();
      const move = {
        id: moveId,
        moveNo,
        type,
        date: moveDate,
        fromBranch: type === 'receive' ? '' : fromB,
        toBranch: type === 'issue' ? '' : toB,
        requester,
        supplier: type === 'receive' ? String(b.supplier || '').trim() : '',
        billNo: String(b.billNo || '').trim(),
        jobId: job ? job.id : '',
        jobNo: job ? (job.no || '') : '',
        plate: job ? (job.plate || '') : '',
        note: String(b.note || '').trim(),
        status: type === 'transfer' ? 'in_transit' : 'completed',
        by: u.name,
        items: normItems,
        createdAt: nowIso
      };

      const changedParts = new Set();
      for (const it of normItems) {
        const p = DB.parts[it.partId];
        p.stock = { banpong: Number((p.stock && p.stock.banpong) || 0), chiangmai: Number((p.stock && p.stock.chiangmai) || 0) };
        if (type === 'receive') {
          p.stock[toB] = +(p.stock[toB] + it.qty).toFixed(4);
          if (it.unitCost > 0) p.cost = it.unitCost;
        } else {
          p.stock[fromB] = +(p.stock[fromB] - it.qty).toFixed(4);
        }
        p.updatedAt = nowIso;
        changedParts.add(p.id);
      }

      if (type === 'issue' && job) {
        job.exp = Array.isArray(job.exp) ? job.exp : [];
        for (const it of normItems) {
          const amt = +(it.qty * it.unitCost).toFixed(2);
          job.exp.push({
            id: uid(),
            moveId,
            d: moveDate,
            k: 'อะไหล่',
            s: `สต๊อก${BRANCHES[fromB]} (ผู้เบิก: ${requester})`,
            b: moveNo,
            t: `${it.name} x ${it.qty} ${it.unit}`,
            q: it.qty,
            a: amt
          });
        }
        DB.jobs[job.id] = job;
        persist('jobs', job.id, job);
      }

      DB.stockMoves[moveId] = move;
      for (const pid of changedParts) persist('parts', pid, DB.parts[pid]);
      persist('stockMoves', moveId, move);
      return json(res, 200, { ok: true, move });
    }

    if (act === 'confirm') {
      const move = DB.stockMoves[String(b.moveId || '')];
      if (!move) return json(res, 404, { error: 'ไม่พบใบโอนย้ายนี้' });
      if (move.type !== 'transfer') return json(res, 400, { error: 'รายการนี้ไม่ใช่ใบโอนย้ายระหว่างสาขา' });
      if (move.status !== 'in_transit') return json(res, 400, { error: 'ใบโอนย้ายนี้ถูกดำเนินการไปแล้ว' });
      const nowIso = new Date().toISOString();
      const changedParts = new Set();
      for (const it of (move.items || [])) {
        const p = DB.parts[it.partId];
        if (!p) continue;
        p.stock = { banpong: Number((p.stock && p.stock.banpong) || 0), chiangmai: Number((p.stock && p.stock.chiangmai) || 0) };
        p.stock[move.toBranch] = +(p.stock[move.toBranch] + Number(it.qty || 0)).toFixed(4);
        p.updatedAt = nowIso;
        changedParts.add(p.id);
      }
      move.status = 'completed';
      move.confirmedBy = String(b.receiver || u.name).trim() || u.name;
      move.confirmedAt = nowIso;
      for (const pid of changedParts) persist('parts', pid, DB.parts[pid]);
      persist('stockMoves', move.id, move);
      return json(res, 200, { ok: true, move });
    }

    if (act === 'cancel') {
      const move = DB.stockMoves[String(b.moveId || '')];
      if (!move) return json(res, 404, { error: 'ไม่พบรายการสต๊อกนี้' });
      if (move.status === 'cancelled') return json(res, 400, { error: 'รายการนี้ถูกยกเลิกไปแล้ว' });
      if (!(move.type === 'transfer' && move.status === 'in_transit') && !isAdmin(u)) {
        return json(res, 403, { error: 'เฉพาะแอดมินที่สามารถยกเลิกรายการที่เสร็จสิ้นแล้ว' });
      }
      const needRestoreToBranch = move.type === 'receive' || (move.type === 'transfer' && move.status === 'completed');
      if (needRestoreToBranch) {
        const agg = {};
        for (const it of (move.items || [])) agg[it.partId] = (agg[it.partId] || 0) + Number(it.qty || 0);
        for (const [pid, qty] of Object.entries(agg)) {
          const p = DB.parts[pid];
          const avail = Number((p && p.stock && p.stock[move.toBranch]) || 0);
          if (avail < qty) return json(res, 400, { error: `ไม่สามารถยกเลิกได้ เนื่องจากสต๊อกสาขา${BRANCHES[move.toBranch]} คงเหลือไม่พอ (${p ? p.name : pid})` });
        }
      }
      const nowIso = new Date().toISOString();
      const changedParts = new Set();
      for (const it of (move.items || [])) {
        const p = DB.parts[it.partId];
        if (!p) continue;
        p.stock = { banpong: Number((p.stock && p.stock.banpong) || 0), chiangmai: Number((p.stock && p.stock.chiangmai) || 0) };
        const qn = Number(it.qty || 0);
        if (move.type === 'receive') {
          p.stock[move.toBranch] = +(p.stock[move.toBranch] - qn).toFixed(4);
        } else if (move.type === 'issue') {
          p.stock[move.fromBranch] = +(p.stock[move.fromBranch] + qn).toFixed(4);
        } else if (move.type === 'transfer') {
          if (move.status === 'completed') p.stock[move.toBranch] = +(p.stock[move.toBranch] - qn).toFixed(4);
          p.stock[move.fromBranch] = +(p.stock[move.fromBranch] + qn).toFixed(4);
        }
        p.updatedAt = nowIso;
        changedParts.add(p.id);
      }
      if (move.type === 'issue' && move.jobId && DB.jobs[move.jobId]) {
        const job = DB.jobs[move.jobId];
        job.exp = (job.exp || []).filter(e => e.moveId !== move.id);
        persist('jobs', job.id, job);
      }
      move.status = 'cancelled';
      move.cancelledBy = u.name;
      move.cancelledAt = nowIso;
      move.cancelReason = String(b.reason || '').trim();
      for (const pid of changedParts) persist('parts', pid, DB.parts[pid]);
      persist('stockMoves', move.id, move);
      return json(res, 200, { ok: true, move });
    }
    return json(res, 404, { error: 'unknown stock action' });
  }

  if (COL[r] && id) {
    const c = DB[COL[r]];
    if (m === 'PUT') {
      const b = await body(req);
      if (r === 'docs' && b.srcId && Object.values(c).some(x => x.id !== id && x.srcId === b.srcId && x.type === b.type))
        return json(res, 409, { error: 'ออกเอกสารจากใบต้นทางนี้ไปแล้ว ออกซ้ำไม่ได้' });
      b.id = id;
      if (r === 'docs' && !b.createdAt) {
        b.createdAt = (c[id] && c[id].createdAt) || new Date().toISOString();
      }
      c[id] = b;
      persist(COL[r], id, b);
      return json(res, 200, { ok: true });
    }
    if (m === 'DELETE') {
      if (!isAdmin(u)) return json(res, 403, { error: 'เฉพาะแอดมิน' });
      delete c[id];
      persist(COL[r], id, null, true);
      return json(res, 200, { ok: true });
    }
  }

  if (r === 'company' && m === 'PUT') {
    if (!isAdmin(u)) return json(res, 403, { error: 'เฉพาะแอดมิน' });
    DB.company = await body(req);
    persist('company', 'profile', DB.company);
    return json(res, 200, { ok: true });
  }

  if (r === 'users' && id) {
    if (!isAdmin(u)) return json(res, 403, { error: 'เฉพาะแอดมิน' });
    if (m === 'PUT') {
      const b = await body(req);
      const old = DB.users[id];
      const username = String(b.username || '').trim().toLowerCase();
      const role = b.role === 'admin' ? 'admin' : 'user';
      if (!b.name || !username) return json(res, 400, { error: 'กรอกชื่อและชื่อผู้ใช้' });
      if (!old && String(b.password || '').length < 6) return json(res, 400, { error: 'รหัสผ่านต้องมีอย่างน้อย 6 ตัวอักษร' });
      if (b.password && String(b.password).length < 6) return json(res, 400, { error: 'รหัสผ่านต้องมีอย่างน้อย 6 ตัวอักษร' });
      if (Object.values(DB.users).some(x => x.username === username && x.id !== id)) return json(res, 400, { error: 'ชื่อผู้ใช้นี้ถูกใช้แล้ว' });
      if (role !== 'admin' && !admins().some(x => x.id !== id)) return json(res, 400, { error: 'ต้องมีแอดมินอย่างน้อย 1 คน' });
      const nu = { ...(old || {}), id, name: String(b.name).trim(), username, role };
      if (b.password) { nu.salt = uid(); nu.hash = hashPw(String(b.password), nu.salt); }
      DB.users[id] = nu;
      if (b.password) {
        for (const k of Object.keys(DB.sessions)) {
          if (DB.sessions[k].uid === id && id !== u.id) {
            delete DB.sessions[k];
            persist('sessions', k, null, true);
          }
        }
      }
      persist('users', id, nu);
      return json(res, 200, { ok: true });
    }
    if (m === 'DELETE') {
      if (id === u.id) return json(res, 400, { error: 'ลบตัวเองไม่ได้' });
      delete DB.users[id];
      persist('users', id, null, true);
      for (const k of Object.keys(DB.sessions)) {
        if (DB.sessions[k].uid === id) {
          delete DB.sessions[k];
          persist('sessions', k, null, true);
        }
      }
      return json(res, 200, { ok: true });
    }
  }
  return json(res, 404, { error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  try {
    await initDB();
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    if (url.pathname === '/login-bg.mp4') {
      const vf = path.join(__dirname, 'public', 'login-bg.mp4');
      let st;
      try { st = fs.statSync(vf); } catch (e) { res.writeHead(404); return res.end('Not Found'); }
      const total = st.size;
      const range = req.headers.range;
      if (range) {
        const mRange = /bytes=(\d+)-(\d*)/.exec(range);
        if (mRange) {
          const start = parseInt(mRange[1], 10);
          const end = mRange[2] ? Math.min(parseInt(mRange[2], 10), total - 1) : total - 1;
          if (start >= total || start > end) {
            res.writeHead(416, { 'Content-Range': `bytes */${total}` });
            return res.end();
          }
          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${total}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': (end - start) + 1,
            'Content-Type': 'video/mp4',
            'Cache-Control': 'public, max-age=86400',
            'X-Content-Type-Options': 'nosniff'
          });
          if (req.method === 'HEAD') return res.end();
          return fs.createReadStream(vf, { start, end }).pipe(res);
        }
      }
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': total,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff'
      });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(vf).pipe(res);
    }
    const f = path.join(__dirname, 'public', 'index.html');
    const hStat = fs.statSync(f);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': hStat.size, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN' });
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(f);
    stream.on('error', () => { res.writeHead(404); res.end('Not Found'); });
    stream.pipe(res);
  } catch (e) {
    json(res, 400, { error: 'bad request' });
  }
});

module.exports = server;

if (require.main === module || (!process.env.VERCEL && !process.env.AWS_LAMBDA_FUNCTION_NAME)) {
  initDB().catch(err => console.error('[InitDB]', err));
  const onListen = () => {
    console.log(`DR Bus Body พร้อมใช้งานที่ http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
    console.log(`โหมดการจัดเก็บข้อมูล: ${USE_SUPABASE ? 'Supabase Cloud Database' : 'Local File (data/data.json)'}`);
  };
  if (typeof PORT === 'string' && isNaN(Number(PORT))) {
    server.listen(PORT, onListen);
  } else {
    server.listen(PORT, HOST, onListen);
  }
}
