const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const ADMIN_SECRET = process.env.ADMIN_SECRET || '';

fs.mkdirSync(DATA_DIR, { recursive: true });

let state = { leads: [], claims: {}, users: {} };
try {
  const raw = fs.readFileSync(STATE_FILE, 'utf8');
  const parsed = JSON.parse(raw);
  if (parsed && Array.isArray(parsed.leads)) state = parsed;
} catch {}

let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const tmp = STATE_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(state));
      fs.renameSync(tmp, STATE_FILE);
    } catch (e) {
      console.error('save failed', e);
    }
  }, 200);
}

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 8 * 1024 * 1024) req.destroy();
    });
    req.on('end', () => {
      try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function validDeviceId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(id);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  try {
    if (p === '/api/leads' && req.method === 'GET') {
      const available = state.leads
        .filter((l) => !state.claims[l.id])
        .map((l) => ({
          id: l.id, name: l.name, place: l.place, country: l.country,
          channel: l.channel, status: l.status, type: l.type,
          budget: l.budget, post_date: l.post_date,
        }))
        .sort((a, b) => b.id - a.id);
      return sendJSON(res, 200, {
        total: state.leads.length,
        claimed: Object.keys(state.claims).length,
        available: available.length,
        leads: available,
      });
    }

    if (p === '/api/claim' && req.method === 'POST') {
      const body = await readBody(req);
      const id = Number(body.leadId);
      const deviceId = body.deviceId;
      if (!Number.isInteger(id) || id <= 0) return sendJSON(res, 400, { error: 'bad lead' });
      if (!validDeviceId(deviceId)) return sendJSON(res, 400, { error: 'bad device' });
      const lead = state.leads.find((l) => l.id === id);
      if (!lead) return sendJSON(res, 404, { error: 'lead not found' });
      if (state.claims[id]) return sendJSON(res, 409, { error: 'taken' });

      const now = new Date().toISOString();
      const ua = String(req.headers['user-agent'] || '').slice(0, 200);
      state.claims[id] = { leadId: id, deviceId, ts: now, ua };
      const user = state.users[deviceId] || { deviceId, firstSeen: now, claimedIds: [] };
      if (!user.claimedIds.includes(id)) user.claimedIds.push(id);
      user.lastSeen = now;
      user.ua = ua;
      state.users[deviceId] = user;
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
      return sendJSON(res, 200, { count: mine.length, leads: mine });
    }

    if (p === '/api/admin' && req.method === 'POST') {
      const body = await readBody(req);
      if (!ADMIN_SECRET || body.key !== ADMIN_SECRET) {
        return sendJSON(res, 401, { error: 'bad key' });
      }
      if (body.action === 'add-leads') {
        const incoming = Array.isArray(body.leads) ? body.leads : [];
        const byId = new Map(state.leads.map((l) => [l.id, l]));
        let added = 0;
        for (const l of incoming) {
          if (l && Number.isInteger(l.id)) {
            if (!byId.has(l.id)) added++;
            byId.set(l.id, l);
          }
        }
        state.leads = [...byId.values()].sort((a, b) => a.id - b.id);
        save();
        return sendJSON(res, 200, { ok: true, added, total: state.leads.length });
      }
      if (body.action === 'stats') {
        const users = Object.values(state.users)
          .map((u) => ({
            deviceId: u.deviceId, claims: u.claimedIds.length,
            firstSeen: u.firstSeen, lastSeen: u.lastSeen, ua: u.ua || '',
          }))
          .sort((a, b) => b.claims - a.claims);
        const byId = new Map(state.leads.map((l) => [l.id, l]));
        const recent = Object.values(state.claims)
          .sort((a, b) => new Date(b.ts) - new Date(a.ts))
          .slice(0, 50)
          .map((c) => {
            const lead = byId.get(c.leadId);
            return {
              leadId: c.leadId, leadName: lead ? lead.name : '?',
              channel: lead ? lead.channel : '?', deviceId: c.deviceId, ts: c.ts,
            };
          });
        return sendJSON(res, 200, {
          total: state.leads.length,
          claimed: Object.keys(state.claims).length,
          available: state.leads.length - Object.keys(state.claims).length,
          usersCount: users.length, users, recent,
        });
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

    // static files (whitelist only)
    const file = p === '/' ? 'index.html' : p.slice(1);
    if (file !== 'index.html' && file !== 'admin.html') {
      return sendJSON(res, 404, { error: 'not found' });
    }
    const full = path.join(__dirname, file);
    fs.readFile(full, (err, content) => {
      if (err) return sendJSON(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'text/plain' });
      res.end(content);
    });
  } catch (e) {
    return sendJSON(res, 500, { error: String((e && e.message) || e) });
  }
});

server.listen(PORT, () => console.log('musa-leads-users listening on', PORT));
