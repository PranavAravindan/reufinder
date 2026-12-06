const FREE_MONTH = 1000, RESERVE = 0.05, USERS = 50, PASSES_PER_SEARCH = 6;
const CFG = {
  GLOBAL_MONTH: Math.floor(FREE_MONTH * (1 - RESERVE)),
  PER_IP_MONTH: Math.floor(FREE_MONTH * (1 - RESERVE) / USERS),
  PER_IP_DAY: PASSES_PER_SEARCH,
  GLOBAL_PER_MIN: 25,           
  MAX_ITEMS: PASSES_PER_SEARCH,
  MODEL: 'openai/gpt-oss-120b', 
  LLM_URL: 'https://api.groq.com/openai/v1/chat/completions'
};

const DAY = 86400;
const num = async (kv, k) => +(await kv.get(k)) || 0;
async function bump(kv, k, by = 1, ttl) {
  const n = (await num(kv, k)) + by;
  await kv.put(k, String(n), ttl ? { expirationTtl: ttl } : undefined);
  return n;
}
async function hash(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].slice(0, 8).map(x => x.toString(16).padStart(2, '0')).join('');
}
async function quotaFor(kv, ip) {
  const iso = new Date().toISOString(), m = iso.slice(0, 7), day = iso.slice(0, 10);
  const minKey = `g:min:${Math.floor(Date.now() / 60000)}`;
  const [im, id, gm, gmin] = await Promise.all([num(kv, `i:${ip}:${m}`), num(kv, `i:${ip}:${day}`), num(kv, `g:${m}`), num(kv, minKey)]);
  const monthLeft = Math.max(0, Math.min(CFG.PER_IP_MONTH - im, CFG.GLOBAL_MONTH - gm));
  return { m, day, minKey, im, id, gm, gmin, monthLeft,
    dayLeft: Math.max(0, Math.min(CFG.PER_IP_DAY - id, monthLeft)),
    minLeft: Math.max(0, CFG.GLOBAL_PER_MIN - gmin) };
}
async function logDay(kv, day, fn) {
  const k = 'day:' + day; let d = {};
  try { d = JSON.parse(await kv.get(k) || '{}'); } catch {}
  d.passes = d.passes || 0; d.runs = d.runs || 0; d.limited = d.limited || 0; d.errors = d.errors || 0;
  d.users = d.users || []; d.majors = d.majors || {}; d.newUsers = d.newUsers || 0; d.errTypes = d.errTypes || {};
  fn(d);
  await kv.put(k, JSON.stringify(d), { expirationTtl: 120 * DAY });
}
const addUser = (d, ip) => { if (!d.users.includes(ip) && d.users.length < 1000) d.users.push(ip); };
const pub = q => ({ dayLeft: q.dayLeft, dayMax: CFG.PER_IP_DAY, monthLeft: q.monthLeft, monthMax: CFG.PER_IP_MONTH });

