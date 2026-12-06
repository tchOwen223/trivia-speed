// Trivia speed bot: watches a Mentimeter-style quiz page, races every model you have a key for,
// and clicks the first answer that matches an option.
// Usage: ./start.sh "<menti code or link>" "<team name>"   |   ./start.sh --mock   |   ./start.sh --selftest
// Keys (any mix): ./set-key.sh gemini   ./set-key.sh groq   ./set-key.sh openrouter
// Options: --headless (no window), --debug (log every screen); BROWSER_CHANNEL=chromium to use Playwright's own browser.
import { chromium } from 'playwright';
import { fetch as ufetch, Agent } from 'undici';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flags = new Set(argv.filter(a => a.startsWith('--')));
const [URL_, TEAM = 'Quiz Bot'] = argv.filter(a => !a.startsWith('--'));
const MOCK = flags.has('--mock');
const DEBUG = flags.has('--debug');
const now = () => Date.now();
const log = (...a) => console.log(new Date().toTimeString().slice(0, 8), ...a);
// Kept-alive HTTP/2 connections, so no handshake per question.
const agent = new Agent({ allowH2: true, keepAliveTimeout: 600_000, keepAliveMaxTimeout: 600_000, connections: 2 });

const GBASE = 'https://generativelanguage.googleapis.com/v1beta/models/';
const GEMINI = (process.env.TRIVIA_GEMINI || 'gemini-3.5-flash-lite,gemini-3.1-flash-lite')
  .split(',').map(id => ({ id: id.trim(), enumOk: true, thinkOk: true }));
const GEMINI_SPARE = ['gemini-flash-lite-latest', 'gemini-2.5-flash-lite'];
const JEV_URL = 'https://openrouter.ai/api/alpha/decisions';
const JEV_MODELS = ['~typesafe/jev-latest', 'typesafe/jev-1.14', 'typesafe/jev-1.13'];
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODEL = process.env.TRIVIA_GROQ || 'openai/gpt-oss-120b';
const JEV_SURE = 0.6;   // a Jev pick below this waits up to 350 ms for another model

// Buttons that are never quiz answers (the original bot clicked some of these).
const SKIP = /^(submit|send|join|join quiz|continue|next|back|ok|okay|close|cancel|menu|skip|recent|top|new question|ask a question|ask question|see results|show results|show more|like|vote|done|start|got it|share|settings|help|language|log in|sign up|open q&a|q&a|enter your name|join quiz)$/i;

