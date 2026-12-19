const http = require('http');
const fs = require('fs');
const path = require('path');
if (!globalThis.crypto) globalThis.crypto = require('crypto').webcrypto;

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const SESSIONS_DIR = path.join(DATA_DIR, 'wa-sessions');
const ADMIN_SECRET = process.env.ADMIN_SECRET || '';

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(SESSIONS_DIR, { recursive: true });

let state = { leads: [], claims: {}, users: {}, conversations: {} };
try {
  const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  if (parsed && Array.isArray(parsed.leads)) state = parsed;
} catch {}
state.conversations = state.conversations || {};

let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const tmp = STATE_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(state));
      fs.renameSync(tmp, STATE_FILE);
    } catch (e) { console.error('save failed', e); }
  }, 200);
}

function sendJSON(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 8 * 1024 * 1024) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}
function validDeviceId(id) { return typeof id === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(id); }
function leadDigits(l) {
  if (l.wa) { const m = String(l.wa).match(/wa\.me\/(\d+)/); if (m) return m[1]; }
  if (l.phone) return String(l.phone).replace(/\D/g, '');
  return null;
}
function userStatus(u) {
  if (!u) return { registered: false };
  return {
    registered: !!u.username, username: u.username || null,
    waLinked: !!u.waLinked, waNumber: u.waNumber || null,
    exempt: !!u.exempt, tradebullAccess: !!u.tradebullAccess,
    claims: (u.claimedIds || []).length,
  };
}

// ---------- WhatsApp linking (Baileys) ----------
const waSessions = new Map(); // deviceId -> { sock, connecting, pairingCode, pairingError }
let baileys = null;
async function loadBaileys() {
  if (baileys) return baileys;
  baileys = await import('@whiskeysockets/baileys');
  return baileys;
}
const silentLogger = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return silentLogger; } };

function recordMessage(deviceId, leadId, fromMe, text, ts) {
  if (!text) return;
  const byUser = state.conversations[deviceId] || (state.conversations[deviceId] = {});
  const thread = byUser[leadId] || (byUser[leadId] = []);
  thread.push({ fromMe: !!fromMe, text: String(text).slice(0, 4000), ts: ts || new Date().toISOString() });
  if (thread.length > 500) thread.splice(0, thread.length - 500);
  save();
}