async function runPass(env, it) {
  try {
    const t = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.TAVILY_KEY },
      body: JSON.stringify({ query: it.query, max_results: 8, search_depth: 'basic' })
    });
    const td = await t.json().catch(() => ({}));
    if (!t.ok) return { error: 'The web search service returned an error (' + t.status + ').', code: 'tavily_' + t.status };
    const docs = (td.results || []).map((r, i) => ({ id: String(i), data: { title: String(r.title || ''), url: String(r.url || ''), text: String(r.content || '').slice(0, 900) } }));
    if (!docs.length) return { docs, text: '[]' }; // nothing to extract, so skip the AI call
    const content = 'Search results:\n\n' + docs.map((d, i) => `[${i + 1}] ${d.data.title}\n${d.data.url}\n${d.data.text}`).join('\n\n') + '\n\n' + it.prompt;
    const c = await fetch(env.LLM_URL || CFG.LLM_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.LLM_KEY },
      body: JSON.stringify({ model: env.LLM_MODEL || CFG.MODEL, messages: [{ role: 'user', content }], temperature: 0, max_tokens: 4500, ...(/gpt-oss/.test(env.LLM_MODEL || CFG.MODEL) ? { reasoning_effort: 'low' } : {}) })
    });
    const cd = await c.json().catch(() => ({}));
    if (!c.ok) return { error: c.status === 429 ? 'The AI service hit a rate limit (429). Try again shortly.' : 'The AI service returned an error: ' + (cd.error?.message || c.status), code: 'llm_' + c.status };
    return { docs, text: cd.choices?.[0]?.message?.content || '' };
  } catch { return { error: 'A network error interrupted this search.', code: 'network' }; }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS ? env.ASSETS.fetch(req) : new Response('Not found', { status: 404 });
    const origin = env.ALLOWED_ORIGIN || '*';
    const out = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: {
      'Content-Type': 'application/json', 'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' } });
    if (req.method === 'OPTIONS') return out({});
    const o = req.headers.get('Origin');
    if (env.ALLOWED_ORIGIN && o && o !== env.ALLOWED_ORIGIN) return out({ error: 'Not allowed from this site.' }, 403);

    const kv = env.KV;
    const ip = await hash((req.headers.get('CF-Connecting-IP') || 'unknown') + (env.SALT || ''));

    if (req.method === 'GET' && url.pathname === '/api/admin') {
      if (!env.ADMIN_KEY) return out({ error: 'Add an ADMIN_KEY secret to the Worker first.' }, 503);
      const fk = `adminfail:${ip}`;
      if (await num(kv, fk) >= 10) return out({ error: 'Too many wrong passwords. Try again in 15 minutes.' }, 429);
      const given = (req.headers.get('Authorization') || '').replace(/^Bearer /, '');
      if (await hash(given + 'x') !== await hash(env.ADMIN_KEY + 'x')) { await bump(kv, fk, 1, 900); return out({ error: 'Wrong password.' }, 401); }
      const now = new Date(), days = [];
      for (let i = 0; i < 30; i++) days.push(new Date(now - i * 864e5).toISOString().slice(0, 10));
      const [rows, runs, passes, users, gm] = await Promise.all([Promise.all(days.map(d => kv.get('day:' + d))), num(kv, 'stat:runs'), num(kv, 'stat:passes'), num(kv, 'stat:users'), num(kv, `g:${now.toISOString().slice(0, 7)}`)]);
      const list = days.map((d, i) => { let r = {}; try { r = JSON.parse(rows[i] || '{}'); } catch {} return { day: d, passes: r.passes || 0, runs: r.runs || 0, people: (r.users || []).length, newPeople: r.newUsers || 0, limited: r.limited || 0, errors: r.errors || 0, errTypes: r.errTypes || {}, majors: r.majors || {} }; });
      const majors = {};
      list.forEach(r => Object.entries(r.majors).forEach(([k, v]) => { majors[k] = (majors[k] || 0) + v; }));
      return out({ totals: { runs, passes, users }, month: { used: gm, max: CFG.GLOBAL_MONTH, perIpMonth: CFG.PER_IP_MONTH, perIpDay: CFG.PER_IP_DAY }, days: list.reverse(), majors: Object.entries(majors).sort((a, b) => b[1] - a[1]).slice(0, 20) });
    }

    if (req.method === 'GET' && url.pathname === '/api/stats') {
      const [runs, passes, users, q] = await Promise.all([num(kv, 'stat:runs'), num(kv, 'stat:passes'), num(kv, 'stat:users'), quotaFor(kv, ip)]);
      return out({ stats: { runs, passes, users }, quota: pub(q) });
    }

    if (req.method === 'POST' && url.pathname === '/api/run') {
      let body; try { body = await req.json(); } catch { return out({ error: 'Bad request.' }, 400); }
      const items = Array.isArray(body.items) ? body.items.slice(0, CFG.MAX_ITEMS) : [];
      if (!items.length || items.some(i => typeof i.query !== 'string' || typeof i.prompt !== 'string' || i.query.length > 300 || i.prompt.length > 4000)) return out({ error: 'Bad request.' }, 400);

      const q = await quotaFor(kv, ip);
      const deny = async b => { await logDay(kv, q.day, d => { d.limited++; addUser(d, ip); }); return out(b, 429); };
      if (q.gm >= CFG.GLOBAL_MONTH) return deny({ error: 'The free plan has used all of this month’s searches. It resets on the 1st. Add your own keys for unlimited use.', quota: pub(q) });
      if (q.im >= CFG.PER_IP_MONTH) return deny({ error: `You have used your ${CFG.PER_IP_MONTH} free passes for this month. They reset on the 1st. Add your own keys for unlimited use.`, quota: pub(q) });
      if (q.id >= CFG.PER_IP_DAY) return deny({ error: `You have used today’s ${CFG.PER_IP_DAY} free passes. Come back tomorrow, or add your own keys for unlimited use.`, quota: pub(q) });
      if (q.minLeft < 1) return deny({ error: 'Many people are searching right now. Try again in a minute.', retry: true, quota: pub(q) });

      const n = Math.min(items.length, q.dayLeft, q.minLeft);
      await bump(kv, q.minKey, n, 120);
      const results = await Promise.all(items.slice(0, n).map(it => runPass(env, it)));
      const ok = results.filter(r => !r.error).length;

      let isNew = false;
      if (ok) await Promise.all([
        bump(kv, `i:${ip}:${q.m}`, ok, 40 * DAY), bump(kv, `i:${ip}:${q.day}`, ok, 2 * DAY),
        bump(kv, `g:${q.m}`, ok, 40 * DAY), bump(kv, 'stat:passes', ok),
        body.newRun ? bump(kv, 'stat:runs') : null,
        kv.get(`seen:${ip}`).then(async s => { if (!s) { isNew = true; await kv.put(`seen:${ip}`, '1'); await bump(kv, 'stat:users'); } })
      ]);
      await logDay(kv, q.day, d => {
        d.passes += ok; d.errors += n - ok; addUser(d, ip);
        if (isNew) d.newUsers++;
        results.forEach(r => { if (r.error) d.errTypes[r.code] = (d.errTypes[r.code] || 0) + 1; });
        if (body.newRun && ok) {
          d.runs++;
          const mj = String(body.major || '').toLowerCase().trim().slice(0, 60);
          if (mj && (d.majors[mj] || Object.keys(d.majors).length < 200)) d.majors[mj] = (d.majors[mj] || 0) + 1;
        }
      });
      const left = { ...q, monthLeft: q.monthLeft - ok, dayLeft: q.dayLeft - ok };
      return out({ results, trimmed: n < items.length, quota: pub(left) });
    }
    return out({ error: 'Not found.' }, 404);
  }
};