function getKey(name) {
  const env = process.env[name.toUpperCase() + '_API_KEY'];
  if (env) return env.trim();
  // macOS Keychain (saved by ./set-key.sh); elsewhere use GEMINI_API_KEY / GROQ_API_KEY / OPENROUTER_API_KEY
  try { return execFileSync('security', ['find-generic-password', '-s', 'trivia-speed-' + name, '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { return ''; }
}
const KEYS = MOCK ? {} : { gemini: getKey('gemini'), groq: getKey('groq'), openrouter: getKey('openrouter') };

async function post(url, key, body, ms = 5000) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
  try {
    const auth = url.startsWith(GBASE) ? { 'x-goog-api-key': key } : { authorization: 'Bearer ' + key };
    const r = await ufetch(url, { method: 'POST', signal: ctl.signal, dispatcher: agent,
      headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify(body) });
    if (!r.ok) { const e = new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 200)}`); e.status = r.status; throw e; }
    return await r.json();
  } finally { clearTimeout(t); }
}

// ---- Gemini (free key) ----
async function askGemini(m, prompt, opts) {
  for (let tries = 0; tries < 5; tries++) {
    const gen = { temperature: 0, maxOutputTokens: 128 };
    if (m.thinkOk) gen.thinkingConfig = { thinkingLevel: 'minimal' };
    if (opts && m.enumOk) Object.assign(gen, { responseMimeType: 'text/x.enum', responseSchema: { type: 'STRING', enum: opts } });
    try {
      const j = await post(GBASE + m.id + ':generateContent', KEYS.gemini, { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: gen });
      return (j.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('').trim();
    } catch (e) {
      if (e.status === 400 && m.thinkOk) { m.thinkOk = false; continue; }          // no thinking setting on this model
      if (e.status === 400 && opts && m.enumOk) { m.enumOk = false; continue; }    // no exact-option mode
      if (e.status === 404 && GEMINI_SPARE.length) { const s = GEMINI_SPARE.shift(); log(`${m.id} not found, using ${s}`); Object.assign(m, { id: s, thinkOk: true, enumOk: true }); continue; }
      throw e;
    }
  }
  throw new Error(m.id + ' gave up');
}

// ---- Jev via OpenRouter (typed choice, returns a confidence) ----
let jevIdx = 0;
async function askJev(q, opts) {
  for (;;) {
    try {
      const j = await post(JEV_URL, KEYS.openrouter, {
        model: JEV_MODELS[jevIdx], state: { question: q },
        questions: { answer: { type: 'choice', instructions: `Trivia question: ${q} Which option is the correct answer?`, criteria: Object.fromEntries(opts.map(o => [o, null])) } },
      });
      const a = j.answers?.answer;
      if (!a || a.type !== 'choice' || !a.choice) throw new Error('Jev gave no choice');
      return { opt: a.choice, conf: a.confidence };
    } catch (e) { if (e.status === 404 && jevIdx < JEV_MODELS.length - 1) { jevIdx++; continue; } throw e; }
  }
}

// ---- Groq (fast open models; pick the region closest to you in your Groq account) ----
let groqReason = true;
async function askGroq(prompt) {
  for (;;) {
    try {
      const body = { model: GROQ_MODEL, temperature: 0, max_completion_tokens: 512, messages: [{ role: 'user', content: prompt }] };
      if (groqReason) body.reasoning_effort = 'low';
      const j = await post(GROQ_URL, KEYS.groq, body);
      return (j.choices?.[0]?.message?.content || '').trim();
    } catch (e) { if (e.status === 400 && groqReason) { groqReason = false; continue; } throw e; }
  }
}

const optPrompt = (q, o) => `Trivia: ${q}\nOptions:\n${o.join('\n')}\nReply with only the correct option, exactly as written.`;
const RACERS = [];
if (KEYS.gemini && process.env.TRIVIA_NO_GEMINI !== '1') for (const m of GEMINI) RACERS.push({ get name() { return m.id; }, run: (q, o) => askGemini(m, optPrompt(q, o), o).then(t => ({ opt: t })) });
if (KEYS.openrouter) RACERS.push({ name: 'jev', run: askJev });
if (KEYS.groq) RACERS.push({ name: 'groq ' + GROQ_MODEL, run: (q, o) => askGroq(optPrompt(q, o)).then(t => ({ opt: t })) });
if (!MOCK && !RACERS.length) { console.log('No API key found. Run ./set-key.sh gemini (or groq / openrouter) first.'); process.exit(1); }
if (!MOCK) log('Racing:', RACERS.map(r => r.name).join(' + '));

const norm = s => s.toLowerCase().replace(/[\s"'“”‘’.*]+/g, ' ').trim();
function pick(ans, opts) {
  const a = norm(ans || ''); if (!a) return null;
  return opts.find(o => norm(o) === a)
    || opts.filter(o => a.includes(norm(o))).sort((x, y) => y.length - x.length)[0]
    || opts.find(o => norm(o).includes(a)) || null;
}

// ---- Early start: when only the question is on screen, ask for a short answer before the options load ----
const pre = new Map();
function preAsk(q) {
  if (MOCK || pre.has(q) || !(KEYS.groq || KEYS.gemini)) return;
  const prompt = `Trivia question: ${q}\nReply with only the answer, as short as possible.`;
  const p = KEYS.groq ? askGroq(prompt) : askGemini(GEMINI[0], prompt, null);
  p.catch(() => {});
  pre.set(q, { p, src: KEYS.groq ? 'early groq' : 'early ' + GEMINI[0].id });
  if (pre.size > 50) pre.delete(pre.keys().next().value);
}

const MOCK_ANSWERS = {
  'How many UN Sustainable Development Goals are there?': '17',
  'What did the E in UNICEF originally stand for?': 'Emergency',
  'Which year was the UN Refugee Convention adopted?': '1951',
};

// Race every model. First answer that matches an option wins; an unsure Jev pick waits 350 ms for a second opinion.
function ask(q, opts) {
  opts = [...new Set(opts)];
  if (MOCK) return new Promise(r => setTimeout(() => r({ opt: MOCK_ANSWERS[q] || opts[0], model: 'mock' }), 300));
  const list = RACERS.filter(r => !r.dead).map(r => ({ name: r.name, go: () => r.run(q, opts), r }));
  const early = pre.get(q);
  if (early) list.push({ name: early.src, go: () => early.p.then(t => ({ opt: t })) });
  if (!list.length) return Promise.reject(new Error('no working model'));
  return new Promise((resolve, reject) => {
    let done = false, left = list.length, held = null; const errs = [];
    const finish = v => { if (!done) { done = true; resolve(v); } };
    for (const x of list) x.go().then(res => {
      const opt = pick(res.opt, opts);
      if (!opt) throw new Error(`${x.name} no match: ${String(res.opt).slice(0, 40)}`);
      const v = { opt, model: x.name + (res.conf != null ? ' ' + res.conf.toFixed(2) : '') };
      if (res.conf != null && res.conf < JEV_SURE) { if (!held) { held = v; setTimeout(() => finish(held), 350); } return; }
      finish(v);
    }).catch(e => { if (x.r && (e.status === 401 || e.status === 403)) { x.r.dead = true; log(`${x.name}: key refused, dropped`); } errs.push(e.message); })
      .finally(() => { if (--left === 0 && !done) held ? finish(held) : reject(new Error(errs.join(' | '))); });
  });
}

// ---- self test: each model's speed and answers, no browser ----
if (flags.has('--selftest')) {
  const S = [
    ['What is the capital of Australia?', ['Sydney', 'Melbourne', 'Canberra', 'Perth'], 'Canberra'],
    ['How many UN Sustainable Development Goals are there?', ['12', '15', '17', '21'], '17'],
    ['Which planet is known as the Red Planet?', ['Venus', 'Mars', 'Jupiter', 'Mercury'], 'Mars'],
    ['In which year did the Berlin Wall fall?', ['1987', '1989', '1991', '1993'], '1989'],
    ['What is the chemical symbol for gold?', ['Ag', 'Au', 'Gd', 'Go'], 'Au'],
    ['Who painted the Mona Lisa?', ['Michelangelo', 'Raphael', 'Leonardo da Vinci', 'Donatello'], 'Leonardo da Vinci'],
    ['Which UN agency won the Nobel Peace Prize in 1954 and 1981?', ['UNICEF', 'UNHCR', 'WFP', 'WHO'], 'UNHCR'],
    ['How many Fundamental Principles guide the Red Cross and Red Crescent Movement?', ['5', '6', '7', '8'], '7'],
  ];
  const stats = {};
  for (const [q, o, right] of S) {
    const t = now();
    const res = await Promise.allSettled(RACERS.map(async r => { const x = await r.run(q, o); return { name: r.name, ms: now() - t, opt: pick(x.opt, o), conf: x.conf }; }));
    const line = res.map((x, i) => {
      if (x.status === 'rejected') return `${RACERS[i].name}: ERROR ${x.reason.message.slice(0, 80)}`;
      const v = x.value; (stats[v.name] ??= { ms: [], ok: 0 }); stats[v.name].ms.push(v.ms); if (v.opt === right) stats[v.name].ok++;
      return `${v.name} ${v.ms}ms ${v.opt === right ? 'right' : 'WRONG(' + v.opt + ')'}${v.conf != null ? ' ' + v.conf.toFixed(2) : ''}`;
    }).join(' | ');
    log(q.slice(0, 50).padEnd(50), '|', line);
  }
  log('--- summary (first question includes connection setup) ---');
  for (const [n, s] of Object.entries(stats)) { const m = [...s.ms].sort((a, b) => a - b); log(`${n.padEnd(28)} median ${m[m.length >> 1]} ms, fastest ${m[0]} ms, right ${s.ok}/${S.length}`); }
  process.exit(0);
}

// ---- browser watcher ----
const CODE = /^\d{4}\s?\d{4}$/.test(URL_ || '') ? URL_.replace(/\s/g, '') : null; // a Menti code like "5425 9989"
const url = CODE ? 'https://www.menti.com/' : URL_ || (MOCK ? 'file://' + path.join(DIR, 'mock.html') : null);
if (!url) { console.log('Usage: ./start.sh "<menti code or link>" "<team name>"'); process.exit(1); }

if (!MOCK) {
  for (let k = 0; k < 2; k++) {
    const t = now();
    try { const r = await ask('What is the capital of France?', ['Paris', 'Rome', 'Madrid', 'Berlin']); log(`Warm-up ${k + 1}: ${r.model} said ${r.opt} in ${now() - t} ms`); }
    catch (e) { log('Warm-up failed:', e.message); process.exit(1); }
  }
  // Keep connections warm between questions (small metadata requests, no tokens used).
  const pings = [];
  if (KEYS.gemini) pings.push([GBASE + GEMINI[0].id, { 'x-goog-api-key': KEYS.gemini }]);
  if (KEYS.groq) pings.push(['https://api.groq.com/openai/v1/models', { authorization: 'Bearer ' + KEYS.groq }]);
  if (KEYS.openrouter) pings.push(['https://openrouter.ai/api/v1/key', { authorization: 'Bearer ' + KEYS.openrouter }]);
  setInterval(() => { for (const [u, h] of pings) ufetch(u, { dispatcher: agent, headers: h }).then(r => r.arrayBuffer()).catch(() => {}); }, 15000);
}

let page, answeredKey = '', pendingKey = '', joined = false;
// One browser profile per team name (kept in profile-*/, git-ignored), so a re-join keeps the quiz's cookies.
const CHANNEL = process.env.BROWSER_CHANNEL || 'chrome';
const ctx = await chromium.launchPersistentContext(path.join(DIR, MOCK ? 'profile-mock' : 'profile-' + TEAM.toLowerCase().replace(/[^a-z0-9]+/g, '-')), {
  ...(CHANNEL === 'chromium' ? {} : { channel: CHANNEL }), headless: flags.has('--headless'), viewport: null,
  // Stop Chrome slowing timers when the window is behind other windows.
  args: ['--window-size=1100,900', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
});
ctx.on('close', () => process.exit(0));

async function join() {
  joined = true;
  try {
    await page.locator('input[type=text], input:not([type])').first().fill(TEAM, { timeout: 2000 });
    await page.locator('button', { hasText: /join|continue|start|submit|ok/i }).first().click({ timeout: 2000 });
    log('JOINED as', TEAM);
  } catch (e) { joined = false; log('Join failed:', e.message.split('\n')[0]); }
}

// Real mouse click at the option's centre, skipping Playwright's wait checks. Returns false if it can't.
async function fastClick(text, idx) {
  const pt = await page.evaluate(([i, t]) => {
    const root = document.querySelector('main') || document.body;
    let e = root.querySelector(`[data-tb-opt="${i}"]`);
    if (!e || (e.innerText || '').trim() !== t) e = [...root.querySelectorAll('[data-tb-opt]')].find(x => (x.innerText || '').trim() === t);
    if (!e) return null;
    let r = e.getBoundingClientRect();
    if (r.bottom < 0 || r.top > innerHeight) { e.scrollIntoView({ block: 'center' }); r = e.getBoundingClientRect(); }
    const x = r.left + r.width / 2, y = r.top + r.height / 2, hit = document.elementFromPoint(x, y);
    return hit && (hit === e || e.contains(hit) || hit.contains(e)) ? { x, y } : null;
  }, [idx, text]);
  if (!pt) return false;
  await page.mouse.click(pt.x, pt.y);
  return true;
}

async function submitIfShown() {
  for (let k = 0; k < 15; k++) {
    const pt = await page.evaluate(() => {
      const b = [...document.querySelectorAll('button')].find(b => /^\s*submit\s*$/i.test(b.innerText || ''));
      if (!b) return 'none';
      if (b.disabled || b.getAttribute('aria-disabled') === 'true') return 'wait';
      const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    if (pt === 'none') return false;
    if (pt !== 'wait') { await page.mouse.click(pt.x, pt.y); return true; }
    await new Promise(r => setTimeout(r, 20));
  }
  return false;
}

async function onScreen(s) {
  const { q, opts } = s;
  if (DEBUG) log('SCREEN', JSON.stringify({ q, opts, hasInput: s.hasInput, url: page.url(), text: s.text.slice(0, 160) }));
  if (MOCK && /Thanks for joining/.test(s.text)) {
    log('MOCK RESULT\n' + await page.locator('#log').innerText());
    await ctx.close(); return;
  }
  if (s.hasInput && !joined && /name|nickname/i.test(s.text)) return join();
  if (q && opts.length < 2 && q.length >= 12 && /\?\s*$/.test(q)) { preAsk(q); return; }
  if (!q || opts.length < 2 || opts.length > 8) return;
  const key = q + '|' + opts.join('|');
  if (key === answeredKey || key === pendingKey) return;
  pendingKey = key;
  const t0 = s.t;
  let r;
  try { r = await ask(q, opts); } catch (e) { log('ERROR', e.message, '| Q', q); if (pendingKey === key) pendingKey = ''; return; }
  const tModel = now() - t0;
  if (pendingKey !== key) return; // the screen moved on
  answeredKey = key;
  if (!(await fastClick(r.opt, opts.indexOf(r.opt))))
    await page.getByText(r.opt, { exact: true }).first().click({ timeout: 1500 }).catch(e => log('Click failed:', e.message.split('\n')[0]));
  const tClick = now() - t0;
  const sub = await submitIfShown();
  log(`CLICKED ${r.opt} | ${r.model} | answer ${tModel} ms | click ${tClick} ms${sub ? ' | +Submit' : ''} | Q: ${q}`);
}

await ctx.exposeFunction('__tbQ', s => { onScreen(JSON.parse(s)).catch(e => log('ERROR', e.message)); });
await ctx.addInitScript(skipSrc => {
  const SKIP = new RegExp(skipSrc, 'i');
  const init = () => {
    let last = '';
    const fire = () => {
      const root = document.querySelector('main') || document.body;
      if (!root || !window.__tbQ) return;
      const text = root.innerText.trim();
      if (text === last) return; last = text;
      const qe = root.querySelector('h1,h2,h3,legend,[role=heading]');
      const els = [...root.querySelectorAll('button,label,[role=radio],[role=option],[role=checkbox]')]
        .filter(e => !e.closest('header,nav,footer,[role=navigation]') && e.offsetParent !== null);
      const opts = [], seen = new Set();
      for (const e of els) {
        const t = (e.innerText || '').trim();
        if (!t || t.length > 200 || SKIP.test(t) || seen.has(t)) continue;
        seen.add(t); e.setAttribute('data-tb-opt', String(opts.length)); opts.push(t);
      }
      window.__tbQ(JSON.stringify({ t: Date.now(), text: text.slice(0, 2000), q: qe ? qe.innerText.trim() : '', opts,
        hasInput: !!root.querySelector('input[type=text],input:not([type])') }));
    };
    // No debounce: read the screen in the same tick the page changes.
    new MutationObserver(fire).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
    fire();
  };
  document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', init) : init();
}, SKIP.source);

page = ctx.pages()[0] || await ctx.newPage();
await page.goto(url);
if (CODE) {
  await page.locator('input').first().fill(CODE, { timeout: 10000 });
  await page.keyboard.press('Enter');
  log('Entered code', CODE);
}
log('Watching', url, 'as', TEAM, MOCK ? '(mock mode)' : '', '- close the Chrome window or press Ctrl+C to stop');
