// Crawls a website and produces a markdown "site brief" that is handed to every model.
// Zero dependencies: regex-based extraction is rough but good enough for a design brief.

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 Redesigner/1.0';

const MAX_PAGES = 7; // internal pages fetched in addition to the homepage
const HOME_CHARS = 12000;
const PAGE_CHARS = 5000;

async function get(url, { max = 2_000_000, timeout = 15000, accept = 'text/html,*/*' } = {}) {
  const res = await fetch(url, {
    headers: { 'user-agent': UA, accept },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  const text = (await res.text()).slice(0, max);
  return { url: res.url, text, type: res.headers.get('content-type') || '' };
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', copy: '©', reg: '®', trade: '™', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };
function decode(s) {
  return s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(n); } catch { return ' '; }
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

function attr(tag, name) {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? decode(m[1] ?? m[2] ?? m[3] ?? '').trim() : '';
}

function stripNoise(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1>/gi, ' ');
}

function toText(html) {
  let s = stripNoise(html.replace(/<head\b[\s\S]*?<\/head>/i, ''));
  s = s
    .replace(/<h([1-6])\b[^>]*>/gi, (m, n) => '\n\n' + '#'.repeat(+n) + ' ')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<(br|\/p|\/div|\/section|\/article|\/header|\/footer|\/h[1-6]|\/li|\/tr|\/ul|\/ol|\/nav|\/main|\/blockquote)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decode(s)
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function inlineText(html) {
  return decode(stripNoise(html).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function abs(href, base) {
  try { return new URL(href, base).href; } catch { return ''; }
}

function meta(html) {
  const out = {};
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (title) out.title = inlineText(title[1]);
  const lang = html.match(/<html\b[^>]*>/i);
  if (lang && attr(lang[0], 'lang')) out.lang = attr(lang[0], 'lang');
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const key = (attr(m[0], 'name') || attr(m[0], 'property')).toLowerCase();
    const val = attr(m[0], 'content');
    if (!key || !val) continue;
    if (['description', 'keywords', 'theme-color', 'og:title', 'og:description', 'og:image', 'og:site_name', 'og:type', 'twitter:image'].includes(key)) {
      out[key] = val;
    }
  }
  return out;
}

function links(html, base) {
  const host = new URL(base).host.replace(/^www\./, '');
  const seen = new Set();
  const out = [];
  for (const m of stripNoise(html).matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = attr(m[0], 'href');
    if (!href || /^(#|mailto:|tel:|javascript:)/i.test(href)) continue;
    const url = abs(href, base);
    if (!/^https?:/.test(url)) continue;
    const u = new URL(url);
    u.hash = '';
    const key = u.href.replace(/\/$/, '');
    const text = inlineText(m[1]).slice(0, 80);
    const internal = u.host.replace(/^www\./, '') === host;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ url: u.href, text, internal });
  }
  return out;
}

function images(html, base) {
  const seen = new Set();
  const out = [];
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    let src = attr(tag, 'src');
    if (!src || src.startsWith('data:')) {
      src = attr(tag, 'data-src') || attr(tag, 'data-lazy-src') || (attr(tag, 'srcset') || attr(tag, 'data-srcset')).split(',')[0].trim().split(/\s+/)[0] || '';
    }
    if (!src || src.startsWith('data:')) continue;
    if (attr(tag, 'width') === '1' || attr(tag, 'height') === '1') continue;
    const url = abs(src, base);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const hint = `${src} ${attr(tag, 'alt')} ${attr(tag, 'class')} ${attr(tag, 'id')}`;
    out.push({ url, alt: attr(tag, 'alt'), logo: /logo|brand/i.test(hint), w: attr(tag, 'width'), h: attr(tag, 'height') });
  }
  return out;
}

function icons(html, base) {
  const out = [];
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    if (/icon/i.test(attr(m[0], 'rel')) && attr(m[0], 'href')) out.push(abs(attr(m[0], 'href'), base));
  }
  return [...new Set(out)].filter(Boolean);
}

async function styleInfo(html, base) {
  let css = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join('\n');
  css += '\n' + [...html.matchAll(/\sstyle\s*=\s*"([^"]*)"/gi)].map((m) => m[1]).join(';\n');
  const sheets = [];
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    if (/stylesheet/i.test(attr(m[0], 'rel')) && attr(m[0], 'href')) sheets.push(abs(attr(m[0], 'href'), base));
  }
  const fetched = await Promise.allSettled(
    [...new Set(sheets)].filter(Boolean).slice(0, 5).map((u) => get(u, { max: 600_000, timeout: 10000, accept: 'text/css,*/*' }))
  );
  for (const f of fetched) if (f.status === 'fulfilled') css += '\n' + f.value.text;

  const count = (map, k) => map.set(k, (map.get(k) || 0) + 1);
  const colors = new Map();
  for (const m of css.matchAll(/#([0-9a-f]{6}|[0-9a-f]{3})\b(?![0-9a-f])/gi)) {
    let h = m[1].toLowerCase();
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    count(colors, '#' + h);
  }
  for (const m of css.matchAll(/rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})/gi)) {
    count(colors, '#' + [m[1], m[2], m[3]].map((n) => Math.min(255, +n).toString(16).padStart(2, '0')).join(''));
  }
  const fonts = new Map();
  for (const m of css.matchAll(/font-family\s*:\s*([^;}{!]+)/gi)) {
    const f = m[1].trim().replace(/\s+/g, ' ');
    if (f && !/^(inherit|initial|unset|var\()/i.test(f) && f.length < 120) count(fonts, f);
  }
  const vars = [];
  const seenVar = new Set();
  for (const m of css.matchAll(/(--[\w-]+)\s*:\s*(#[0-9a-f]{3,8}|rgba?\([^)]*\)|hsla?\([^)]*\)|oklch\([^)]*\))/gi)) {
    if (seenVar.has(m[1])) continue;
    seenVar.add(m[1]);
    vars.push(`${m[1]}: ${m[2]}`);
  }
  const top = (map, n) => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
  return { colors: top(colors, 14), fonts: top(fonts, 6), vars: vars.slice(0, 30) };
}

function scoreLink(l) {
  const s = (new URL(l.url).pathname + ' ' + l.text).toLowerCase();
  if (/\.(pdf|jpe?g|png|gif|webp|svg|zip|mp4|xml|css|js)(\?|$)/.test(l.url)) return -100;
  let score = 0;
  if (/about|company|story|mission|team/.test(s)) score += 10;
  if (/pricing|plans/.test(s)) score += 10;
  if (/feature|product|service|solution|how-it-works|what-we-do/.test(s)) score += 9;
  if (/work|portfolio|case|customer|client|project|testimonial/.test(s)) score += 7;
  if (/contact|faq|menu|shop|store|book/.test(s)) score += 5;
  if (/blog|news|docs|resources/.test(s)) score += 2;
  if (/login|log-in|signin|sign-in|signup|sign-up|register|cart|checkout|account|privacy|terms|legal|cookie|policy/.test(s)) score -= 20;
  score -= new URL(l.url).pathname.split('/').filter(Boolean).length * 2; // prefer top-level pages
  if (new URL(l.url).search) score -= 3;
  return score;
}

async function research(inputUrl, log = () => {}) {
  let url = inputUrl.trim();
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  new URL(url); // throws on garbage

  log('Fetching homepage');
  const home = await get(url);
  const base = home.url;
  const html = home.text;

  const m = meta(html);
  const allLinks = links(html, base);
  const imgs = images(html, base);
  const homeText = toText(html);

  const homeKey = base.replace(/[#?].*$/, '').replace(/\/$/, '');
  const candidates = allLinks
    .filter((l) => l.internal && l.url.replace(/[#?].*$/, '').replace(/\/$/, '') !== homeKey)
    .map((l, i) => ({ ...l, score: scoreLink(l) - i * 0.05 })) // earlier links (nav) win ties
    .filter((l) => l.score > -50)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_PAGES);

  log(`Reading ${candidates.length} internal pages and stylesheets`);
  const [style, ...pages] = await Promise.all([
    styleInfo(html, base).catch(() => ({ colors: [], fonts: [], vars: [] })),
    ...candidates.map(async (l) => {
      try {
        const p = await get(l.url);
        if (!/html/i.test(p.type)) return null;
        return { url: p.url, title: meta(p.text).title || l.text, text: toText(p.text) };
      } catch {
        return null;
      }
    }),
  ]);
  const okPages = pages.filter((p) => p && p.text.length > 80);

  const out = [];
  out.push(`# Site brief: ${base}`);
  out.push('## Identity');
  for (const [k, v] of Object.entries(m)) out.push(`- ${k}: ${v}`);
  const ic = icons(html, base);
  if (ic.length) out.push(`- favicon: ${ic[0]}`);

  out.push('\n## Current visual identity (from the live CSS)');
  if (style.colors.length) out.push('Most used colours (colour × occurrences): ' + style.colors.map(([c, n]) => `${c} ×${n}`).join(', '));
  if (style.vars.length) out.push('CSS colour variables:\n' + style.vars.map((v) => `- ${v}`).join('\n'));
  if (style.fonts.length) out.push('Font stacks:\n' + style.fonts.map(([f, n]) => `- ${f} (×${n})`).join('\n'));
  if (!style.colors.length && !style.fonts.length) out.push('(No stylesheet information could be extracted.)');

  out.push('\n## Links on the homepage (text → URL, in page order; the first ones are usually the main navigation)');
  for (const l of allLinks.slice(0, 60)) out.push(`- ${l.text || '(no text)'} → ${l.url}${l.internal ? '' : ' (external)'}`);

  out.push('\n## Images on the homepage (real URLs you may hotlink)');
  if (!imgs.length) out.push('(none found)');
  for (const i of imgs.slice(0, 40)) {
    out.push(`- ${i.url}${i.logo ? ' [LOGO]' : ''}${i.alt ? ` — alt: "${i.alt}"` : ''}${i.w && i.h ? ` (${i.w}×${i.h})` : ''}`);
  }

  out.push('\n## Homepage content (current front page, top to bottom)');
  out.push(homeText.slice(0, HOME_CHARS) || '(no text content found)');

  for (const p of okPages) {
    out.push(`\n## Page: ${p.title} — ${p.url}`);
    out.push(p.text.slice(0, PAGE_CHARS));
  }

  let warning = null;
  if (homeText.length < 300) {
    warning = 'Very little text was found on the homepage. The site is probably rendered with JavaScript, so the models will have little real content to work with.';
    out.push(`\n> Note: ${warning}`);
  }

  const brief = out.join('\n');
  return {
    url: base,
    title: m.title || m['og:site_name'] || new URL(base).host,
    brief,
    stats: { pages: 1 + okPages.length, images: imgs.length, chars: brief.length },
    warning,
  };
}

module.exports = { research };
