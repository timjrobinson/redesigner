#!/usr/bin/env node
// Redesigner: crawl a site, ask many OpenRouter models to redesign its front page, compare the results.
const http = require('node:http');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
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
// How much source of earlier designs a critique round may carry, so models can see what the feedback refers to.
const CRITIQUE_SOURCE_CHARS = +process.env.CRITIQUE_SOURCE_CHARS || 300_000;
const SYSTEM =
  'You are a world-class web designer and front-end developer. You produce complete, polished, production-quality single-file HTML pages with a distinctive point of view.';

fs.mkdirSync(RUNS_DIR, { recursive: true });

// ---------- runs ----------
const runs = new Map();
for (const d of fs.readdirSync(RUNS_DIR)) {
  try {
    const run = JSON.parse(fs.readFileSync(path.join(RUNS_DIR, d, 'run.json'), 'utf8'));
    run.dir = path.join(RUNS_DIR, d);
    run.rounds ||= [];
    for (const r of run.results) { r.round ||= 1; r.id ||= `${r.round}|${r.model}`; r.rating ||= 0; }
    run.round = Math.max(1, ...run.results.map((r) => r.round));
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
    r.file = (r.round > 1 ? `r${r.round}-` : '') + slug(r.model.replace(/\//g, '--')) + '.html';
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

const label = (r) => `Round ${r.round} · ${r.name}`;
const fenced = (html) => '```html\n' + html.trim() + '\n```';

// Turns the owner's ratings and comments into the prompt for the next round. Feedback from every round is included;
// the source of the designs it refers to is attached, best rated first, until the size budget runs out.
async function buildCritiquePrompt(run, basis, round, overall) {
  const done = run.results.filter((r) => r.status === 'done' && r.file);
  const reviewed = done.filter((r) => r.rating || r.notes?.trim());
  const order = [
    ...reviewed.filter((r) => r.round === basis).sort((a, b) => b.rating - a.rating),
    ...reviewed.filter((r) => r.round !== basis && r.rating >= 4).sort((a, b) => b.rating - a.rating || b.round - a.round),
  ];
  const source = new Map();
  let left = CRITIQUE_SOURCE_CHARS;
  for (const r of order) {
    const html = await fsp.readFile(path.join(run.dir, r.file), 'utf8').catch(() => '');
    if (!html || html.length > left) continue;
    left -= html.length;
    source.set(r.id, html);
  }
  const entry = (r) => [
    `#### ${label(r)}: ${r.rating ? `rated ${r.rating}/5` : 'not rated'}${r.truncated ? ' (this page was cut off before it finished)' : ''}`,
    r.notes?.trim() ? `Owner's comments: ${r.notes.trim()}` : 'The owner left no written comments on this one.',
    source.has(r.id) ? `Its source:\n\n${fenced(source.get(r.id))}` : '(Source not included.)',
  ].join('\n\n');
  const out = [];
  if (overall.trim()) out.push(`### The owner's overall comments\n\n${overall.trim()}`);
  const now = reviewed.filter((r) => r.round === basis).sort((a, b) => b.rating - a.rating);
  if (now.length) out.push(`### Round ${basis} designs, which the owner has just reviewed\n\n` + now.map(entry).join('\n\n'));
  const silent = done.filter((r) => r.round === basis && !reviewed.includes(r)).length;
  if (silent) out.push(`${silent} other round ${basis} design${silent > 1 ? 's' : ''} got no rating or comment.`);
  const before = reviewed.filter((r) => r.round !== basis).sort((a, b) => b.round - a.round || b.rating - a.rating);
  if (before.length) out.push('### Feedback on designs from other rounds\n\n' + before.map(entry).join('\n\n'));
  for (const c of run.rounds) if (c.overall?.trim()) out.push(`### The owner's overall comments when reviewing round ${c.basis}\n\n${c.overall.trim()}`);

  const base = await fsp.readFile(path.join(run.dir, 'prompt.md'), 'utf8');
  const template = await fsp.readFile(path.join(__dirname, 'prompt-critique.md'), 'utf8');
  const prompt = base + '\n\n' + template.split('{{round}}').join(String(round)).split('{{critique}}').join(out.join('\n\n'));
  return { prompt, included: [...source.keys()] };
}

// The prompt one result is generated from: the run's brief, plus a creative seed in round 1 or the critique in later rounds.
async function promptFor(run, r) {
  if (r.round <= 1) {
    const prompt = await fsp.readFile(path.join(run.dir, 'prompt.md'), 'utf8');
    const seed = r.seed && await fsp.readFile(path.join(__dirname, 'prompt-seed.md'), 'utf8').catch(() => '');
    return seed ? prompt + '\n\n' + seed.split('{{seed}}').join(r.seed) : prompt;
  }
  let prompt = await fsp.readFile(path.join(run.dir, `prompt-r${r.round}.md`), 'utf8');
  const info = run.rounds.find((c) => c.round === r.round);
  const own = info && run.results.find((x) => x.model === r.model && x.round === info.basis && x.status === 'done' && x.file);
  prompt += '\n\n### Your own previous design\n\n';
  if (!own) prompt += 'You did not have a design in the round that was reviewed, so you come to this fresh.';
  else if (info.included.includes(own.id)) prompt += `"${label(own)}" above is your own design from the round that was reviewed.`;
  else {
    const html = await fsp.readFile(path.join(run.dir, own.file), 'utf8').catch(() => '');
    prompt += `"${label(own)}" was your own design in the round that was reviewed${own.rating ? `, rated ${own.rating}/5` : ' (the owner did not rate it)'}.` +
      (html && html.length < 200_000 ? ` Its source:\n\n${fenced(html)}` : '');
  }
  return prompt;
}

async function generateAll(run, results) {
  run.status = 'generating';
  save(run);
  await getModels().catch(() => {});
  await Promise.all(results.map(async (r) => {
    let prompt;
    try { prompt = await promptFor(run, r); } catch (e) { r.status = 'error'; r.error = `Could not build the prompt: ${e.message}`; save(run); return; }
    await generate(run, r, prompt);
  }));
  if (!run.results.some((r) => r.status === 'running' || r.status === 'pending')) {
    run.status = 'done';
    save(run);
  }
}

function newResult(model, round = 1) {
  const info = modelCache.list.find((m) => m.id === model);
  return {
    id: `${round}|${model}`, round, model, name: info?.name || model, status: 'pending', file: null, chars: 0, error: null,
    favorite: false, rating: 0, notes: '',
    // Models cannot be random on their own, so each first-round design gets its own seed to take its direction from.
    seed: round === 1 ? crypto.randomBytes(30).toString('base64url') : undefined,
  };
}

function applyFeedback(r, b) {
  if (typeof b.favorite === 'boolean') r.favorite = b.favorite;
  if (typeof b.notes === 'string') r.notes = b.notes.slice(0, 5000);
  if (Number.isInteger(b.rating) && b.rating >= 0 && b.rating <= 5) r.rating = b.rating;
}

async function startRun({ url, features, models }) {
  await getModels().catch(() => {}); // so results get proper display names and token limits
  const now = new Date();
  let host = 'site';
  try { host = new URL(/^https?:/i.test(url) ? url : 'https://' + url).host; } catch {}
  const id = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15) + '-' + slug(host);
  const run = {
    id, url, features, createdAt: now.toISOString(), status: 'researching', step: 'Starting', error: null,
    dir: path.join(RUNS_DIR, id), research: null, round: 1, rounds: [], results: models.map((m) => newResult(m)),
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
      const round = Number.isInteger(b.round) && b.round >= 1 && b.round <= run.round ? b.round : run.round;
      const todo = [];
      const queue = (r) => { if (r.status !== 'running' && r.status !== 'pending' && !todo.includes(r)) { r.status = 'pending'; todo.push(r); } };
      for (const id of Array.isArray(b.ids) ? b.ids : []) { // retry existing results
        const r = run.results.find((x) => x.id === id);
        if (r) queue(r);
      }
      for (const model of new Set(Array.isArray(b.models) ? b.models : [])) { // add models to a round
        if (typeof model !== 'string') continue;
        let r = run.results.find((x) => x.model === model && x.round === round);
        if (!r) { r = newResult(model, round); r.status = 'error'; run.results.push(r); }
        queue(r);
      }
      if (todo.length) generateAll(run, todo);
      return send(res, 200, run);
    }
    if ((m = p.match(/^\/api\/runs\/([\w.-]+)\/feedback$/)) && req.method === 'POST') {
      const run = runs.get(m[1]);
      const b = await readJson(req);
      const r = run?.results.find((x) => x.id === b.id);
      if (!r) return send(res, 404, { error: 'Not found' });
      applyFeedback(r, b);
      await save(run);
      return send(res, 200, { ok: true });
    }
    // Submit the owner's critique of a round: every rating and comment so far becomes the brief for a new round.
    if ((m = p.match(/^\/api\/runs\/([\w.-]+)\/critique$/)) && req.method === 'POST') {
      const run = runs.get(m[1]);
      if (!run) return send(res, 404, { error: 'Run not found' });
      if (!KEY()) return send(res, 400, { error: 'OPENROUTER_API_KEY is not set. Add it to .env and restart.' });
      if (run.status === 'researching' || run.status === 'generating') return send(res, 400, { error: 'Wait for the current designs to finish first.' });
      if (!fs.existsSync(path.join(run.dir, 'prompt.md'))) return send(res, 400, { error: 'This run has no saved research to reuse.' });
      const b = await readJson(req);
      for (const f of Array.isArray(b.feedback) ? b.feedback : []) {
        const r = run.results.find((x) => x.id === f?.id);
        if (r) applyFeedback(r, f);
      }
      const basis = Number.isInteger(b.round) && b.round >= 1 && b.round <= run.round ? b.round : run.round;
      const overall = typeof b.overall === 'string' ? b.overall.slice(0, 10000) : '';
      const done = run.results.filter((r) => r.status === 'done');
      if (!overall.trim() && !done.some((r) => r.rating || r.notes?.trim())) return send(res, 400, { error: 'Rate or comment on at least one design, or write an overall comment.' });
      let models = [...new Set(Array.isArray(b.models) ? b.models.filter((x) => typeof x === 'string') : [])];
      if (!models.length) models = [...new Set(run.results.filter((r) => r.round === basis).map((r) => r.model))];
      await getModels().catch(() => {});
      const round = run.round + 1;
      const { prompt, included } = await buildCritiquePrompt(run, basis, round, overall);
      await fsp.writeFile(path.join(run.dir, `prompt-r${round}.md`), prompt);
      run.rounds.push({ round, basis, overall, included, createdAt: new Date().toISOString() });
      run.round = round;
      const todo = models.map((model) => newResult(model, round));
      run.results.push(...todo);
      generateAll(run, todo);
      return send(res, 200, run);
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
