const http = require('http');
const fs = require('fs');
const path = require('path');
if (!globalThis.crypto) globalThis.crypto = require('crypto').webcrypto;

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const ADMIN_SECRET = process.env.ADMIN_SECRET || '';
const ADMIN_SECRET_HASH = process.env.ADMIN_SECRET_HASH || '';
const crypto = require('crypto');
function adminKeyOk(key) {
  if (!key) return false;
  if (ADMIN_SECRET_HASH) {
    return crypto.createHash('sha256').update(String(key)).digest('hex') === ADMIN_SECRET_HASH;
  }
  return !!ADMIN_SECRET && key === ADMIN_SECRET;
}

fs.mkdirSync(DATA_DIR, { recursive: true });

let state = { leads: [], claims: {}, users: {}, conversations: {} };
let mongoCol = null;
async function initState() {
  if (process.env.MONGODB_URI) {
    const { MongoClient } = require('mongodb');
    const client = new MongoClient(process.env.MONGODB_URI);
    await client.connect();
    mongoCol = client.db('musa-leads').collection('state');
    const doc = await mongoCol.findOne({ _id: 'state' });
    if (doc && Array.isArray(doc.leads)) {
      state = { leads: doc.leads, claims: doc.claims || {}, users: doc.users || {}, conversations: {} };
    }
    console.log('state loaded from MongoDB, leads:', state.leads.length);
    return;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (parsed && Array.isArray(parsed.leads)) state = parsed;
  } catch {}
  state.conversations = state.conversations || {};
}

let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    try {
      if (mongoCol) {
        await mongoCol.replaceOne(
          { _id: 'state' },
          { _id: 'state', leads: state.leads, claims: state.claims, users: state.users },
          { upsert: true });
      } else {
        const tmp = STATE_FILE + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(state));
        fs.renameSync(tmp, STATE_FILE);
      }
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
    tradebullAccess: !!u.tradebullAccess,
    claims: (u.claimedIds || []).length,
  };
}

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

    if (p === '/api/claim' && req.method === 'POST') {
      const body = await readBody(req);
      const id = Number(body.leadId);
      const deviceId = body.deviceId;
      if (!Number.isInteger(id) || id <= 0) return sendJSON(res, 400, { error: 'bad lead' });
      if (!validDeviceId(deviceId)) return sendJSON(res, 400, { error: 'bad device' });
      const user = state.users[deviceId];
      if (!user || !user.username) return sendJSON(res, 403, { error: 'username-required' });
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
      if (!adminKeyOk(body.key)) return sendJSON(res, 401, { error: 'bad key' });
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
            claims: (u.claimedIds || []).length,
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

initState()
  .then(() => server.listen(PORT, () => console.log('musa-leads-users listening on', PORT)))
  .catch((e) => { console.error('init failed', e); process.exit(1); });
