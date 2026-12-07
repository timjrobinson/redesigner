#!/usr/bin/env node
// Redesigner: crawl a site, ask many OpenRouter models to redesign its front page, compare the results.
const http = require('node:http');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { research } = require('./lib/research');

try { process.loadEnvFile(path.join(__dirname, '.env')); } catch {}

const PORT = +process.env.PORT || 4477;
const API = (process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/$/, '');
const KEY = () => (process.env.OPENROUTER_API_KEY || '').trim();
const RUNS_DIR = path.join(__dirname, 'runs');
// Reasoning tokens count against max_tokens, so this has to leave room for a model's thinking as well as the page.
// It is a ceiling rather than "the model's maximum" because OpenRouter checks your credit against max_tokens up front.
const MAX_OUTPUT_TOKENS = +process.env.MAX_OUTPUT_TOKENS || 128000;
const MODEL_IDLE_TIMEOUT_MS = 5 * 60 * 1000; // no bytes at all from the provider for this long
const MODEL_TIMEOUT_MS = 20 * 60 * 1000; // hard ceiling per model
const SYSTEM =
  'You are a world-class web designer and front-end developer. You produce complete, polished, production-quality single-file HTML pages with a distinctive point of view.';

fs.mkdirSync(RUNS_DIR, { recursive: true });

// ---------- runs ----------
const runs = new Map();
for (const d of fs.readdirSync(RUNS_DIR)) {
  try {
    const run = JSON.parse(fs.readFileSync(path.join(RUNS_DIR, d, 'run.json'), 'utf8'));
    run.dir = path.join(RUNS_DIR, d);
    if (run.status !== 'done' && run.status !== 'error') {
      run.status = run.results.some((r) => r.status === 'done') ? 'done' : 'error';
      run.error ||= 'Interrupted (server was restarted)';
    }
    for (const r of run.results) {
      if (r.status === 'running' || r.status === 'pending') { r.status = 'error'; r.error = 'Interrupted (server was restarted)'; }
    }
    runs.set(run.id, run);
  } catch {}
}

// Saves are queued per run and written atomically: overlapping writeFile calls on one path can interleave and corrupt it.
const saving = new Map();
function save(run) {
  const file = path.join(run.dir, 'run.json');
  const next = (saving.get(run.id) || Promise.resolve()).then(async () => {
    await fsp.writeFile(file + '.tmp', JSON.stringify(run, null, 2));
    await fsp.rename(file + '.tmp', file);
  }).catch(() => {});
  saving.set(run.id, next);
  return next;
}
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);

// ---------- models ----------
let modelCache = { at: 0, list: [] };
async function getModels() {
  if (Date.now() - modelCache.at < 10 * 60 * 1000 && modelCache.list.length) return modelCache.list;
  const res = await fetch(`${API}/models`, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`OpenRouter models request failed: HTTP ${res.status}`);
  const { data } = await res.json();
  const list = data
    .filter((m) => (m.architecture?.output_modalities || ['text']).includes('text'))
    .map((m) => ({
      id: m.id,
      name: m.name,
      created: m.created || 0,
      context: m.context_length || 0,
      maxOut: m.top_provider?.max_completion_tokens || 0,
      priceIn: +m.pricing?.prompt * 1e6 || 0,
      priceOut: +m.pricing?.completion * 1e6 || 0,
    }))
    .sort((a, b) => b.created - a.created);
  modelCache = { at: Date.now(), list };
  return list;
}

