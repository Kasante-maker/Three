// Threesome on Cloudflare Workers. One Durable Object ("lobby") does the matching.
import page from './index.html';
const NAMES = ['Amber','Indigo','Coral','Sage','Onyx','Pearl','Scarlet','Azure','Jade','Sienna','Violet','Slate'];
const UNDERAGE = /\b(i\s*am|i'?m|im)\s*(1[0-7]|[5-9])\b(?!\s*(cm|km|min|hour|%|ft|'))/i;
const enc = new TextEncoder();
const json = (status, obj) => Response.json(obj, { status, headers: { 'Cache-Control': 'no-store' } });
const rand = n => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('');

// Connect a real age verification provider here and check its result server-side.
// Until then, only local development (DEMO=1 on localhost) can get in.
async function verifyAge(request, body, env) {
  const host = new URL(request.url).hostname;
  return env.DEMO === '1' && body.demo === true && (host === 'localhost' || host === '127.0.0.1');
}

export default {
  fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (['/events','/enter','/find','/leave','/message','/report','/block'].includes(path))
      return env.LOBBY.get(env.LOBBY.idFromName('main')).fetch(request);
    if (path === '/') return new Response(page, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' } });
    return new Response('Not found', { status: 404 });
  }
};

export class Lobby {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.users = new Map(); this.queue = []; }

  send(u, event, data) { this.write(u, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }
  write(u, text) {
    if (!u.stream) return;
    try { u.stream.enqueue(enc.encode(text)); } catch { this.drop(u); }
  }
  drop(u) { u.stream = null; clearInterval(u.beat); this.leave(u, 'disconnected'); }

  match() {
    this.queue = this.queue.filter(u => u.stream && !u.room);
    for (const first of this.queue) {
      const group = [first];
      for (const c of this.queue) {
        if (group.length === 3) break;
        if (!group.includes(c) && group.every(g => !g.blocked.has(c.id) && !c.blocked.has(g.id))) group.push(c);
      }
      if (group.length === 3) {
        const room = { members: group };
        this.queue = this.queue.filter(u => !group.includes(u));
        group.forEach(u => u.room = room);
        group.forEach(u => this.send(u, 'matched', { you: u.name, others: group.filter(o => o !== u).map(o => ({ id: o.id, name: o.name })) }));
        return this.match();
      }
    }
    this.queue.forEach(u => this.send(u, 'waiting', {}));
  }

  leave(u, reason = 'left') {
    this.queue = this.queue.filter(q => q !== u);
    const room = u.room;
    if (!room) return;
    room.members.forEach(m => { m.room = null; if (m !== u) this.send(m, 'ended', { reason: `${u.name} ${reason}. This room is closed.` }); });
  }

  async record(entry) {
    console.log(JSON.stringify(entry));
    await this.ctx.storage.put(`log:${new Date().toISOString()}:${rand(4)}`, entry);
  }

  async ban(u, why) {
    await this.ctx.storage.put('ban:' + u.ip, why);
    await this.record({ type: 'ban', user: u.id, why });
    this.send(u, 'banned', {});
    this.leave(u, 'was removed');
    clearInterval(u.beat);
    try { u.stream?.close(); } catch {}
    this.users.delete(u.token);
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/events') {
      const u = this.users.get(url.searchParams.get('t'));
      if (!u) return json(401, {});
      let mine;
      const body = new ReadableStream({
        start: controller => {
          mine = controller;
          try { u.stream?.close(); } catch {}
          clearInterval(u.beat);
          u.stream = controller;
          u.beat = setInterval(() => this.write(u, ': ping\n\n'), 15000);
          this.write(u, ': ok\n\n');
        },
        cancel: () => { if (u.stream === mine) this.drop(u); }
      });
      return new Response(body, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' } });
    }
    if (request.method !== 'POST' || !(request.headers.get('content-type') || '').startsWith('application/json')) return json(404, {});

    const ipBytes = await crypto.subtle.digest('SHA-256', enc.encode(request.headers.get('cf-connecting-ip') || 'local'));
    const ip = [...new Uint8Array(ipBytes).slice(0, 8)].join('.');
    if (await this.ctx.storage.get('ban:' + ip)) return json(403, { error: 'You have been removed.' });

    let body;
    try {
      const raw = await request.text();
      if (raw.length > 10_000) return json(413, {});
      body = JSON.parse(raw) || {};
    } catch { return json(400, { error: 'Bad request' }); }

    if (url.pathname === '/enter') {
      if (body.agree !== true || !(await verifyAge(request, body, this.env)))
        return json(403, { error: 'Not open yet: age verification is not connected.' });
      const token = rand(24);
      this.users.set(token, { token, ip, id: rand(6), name: NAMES[Math.floor(Math.random() * NAMES.length)] + ' ' + (10 + Math.floor(Math.random() * 89)), blocked: new Set(), reporters: new Set(), room: null, stream: null, times: [] });
      return json(200, { token });
    }

    const u = this.users.get(body.token);
    if (!u) return json(401, { error: 'Session expired. Reload the page.' });
    const now = Date.now();
    u.times = u.times.filter(t => now - t < 10_000);
    if (u.times.push(now) > 20) return json(429, { error: 'Slow down a little.' });
    const others = u.room ? u.room.members.filter(m => m !== u) : [];

    if (url.pathname === '/find') { this.leave(u); if (!this.queue.includes(u)) this.queue.push(u); this.match(); }
    else if (url.pathname === '/leave') this.leave(u);
    else if (url.pathname === '/message') {
      if (!u.room) return json(409, { error: 'You are not in a room.' });
      const text = String(body.text || '').trim().slice(0, 1000);
      if (!text) return json(400, {});
      if (UNDERAGE.test(text)) { await this.ban(u, 'possible minor'); return json(403, {}); }
      others.forEach(m => this.send(m, 'message', { from: u.name, text }));
    }
    else if (url.pathname === '/report' || url.pathname === '/block') {
      const target = others.find(m => m.id === body.target);
      if (!target) return json(404, { error: 'That person has left.' });
      u.blocked.add(target.id);
      this.leave(u);
      if (url.pathname === '/report') {
        const reason = ['minor','harassment','other'].includes(body.reason) ? body.reason : 'other';
        target.reporters.add(u.id);
        await this.record({ type: 'report', by: u.id, against: target.id, reason });
        if (target.reporters.size >= 2) await this.ban(target, 'multiple reports');
      }
    }
    else return json(404, {});
    return json(200, { ok: true });
  }
}
