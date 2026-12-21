// Musa Leads supplier board — Deno Deploy + Deno KV edition.
// Same API as the old Railway/Node version. No WhatsApp Connect system:
// username -> claim lead -> direct wa.me message button.
import { ADMIN_HTML, INDEX_HTML } from "./pages.ts";

const kv = await Deno.openKv();
// SHA-256 of the admin secret (secret itself lives only in Zaib's records).
const ADMIN_SECRET_HASH =
  "2e588c8b898745a3e09f6f3adeb7d8004d9856752501a8cbaa430bbde9c9200a";

type Lead = Record<string, unknown> & { id: number; section?: string };
type User = {
  deviceId: string;
  username?: string;
  claimedIds: number[];
  tradebullAccess?: boolean;
  firstSeen?: string;
  lastSeen?: string;
  ua?: string;
};
type Claim = { leadId: number; deviceId: string; username: string; ts: string };

function json(code: number, obj: unknown): Response {
  return new Response(JSON.stringify(obj), {
    status: code,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
function validDeviceId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9-]{8,64}$/.test(id);
}
function userStatus(u: User | null) {
  if (!u) return { registered: false };
  return {
    registered: !!u.username,
    username: u.username || null,
    tradebullAccess: !!u.tradebullAccess,
    claims: (u.claimedIds || []).length,
  };
}
async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// In-memory cache of leads+claims (refreshed on mutation or every 60s).
let cache: { leads: Lead[]; claims: Map<number, Claim>; at: number } | null = null;
async function loadAll(force = false) {
  if (cache && !force && Date.now() - cache.at < 60_000) return cache;
  const leads: Lead[] = [];
  for await (const e of kv.list<Lead>({ prefix: ["lead"] })) leads.push(e.value);
  const claims = new Map<number, Claim>();
  for await (const e of kv.list<Claim>({ prefix: ["claim"] })) {
    claims.set(e.value.leadId, e.value);
  }
  leads.sort((a, b) => a.id - b.id);
  cache = { leads, claims, at: Date.now() };
  return cache;
}
async function getUser(deviceId: string): Promise<User | null> {
  const r = await kv.get<User>(["user", deviceId]);
  return r.value;
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const p = url.pathname;
  try {
    if (p === "/" || p === "/index.html") {
      return new Response(INDEX_HTML, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }
    if (p === "/admin.html") {
      return new Response(ADMIN_HTML, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    if (p === "/api/leads" && req.method === "GET") {
      const section = url.searchParams.get("section") === "tradebull"
        ? "tradebull"
        : "website";
      const deviceId = url.searchParams.get("deviceId");
      if (section === "tradebull") {
        const user = validDeviceId(deviceId) ? await getUser(deviceId) : null;
        if (!user || !user.tradebullAccess) {
          return json(403, { error: "tradebull-access-required" });
        }
      }
      const { leads, claims } = await loadAll();
      const inSection = leads.filter((l) => (l.section || "website") === section);
      const available = inSection
        .filter((l) => !claims.has(l.id))
        .map((l) => ({
          id: l.id,
          name: l.name,
          place: l.place,
          country: l.country,
          channel: l.channel,
          status: l.status,
          type: l.type,
          budget: l.budget,
          post_date: l.post_date,
          section,
        }))
        .sort((a, b) => b.id - a.id);
      const counts: Record<string, { total: number; available: number }> = {};
      for (const sec of ["website", "tradebull"]) {
        const all = leads.filter((l) => (l.section || "website") === sec);
        counts[sec] = {
          total: all.length,
          available: all.filter((l) => !claims.has(l.id)).length,
        };
      }
      return json(200, {
        section,
        total: inSection.length,
        claimed: inSection.filter((l) => claims.has(l.id)).length,
        available: available.length,
        leads: available,
        counts,
      });
    }

    if (p === "/api/register" && req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      const deviceId = body.deviceId;
      const username = String(body.username || "").trim();
      if (!validDeviceId(deviceId)) return json(400, { error: "bad device" });
      if (!/^[A-Za-z0-9_.-]{3,30}$/.test(username)) {
        return json(400, { error: "bad username" });
      }
      const owner = await kv.get<string>(["username", username.toLowerCase()]);
      if (owner.value && owner.value !== deviceId) {
        return json(409, { error: "username-taken" });
      }
      const now = new Date().toISOString();
      const user: User = (await getUser(deviceId)) ||
        { deviceId, firstSeen: now, claimedIds: [] };
      if (user.username && user.username.toLowerCase() !== username.toLowerCase()) {
        await kv.delete(["username", user.username.toLowerCase()]);
      }
      user.username = username;
      user.lastSeen = now;
      user.ua = String(req.headers.get("user-agent") || "").slice(0, 200);
      await kv.set(["user", deviceId], user);
      await kv.set(["username", username.toLowerCase()], deviceId);
      return json(200, { ok: true, ...userStatus(user) });
    }

    if (p === "/api/me" && req.method === "GET") {
      const deviceId = url.searchParams.get("deviceId");
      if (!validDeviceId(deviceId)) return json(400, { error: "bad device" });
      return json(200, userStatus(await getUser(deviceId)));
    }

    if (p === "/api/claim" && req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      const id = Number(body.leadId);
      const deviceId = body.deviceId;
      if (!Number.isInteger(id) || id <= 0) return json(400, { error: "bad lead" });
      if (!validDeviceId(deviceId)) return json(400, { error: "bad device" });
      const user = await getUser(deviceId);
      if (!user || !user.username) return json(403, { error: "username-required" });
      const leadRes = await kv.get<Lead>(["lead", id]);
      const lead = leadRes.value;
      if (!lead) return json(404, { error: "lead not found" });
      if ((lead.section || "website") === "tradebull" && !user.tradebullAccess) {
        return json(403, { error: "tradebull-access-required" });
      }
      const now = new Date().toISOString();
      const claim: Claim = { leadId: id, deviceId, username: user.username, ts: now };
      const res = await kv.atomic()
        .check({ key: ["claim", id], versionstamp: null })
        .set(["claim", id], claim)
        .commit();
      if (!res.ok) return json(409, { error: "taken" });
      if (!user.claimedIds.includes(id)) user.claimedIds.push(id);
      user.lastSeen = now;
      await kv.set(["user", deviceId], user);
      cache = null;
      return json(200, { ok: true, lead });
    }

    if (p === "/api/my" && req.method === "GET") {
      const deviceId = url.searchParams.get("deviceId");
      if (!validDeviceId(deviceId)) return json(400, { error: "bad device" });
      const user = await getUser(deviceId);
      const ids = user ? user.claimedIds : [];
      const mine: Lead[] = [];
      for (const id of ids) {
        const r = await kv.get<Lead>(["lead", id]);
        if (r.value) mine.push(r.value);
      }
      mine.sort((a, b) => b.id - a.id);
      return json(200, { count: mine.length, leads: mine, ...userStatus(user) });
    }

    if (p === "/api/admin" && req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      if (!body.key || (await sha256Hex(String(body.key))) !== ADMIN_SECRET_HASH) {
        return json(401, { error: "bad key" });
      }
      if (body.action === "add-leads") {
        const incoming: Lead[] = Array.isArray(body.leads) ? body.leads : [];
        let added = 0;
        for (const l of incoming) {
          if (l && Number.isInteger(l.id)) {
            const existing = await kv.get(["lead", l.id]);
            if (!existing.value) added++;
            await kv.set(["lead", l.id], l);
          }
        }
        const { leads } = await loadAll(true);
        return json(200, { ok: true, added, total: leads.length });
      }
      if (body.action === "stats") {
        const { leads, claims } = await loadAll(true);
        const users: User[] = [];
        for await (const e of kv.list<User>({ prefix: ["user"] })) users.push(e.value);
        const byId = new Map(leads.map((l) => [l.id, l]));
        const recent = [...claims.values()]
          .sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime())
          .slice(0, 50)
          .map((c) => {
            const lead = byId.get(c.leadId);
            return {
              leadId: c.leadId,
              leadName: lead ? lead.name : "?",
              channel: lead ? lead.channel : "?",
              deviceId: c.deviceId,
              username: c.username || "?",
              ts: c.ts,
            };
          });
        const sections: Record<string, { total: number; available: number; claimed: number }> = {};
        for (const sec of ["website", "tradebull"]) {
          const all = leads.filter((l) => (l.section || "website") === sec);
          sections[sec] = {
            total: all.length,
            available: all.filter((l) => !claims.has(l.id)).length,
            claimed: all.filter((l) => claims.has(l.id)).length,
          };
        }
        return json(200, {
          total: leads.length,
          claimed: claims.size,
          available: leads.length - claims.size,
          sections,
          usersCount: users.length,
          users: users.map((u) => ({
            deviceId: u.deviceId,
            username: u.username || "(no username)",
            claims: (u.claimedIds || []).length,
            tradebullAccess: !!u.tradebullAccess,
            firstSeen: u.firstSeen,
            lastSeen: u.lastSeen,
            chats: 0,
          })).sort((a, b) => b.claims - a.claims),
          recent,
        });
      }
      if (body.action === "set-tradebull-access") {
        const user = await getUser(body.deviceId);
        if (!user) return json(404, { error: "user not found" });
        user.tradebullAccess = !!body.access;
        await kv.set(["user", body.deviceId], user);
        return json(200, { ok: true, username: user.username, tradebullAccess: user.tradebullAccess });
      }
      if (body.action === "conversations") {
        const user = await getUser(body.deviceId);
        return json(200, { username: user ? user.username : null, threads: [] });
      }
      if (body.action === "delete-user") {
        const u = await getUser(body.deviceId);
        if (u) {
          for (const id of u.claimedIds || []) await kv.delete(["claim", id]);
          if (u.username) await kv.delete(["username", u.username.toLowerCase()]);
          await kv.delete(["user", body.deviceId]);
          cache = null;
        }
        return json(200, { ok: true, removed: u ? 1 : 0 });
      }
      if (body.action === "unclaim") {
        const id = Number(body.leadId);
        const c = await kv.get<Claim>(["claim", id]);
        if (c.value) {
          await kv.delete(["claim", id]);
          const user = await getUser(c.value.deviceId);
          if (user) {
            user.claimedIds = user.claimedIds.filter((x) => x !== id);
            await kv.set(["user", c.value.deviceId], user);
          }
          cache = null;
        }
        return json(200, { ok: true, removed: c.value ? 1 : 0 });
      }
      if (body.action === "delete-lead") {
        const id = Number(body.leadId);
        await kv.delete(["lead", id]);
        await kv.delete(["claim", id]);
        const { leads } = await loadAll(true);
        return json(200, { ok: true, total: leads.length });
      }
      return json(400, { error: "bad action" });
    }

    return json(404, { error: "not found" });
  } catch (e) {
    return json(500, { error: String((e as Error)?.message || e) });
  }
});