// ---------- generation ----------
function extractHtml(text) {
  const start = text.search(/<!doctype html|<html[\s>]/i);
  if (start >= 0) {
    const end = text.toLowerCase().lastIndexOf('</html>');
    if (end > start) return { html: text.slice(start, end + 7) + '\n', truncated: false };
    return { html: text.slice(start).replace(/```\s*$/, ''), truncated: true };
  }
  const fence = text.match(/```(?:html)?\s*\n([\s\S]*?)(?:```|$)/i);
  if (fence && /<\w+[\s>]/.test(fence[1])) return { html: fence[1], truncated: false };
  return null;
}

async function generate(run, r, prompt) {
  Object.assign(r, { status: 'running', startedAt: Date.now(), chars: 0, error: null, ms: null, cost: null, truncated: false });
  const body = {
    model: r.model,
    messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt }],
    stream: true,
    usage: { include: true },
  };
  const info = modelCache.list.find((m) => m.id === r.model);
  if (info?.maxOut) {
    const room = info.context ? info.context - Math.ceil(prompt.length / 3) - 2000 : Infinity;
    const max = Math.floor(Math.min(info.maxOut, MAX_OUTPUT_TOKENS, room));
    if (max > 1000) body.max_tokens = max;
  }
  const ac = new AbortController();
  let timedOut = false;
  const abort = () => { timedOut = true; ac.abort(); };
  const hard = setTimeout(abort, MODEL_TIMEOUT_MS);
  let idle = setTimeout(abort, MODEL_IDLE_TIMEOUT_MS);
  let text = '';
  let finish = null;
  const store = async (out, truncated) => {
    r.file = slug(r.model.replace(/\//g, '--')) + '.html';
    await fsp.writeFile(path.join(run.dir, r.file), out.html);
    r.truncated = truncated;
    r.status = 'done';
  };
  try {
    const res = await fetch(`${API}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY()}`, 'content-type': 'application/json', 'x-title': 'Redesigner' },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    if (!res.ok) {
      const t = await res.text();
      let msg = t.slice(0, 400);
      try { const e = JSON.parse(t).error; msg = e.metadata?.raw ? `${e.message}: ${String(e.metadata.raw).slice(0, 300)}` : e.message; } catch {}
      throw new Error(`HTTP ${res.status}: ${msg}`);
    }
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      clearTimeout(idle);
      idle = setTimeout(abort, MODEL_IDLE_TIMEOUT_MS);
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith('data:')) continue;
        const d = line.slice(5).trim();
        if (d === '[DONE]') continue;
        let j;
        try { j = JSON.parse(d); } catch { continue; }
        if (j.error) throw new Error(j.error.message || 'Provider error mid-stream');
        const c = j.choices?.[0];
        if (c?.delta?.content) { text += c.delta.content; r.chars = text.length; }
        else if (c?.delta?.reasoning) r.thinking = true;
        if (c?.finish_reason) finish = c.finish_reason;
        if (j.usage) { r.cost = j.usage.cost ?? null; r.tokens = j.usage.completion_tokens ?? null; }
      }
    }
    const out = extractHtml(text);
    if (!out) throw new Error(text.trim() ? `Model replied without an HTML page: "${text.trim().slice(0, 200)}"` : `Model returned an empty response (finish reason: ${finish || 'unknown'})`);
    await store(out, out.truncated || finish === 'length');
  } catch (e) {
    const msg = timedOut ? 'Timed out' : e.message;
    // Keep whatever page had streamed in before the failure; it shows as cut off and can be retried.
    const partial = text.length > 2000 && extractHtml(text);
    if (partial) await store(partial, true).then(() => { r.error = `Incomplete: ${msg}`; }, () => {});
    if (r.status !== 'done') { r.status = 'error'; r.error = msg; }
  } finally {
    clearTimeout(hard);
    clearTimeout(idle);
  }
  delete r.thinking;
  r.ms = Date.now() - r.startedAt;
  save(run);
}

async function generateAll(run, results) {
  const prompt = await fsp.readFile(path.join(run.dir, 'prompt.md'), 'utf8');
  run.status = 'generating';
  save(run);
  await getModels().catch(() => {});
  await Promise.all(results.map((r) => generate(run, r, prompt)));
  if (!run.results.some((r) => r.status === 'running' || r.status === 'pending')) {
    run.status = 'done';
    save(run);
  }
}

function newResult(model) {
  const info = modelCache.list.find((m) => m.id === model);
  return { model, name: info?.name || model, status: 'pending', file: null, chars: 0, error: null, favorite: false, notes: '' };
}

async function startRun({ url, features, models }) {
  await getModels().catch(() => {}); // so results get proper display names and token limits
  const now = new Date();
  let host = 'site';
  try { host = new URL(/^https?:/i.test(url) ? url : 'https://' + url).host; } catch {}
  const id = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15) + '-' + slug(host);
  const run = {
    id, url, features, createdAt: now.toISOString(), status: 'researching', step: 'Starting', error: null,
    dir: path.join(RUNS_DIR, id), research: null, results: models.map(newResult),
  };
  await fsp.mkdir(run.dir, { recursive: true });
  runs.set(id, run);
  save(run);

  (async () => {
    try {
      const r = await research(url, (s) => { run.step = s; });
      run.url = r.url;
      run.title = r.title;
      run.research = { ...r.stats, warning: r.warning };
      const template = await fsp.readFile(path.join(__dirname, 'prompt.md'), 'utf8');
      const prompt = template
        .split('{{url}}').join(r.url)
        .split('{{features}}').join(features.trim() || 'No specific requests. Use your judgement to make the best possible front page for this site.')
        .split('{{research}}').join(r.brief);
      await fsp.writeFile(path.join(run.dir, 'research.md'), r.brief);
      await fsp.writeFile(path.join(run.dir, 'prompt.md'), prompt);
      await generateAll(run, run.results);
    } catch (e) {
      run.status = 'error';
      run.error = `Could not research ${url}: ${e.cause?.message || e.message}`;
      for (const r of run.results) if (r.status === 'pending') { r.status = 'error'; r.error = 'Skipped: research failed'; }
      save(run);
    }
  })();
  return run;
}

// ---------- http ----------
const send = (res, code, data, headers = {}) => {
  const body = typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data);
  res.writeHead(code, { 'content-type': typeof data === 'object' && !Buffer.isBuffer(data) ? 'application/json' : 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(body);
};

async function readJson(req) {
  // Requiring JSON forces a CORS preflight, so other web pages (including generated ones) cannot call the API.
  if (!/^application\/json/i.test(req.headers['content-type'] || '')) throw Object.assign(new Error('Expected application/json'), { code: 415 });
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > 1_000_000) throw Object.assign(new Error('Body too large'), { code: 413 });
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

const summary = (run) => ({
  id: run.id, url: run.url, title: run.title, createdAt: run.createdAt, status: run.status,
  total: run.results.length, done: run.results.filter((r) => r.status === 'done').length,
});

const server = http.createServer(async (req, res) => {
  try {
    const host = (req.headers.host || '').replace(/:\d+$/, '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) return send(res, 403, 'Forbidden');
    const u = new URL(req.url, 'http://localhost');
    const p = u.pathname;
    let m;

    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      return send(res, 200, await fsp.readFile(path.join(__dirname, 'public', 'index.html')), { 'content-type': 'text/html; charset=utf-8' });
    }
    if (req.method === 'GET' && p === '/api/config') return send(res, 200, { hasKey: !!KEY() });
    if (req.method === 'GET' && p === '/api/models') return send(res, 200, await getModels());
    if (req.method === 'GET' && p === '/api/runs') {
      return send(res, 200, [...runs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(summary));
    }
    if (req.method === 'POST' && p === '/api/runs') {
      const b = await readJson(req);
      const models = [...new Set(Array.isArray(b.models) ? b.models.filter((x) => typeof x === 'string') : [])];
      if (!KEY()) return send(res, 400, { error: 'OPENROUTER_API_KEY is not set. Add it to .env and restart.' });
      if (typeof b.url !== 'string' || !b.url.trim()) return send(res, 400, { error: 'Enter a website URL.' });
      if (!models.length) return send(res, 400, { error: 'Select at least one model.' });
      try { new URL(/^https?:\/\//i.test(b.url.trim()) ? b.url.trim() : 'https://' + b.url.trim()); } catch { return send(res, 400, { error: 'That URL does not look valid.' }); }
      return send(res, 200, await startRun({ url: b.url.trim(), features: String(b.features || ''), models }));
    }
    if ((m = p.match(/^\/api\/runs\/([\w.-]+)$/)) && req.method === 'GET') {
      const run = runs.get(m[1]);
      return run ? send(res, 200, run) : send(res, 404, { error: 'Run not found' });
    }
    // Add models to an existing run, or retry failed ones, reusing the saved research and prompt.
    if ((m = p.match(/^\/api\/runs\/([\w.-]+)\/generate$/)) && req.method === 'POST') {
      const run = runs.get(m[1]);
      if (!run) return send(res, 404, { error: 'Run not found' });
      if (!KEY()) return send(res, 400, { error: 'OPENROUTER_API_KEY is not set. Add it to .env and restart.' });
      if (!fs.existsSync(path.join(run.dir, 'prompt.md'))) return send(res, 400, { error: 'This run has no saved research to reuse.' });
      const b = await readJson(req);
      const todo = [];
      for (const model of new Set(Array.isArray(b.models) ? b.models : [])) {
        if (typeof model !== 'string') continue;
        let r = run.results.find((x) => x.model === model);
        if (r && (r.status === 'running' || r.status === 'pending')) continue;
        if (!r) { r = newResult(model); run.results.push(r); }
        r.status = 'pending';
        todo.push(r);
      }
      if (todo.length) generateAll(run, todo);
      return send(res, 200, run);
    }
    if ((m = p.match(/^\/api\/runs\/([\w.-]+)\/feedback$/)) && req.method === 'POST') {
      const run = runs.get(m[1]);
      const b = await readJson(req);
      const r = run?.results.find((x) => x.model === b.model);
      if (!r) return send(res, 404, { error: 'Not found' });
      if (typeof b.favorite === 'boolean') r.favorite = b.favorite;
      if (typeof b.notes === 'string') r.notes = b.notes.slice(0, 5000);
      await save(run);
      return send(res, 200, { ok: true });
    }
    if ((m = p.match(/^\/runs\/([\w.-]+)\/([\w.-]+\.(html|md))$/)) && req.method === 'GET') {
      const run = runs.get(m[1]);
      const file = run && path.join(run.dir, m[2]);
      if (!file || !fs.existsSync(file)) return send(res, 404, 'Not found');
      if (m[3] === 'md') return send(res, 200, await fsp.readFile(file));
      // Generated pages are untrusted model output: sandbox them into their own origin.
      return send(res, 200, await fsp.readFile(file), {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': 'sandbox allow-scripts allow-popups allow-forms',
      });
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    send(res, e.code > 0 ? e.code : 500, { error: e.message });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n  Redesigner is running:  http://localhost:${PORT}\n`);
  if (!KEY()) console.log('  ! OPENROUTER_API_KEY is not set. Copy .env.example to .env, add your key, and restart.\n');
});