async function startWaSession(deviceId, phoneDigits) {
  const existing = waSessions.get(deviceId);
  if (existing && existing.sock) return existing;
  const B = await loadBaileys();
  const makeWASocket = typeof B.default === 'function' ? B.default
    : (B.makeWASocket || (B.default && B.default.default));
  const useMultiFileAuthState = B.useMultiFileAuthState
    || (B.default && B.default.useMultiFileAuthState);
  if (typeof makeWASocket !== 'function' || typeof useMultiFileAuthState !== 'function') {
    throw new Error('baileys import shape: ' + Object.keys(B).join(','));
  }
  const dir = path.join(SESSIONS_DIR, deviceId);
  fs.mkdirSync(dir, { recursive: true });
  const { state: authState, saveCreds } = await useMultiFileAuthState(dir);
  const entry = { sock: null, connecting: true, pairingCode: null, pairingError: null };
  waSessions.set(deviceId, entry);
  let waVersion;
  try {
    const v = await B.fetchLatestBaileysVersion();
    waVersion = v.version;
  } catch {}
  let sock;
  try {
    sock = makeWASocket({
      version: waVersion,
      auth: authState,
      logger: silentLogger,
      printQRInTerminal: false,
      browser: ['Musa Leads', 'Chrome', '1.0'],
      syncFullHistory: false,
      markOnlineOnConnect: false,
    });
  } catch (e) {
    waSessions.delete(deviceId);
    throw e;
  }
  entry.sock = sock;
  sock.ev.on('creds.update', saveCreds);

  if (phoneDigits && !authState.creds.registered) {
    (async () => {
      for (let attempt = 0; attempt < 4 && !entry.pairingCode; attempt++) {
        await new Promise((r) => setTimeout(r, attempt === 0 ? 3000 : 4000));
        try {
          entry.pairingCode = await sock.requestPairingCode(phoneDigits);
          entry.pairingError = null;
        } catch (e) {
          entry.pairingError = String((e && e.message) || e);
        }
      }
    })();
  }

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === 'open') {
      entry.connecting = false;
      const me = (sock.user && sock.user.id) || '';
      const number = me.split(':')[0].split('@')[0];
      const user = state.users[deviceId] || (state.users[deviceId] = { deviceId, claimedIds: [] });
      user.waLinked = true;
      user.waNumber = number || user.waNumber || phoneDigits || null;
      user.lastSeen = new Date().toISOString();
      save();
      console.log('WA linked', deviceId, user.waNumber);
    }
    if (connection === 'close') {
      entry.connecting = false;
      const code = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
        ? lastDisconnect.error.output.statusCode : null;
      const loggedOut = code === 401;
      waSessions.delete(deviceId);
      if (loggedOut) {
        const user = state.users[deviceId];
        if (user) { user.waLinked = false; save(); }
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
        console.log('WA logged out', deviceId);
      } else if (authState.creds.registered) {
        // reconnect quietly (only for already-linked numbers)
        setTimeout(() => { startWaSession(deviceId, null).catch(() => {}); }, 5000);
      }
    }
  });

  sock.ev.on('messages.upsert', ({ messages }) => {
    try {
      const user = state.users[deviceId];
      if (!user || !user.claimedIds || !user.claimedIds.length) return;
      const byDigits = new Map();
      for (const id of user.claimedIds) {
        const lead = state.leads.find((l) => l.id === id);
        const d = lead && leadDigits(lead);
        if (d) byDigits.set(d, id);
      }
      for (const msg of messages || []) {
        if (!msg.message || !msg.key) continue;
        const jid = msg.key.remoteJid || '';
        if (!jid.endsWith('@s.whatsapp.net')) continue;
        const digits = jid.split('@')[0];
        const leadId = byDigits.get(digits);
        if (!leadId) continue; // only claimed-lead chats are saved
        const m = msg.message;
        const text = m.conversation || (m.extendedTextMessage && m.extendedTextMessage.text)
          || (m.imageMessage && m.imageMessage.caption) || (m.videoMessage && m.videoMessage.caption) || '';
        const ts = msg.messageTimestamp
          ? new Date(Number(msg.messageTimestamp) * 1000).toISOString() : new Date().toISOString();
        recordMessage(deviceId, leadId, msg.key.fromMe, text, ts);
      }
    } catch (e) { console.error('msg capture failed', e); }
  });

  return entry;
}

// reconnect previously linked sessions on boot
(async () => {
  try {
    for (const deviceId of fs.readdirSync(SESSIONS_DIR)) {
      const credsFile = path.join(SESSIONS_DIR, deviceId, 'creds.json');
      if (!fs.existsSync(credsFile)) continue;
      let registered = false;
      try { registered = !!JSON.parse(fs.readFileSync(credsFile, 'utf8')).registered; } catch {}
      if (registered) {
        startWaSession(deviceId, null).catch((e) => console.error('WA reconnect failed', deviceId, e.message));
      }
    }
  } catch {}
})();

// ---------- HTTP API ----------
const MIME = { '.html': 'text/html; charset=utf-8' };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    if (p === '/api/leads' && req.method === 'GET') {
      const section = url.searchParams.get('section') === 'tradebull' ? 'tradebull' : 'website';
      const deviceId = url.searchParams.get('deviceId');
      if (section === 'tradebull') {
        const user = validDeviceId(deviceId) ? state.users[deviceId] : null;
        if (!user || !user.tradebullAccess) {
          return sendJSON(res, 403, { error: 'tradebull-access-required' });
        }
      }
      const inSection = state.leads.filter((l) => (l.section || 'website') === section);
      const available = inSection
        .filter((l) => !state.claims[l.id])
        .map((l) => ({
          id: l.id, name: l.name, place: l.place, country: l.country,
          channel: l.channel, status: l.status, type: l.type,
          budget: l.budget, post_date: l.post_date, section,
        }))
        .sort((a, b) => b.id - a.id);
      const counts = {};
      for (const sec of ['website', 'tradebull']) {
        const all = state.leads.filter((l) => (l.section || 'website') === sec);
        counts[sec] = {
          total: all.length,
          available: all.filter((l) => !state.claims[l.id]).length,
        };
      }
      return sendJSON(res, 200, {
        section, total: inSection.length,
        claimed: inSection.filter((l) => state.claims[l.id]).length,
        available: available.length, leads: available, counts,
      });
    }

    if (p === '/api/register' && req.method === 'POST') {
      const body = await readBody(req);
      const deviceId = body.deviceId;
      const username = String(body.username || '').trim();
      if (!validDeviceId(deviceId)) return sendJSON(res, 400, { error: 'bad device' });
      if (!/^[A-Za-z0-9_.-]{3,30}$/.test(username)) {
        return sendJSON(res, 400, { error: 'bad username' });
      }
      const taken = Object.values(state.users).some(
        (u) => u.username && u.username.toLowerCase() === username.toLowerCase() && u.deviceId !== deviceId);
      if (taken) return sendJSON(res, 409, { error: 'username-taken' });
      const now = new Date().toISOString();
      const user = state.users[deviceId] || { deviceId, firstSeen: now, claimedIds: [] };
      user.username = username;
      user.lastSeen = now;
      user.ua = String(req.headers['user-agent'] || '').slice(0, 200);
      state.users[deviceId] = user;
      save();
      return sendJSON(res, 200, { ok: true, ...userStatus(user) });
    }

    if (p === '/api/me' && req.method === 'GET') {
      const deviceId = url.searchParams.get('deviceId');
      if (!validDeviceId(deviceId)) return sendJSON(res, 400, { error: 'bad device' });
      return sendJSON(res, 200, userStatus(state.users[deviceId]));
    }

    if (p === '/api/wa/connect' && req.method === 'POST') {
      const body = await readBody(req);
      const deviceId = body.deviceId;
      const digits = String(body.number || '').replace(/\D/g, '');
      if (!validDeviceId(deviceId)) return sendJSON(res, 400, { error: 'bad device' });
      const user = state.users[deviceId];
      if (!user || !user.username) return sendJSON(res, 403, { error: 'username-required' });
      if (user.waLinked) return sendJSON(res, 200, { ok: true, linked: true, number: user.waNumber });
      if (digits.length < 10 || digits.length > 15) return sendJSON(res, 400, { error: 'bad number' });
      let entry;
      try {
        entry = await startWaSession(deviceId, digits);
      } catch (e) {
        waSessions.delete(deviceId);
        return sendJSON(res, 503, { error: 'wa-unavailable', detail: String((e && e.message) || e) });
      }
      // wait for pairing code (retries happen server-side)
      for (let i = 0; i < 70 && !entry.pairingCode; i++) {
        await new Promise((r) => setTimeout(r, 500));
      }
      if (entry.pairingCode) return sendJSON(res, 200, { ok: true, pairingCode: entry.pairingCode });
      return sendJSON(res, 502, { error: 'pairing-failed', detail: entry.pairingError || 'timeout' });
    }

    if (p === '/api/wa/status' && req.method === 'GET') {
      const deviceId = url.searchParams.get('deviceId');
      if (!validDeviceId(deviceId)) return sendJSON(res, 400, { error: 'bad device' });
      const user = state.users[deviceId];
      const entry = waSessions.get(deviceId);
      return sendJSON(res, 200, {
        linked: !!(user && user.waLinked), number: (user && user.waNumber) || null,
        connecting: !!(entry && entry.connecting), exempt: !!(user && user.exempt),
      });
    }

    if (p === '/api/claim' && req.method === 'POST') {
      const body = await readBody(req);
      const id = Number(body.leadId);
      const deviceId = body.deviceId;
      if (!Number.isInteger(id) || id <= 0) return sendJSON(res, 400, { error: 'bad lead' });
      if (!validDeviceId(deviceId)) return sendJSON(res, 400, { error: 'bad device' });
      const user = state.users[deviceId];
      if (!user || !user.username) return sendJSON(res, 403, { error: 'username-required' });
      if (!user.waLinked && !user.exempt) return sendJSON(res, 403, { error: 'wa-link-required' });
      const lead = state.leads.find((l) => l.id === id);
      if (!lead) return sendJSON(res, 404, { error: 'lead not found' });
      if ((lead.section || 'website') === 'tradebull' && !user.tradebullAccess) {
        return sendJSON(res, 403, { error: 'tradebull-access-required' });
      }
      if (state.claims[id]) return sendJSON(res, 409, { error: 'taken' });
      const now = new Date().toISOString();
      state.claims[id] = { leadId: id, deviceId, username: user.username, ts: now };
      if (!user.claimedIds.includes(id)) user.claimedIds.push(id);
      user.lastSeen = now;
      save();
      return sendJSON(res, 200, { ok: true, lead });
    }

    if (p === '/api/send' && req.method === 'POST') {
      const body = await readBody(req);
      const id = Number(body.leadId);
      const deviceId = body.deviceId;
      if (!validDeviceId(deviceId)) return sendJSON(res, 400, { error: 'bad device' });
      const user = state.users[deviceId];
      if (!user || !user.claimedIds || !user.claimedIds.includes(id)) {
        return sendJSON(res, 403, { error: 'not-your-lead' });
      }
      const lead = state.leads.find((l) => l.id === id);
      const digits = lead && leadDigits(lead);
      if (!lead || !digits) return sendJSON(res, 400, { error: 'no whatsapp number' });
      const entry = waSessions.get(deviceId);
      if (!user.waLinked || !entry || !entry.sock) return sendJSON(res, 403, { error: 'wa-not-linked' });
      const text = lead.pitch || '';
      try {
        await entry.sock.sendMessage(digits + '@s.whatsapp.net', { text });
      } catch (e) {
        return sendJSON(res, 502, { error: 'send-failed', detail: String((e && e.message) || e) });
      }
      recordMessage(deviceId, id, true, text, new Date().toISOString());
      return sendJSON(res, 200, { ok: true });
    }

    if (p === '/api/my' && req.method === 'GET') {
      const deviceId = url.searchParams.get('deviceId');
      if (!validDeviceId(deviceId)) return sendJSON(res, 400, { error: 'bad device' });
      const user = state.users[deviceId];
      const ids = user ? user.claimedIds : [];
      const byId = new Map(state.leads.map((l) => [l.id, l]));
      const mine = ids.map((id) => byId.get(id)).filter(Boolean).sort((a, b) => b.id - a.id);
      return sendJSON(res, 200, { count: mine.length, leads: mine, ...userStatus(user) });
    }

    if (p === '/api/admin' && req.method === 'POST') {
      const body = await readBody(req);
      if (!ADMIN_SECRET || body.key !== ADMIN_SECRET) return sendJSON(res, 401, { error: 'bad key' });
      if (body.action === 'add-leads') {
        const incoming = Array.isArray(body.leads) ? body.leads : [];
        const byId = new Map(state.leads.map((l) => [l.id, l]));
        let added = 0;
        for (const l of incoming) {
          if (l && Number.isInteger(l.id)) { if (!byId.has(l.id)) added++; byId.set(l.id, l); }
        }
        state.leads = [...byId.values()].sort((a, b) => a.id - b.id);
        save();
        return sendJSON(res, 200, { ok: true, added, total: state.leads.length });
      }
      if (body.action === 'stats') {
        const users = Object.values(state.users)
          .map((u) => ({
            deviceId: u.deviceId, username: u.username || '(no username)',
            claims: (u.claimedIds || []).length, waLinked: !!u.waLinked,
            waNumber: u.waNumber || null, exempt: !!u.exempt,
            tradebullAccess: !!u.tradebullAccess,
            firstSeen: u.firstSeen, lastSeen: u.lastSeen,
            chats: Object.keys(state.conversations[u.deviceId] || {}).length,
          }))
          .sort((a, b) => b.claims - a.claims);
        const byId = new Map(state.leads.map((l) => [l.id, l]));
        const recent = Object.values(state.claims)
          .sort((a, b) => new Date(b.ts) - new Date(a.ts)).slice(0, 50)
          .map((c) => {
            const lead = byId.get(c.leadId);
            return {
              leadId: c.leadId, leadName: lead ? lead.name : '?',
              channel: lead ? lead.channel : '?', deviceId: c.deviceId,
              username: c.username || (state.users[c.deviceId] || {}).username || '?', ts: c.ts,
            };
          });
        const sections = {};
        for (const sec of ['website', 'tradebull']) {
          const all = state.leads.filter((l) => (l.section || 'website') === sec);
          sections[sec] = {
            total: all.length,
            available: all.filter((l) => !state.claims[l.id]).length,
            claimed: all.filter((l) => state.claims[l.id]).length,
          };
        }
        return sendJSON(res, 200, {
          total: state.leads.length, claimed: Object.keys(state.claims).length,
          available: state.leads.length - Object.keys(state.claims).length,
          sections, usersCount: users.length, users, recent,
        });
      }
      if (body.action === 'set-exempt') {
        const user = state.users[body.deviceId];
        if (!user) return sendJSON(res, 404, { error: 'user not found' });
        user.exempt = !!body.exempt;
        save();
        return sendJSON(res, 200, { ok: true, username: user.username, exempt: user.exempt });
      }
      if (body.action === 'set-tradebull-access') {
        const user = state.users[body.deviceId];
        if (!user) return sendJSON(res, 404, { error: 'user not found' });
        user.tradebullAccess = !!body.access;
        save();
        return sendJSON(res, 200, { ok: true, username: user.username, tradebullAccess: user.tradebullAccess });
      }
      if (body.action === 'conversations') {
        const byUser = state.conversations[body.deviceId] || {};
        const byId = new Map(state.leads.map((l) => [l.id, l]));
        const threads = Object.entries(byUser).map(([leadId, msgs]) => {
          const lead = byId.get(Number(leadId));
          return {
            leadId: Number(leadId), leadName: lead ? lead.name : '?',
            channel: lead ? lead.channel : '?', phone: lead ? lead.phone : null,
            messages: msgs,
          };
        }).sort((a, b) => {
          const la = a.messages[a.messages.length - 1], lb = b.messages[b.messages.length - 1];
          return new Date(lb ? lb.ts : 0) - new Date(la ? la.ts : 0);
        });
        const user = state.users[body.deviceId];
        return sendJSON(res, 200, { username: user ? user.username : null, threads });
      }
      if (body.action === 'delete-user') {
        const u = state.users[body.deviceId];
        if (u) {
          for (const id of u.claimedIds || []) delete state.claims[id];
          delete state.users[body.deviceId];
          delete state.conversations[body.deviceId];
          const entry = waSessions.get(body.deviceId);
          if (entry && entry.sock) { try { entry.sock.end(); } catch {} waSessions.delete(body.deviceId); }
          try { fs.rmSync(path.join(SESSIONS_DIR, body.deviceId), { recursive: true, force: true }); } catch {}
          save();
        }
        return sendJSON(res, 200, { ok: true, removed: u ? 1 : 0 });
      }
      if (body.action === 'unclaim') {
        const id = Number(body.leadId);
        const had = !!state.claims[id];
        if (had) {
          const owner = state.claims[id].deviceId;
          delete state.claims[id];
          const user = state.users[owner];
          if (user) user.claimedIds = user.claimedIds.filter((x) => x !== id);
          save();
        }
        return sendJSON(res, 200, { ok: true, removed: had ? 1 : 0 });
      }
      if (body.action === 'delete-lead') {
        const id = Number(body.leadId);
        state.leads = state.leads.filter((l) => l.id !== id);
        delete state.claims[id];
        save();
        return sendJSON(res, 200, { ok: true, total: state.leads.length });
      }
      return sendJSON(res, 400, { error: 'bad action' });
    }

    const file = p === '/' ? 'index.html' : p.slice(1);
    if (file !== 'index.html' && file !== 'admin.html') return sendJSON(res, 404, { error: 'not found' });
    fs.readFile(path.join(__dirname, file), (err, content) => {
      if (err) return sendJSON(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'text/plain' });
      res.end(content);
    });
  } catch (e) {
    return sendJSON(res, 500, { error: String((e && e.message) || e) });
  }
});

server.listen(PORT, () => console.log('musa-leads-users listening on', PORT));
