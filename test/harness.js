// Runs the Apps Script code in Node with in-memory mocks of SpreadsheetApp, UrlFetchApp, etc.
// Usage: node test/harness.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const DIR = path.join(__dirname, '..', 'apps-script');
const sheets = {};
function makeSheet(name) {
  const data = [];
  const api = {
    _name: name, _data: data,
    getLastRow: () => data.length,
    deleteRow: (r) => { data.splice(r - 1, 1); },
    setFrozenRows: () => api,
    getRange: (r, c, nr, nc) => {
      if (typeof r === 'string') return { setNumberFormat: () => {} };
      nr = nr || 1; nc = nc || 1;
      const rng = {
        setValues: (vals) => { for (let i = 0; i < nr; i++) { data[r - 1 + i] = data[r - 1 + i] || []; for (let j = 0; j < nc; j++) data[r - 1 + i][c - 1 + j] = vals[i][j]; } return rng; },
        getValues: () => { const out = []; for (let i = 0; i < nr; i++) { const row = data[r - 1 + i] || []; out.push(Array.from({ length: nc }, (_, j) => row[c - 1 + j] === undefined ? '' : row[c - 1 + j])); } return out; },
        setFontWeight: () => rng, setBackground: () => rng, setFontColor: () => rng, setNumberFormat: () => rng,
      };
      return rng;
    },
  };
  return api;
}
const ss = {
  getSheetByName: (n) => sheets[n] || null,
  insertSheet: (n) => (sheets[n] = makeSheet(n)),
  getSheets: () => Object.values(sheets),
  deleteSheet: (s) => delete sheets[s._name],
};

const props = { ADMIN_TOKEN: 'secret' };
const fetchLog = [];
const aiCalls = [];
const triggers = [{ id: 1 }, { id: 2 }, { id: 3 }];
let lastReq = null;
const pages = {};

function UrlFetch(url, opts) {
  fetchLog.push(url);
  if (/chat\/completions|openrouter|api\.meta\.ai/.test(url)) { aiCalls.push(url); return resp(500, 'no AI allowed'); }
  for (const k in pages) if (url.indexOf(k) >= 0) return resp(200, pages[k]);
  return resp(404, 'nope');
}
function resp(code, txt) { return { getResponseCode: () => code, getContentText: () => txt }; }

const ctx = {
  console,
  SpreadsheetApp: { openById: () => ss },
  PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => (k in props ? props[k] : null) }) },
  Utilities: {
    // "Today" is frozen at 2026-11-30 (Manila) so date-based tests are stable.
    formatDate: (d, tz, fmt) => (fmt === 'yyyy' ? '2026' : fmt === 'yyyy-MM-dd' ? '2026-11-30' : '2026-11-30 07:40:00'),
    sleep: () => {},
  },
  UrlFetchApp: { fetch: UrlFetch },
  LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) },
  ContentService: { createTextOutput: (s) => ({ setMimeType: () => ({ text: s }) }), MimeType: { JSON: 'json' } },
  ScriptApp: { getProjectTriggers: () => triggers, deleteTrigger: (t) => { triggers.splice(triggers.indexOf(t), 1); } },
};
vm.createContext(ctx);
for (const f of ['Config.gs', 'Seed.gs', 'Algo.gs', 'Fetch.gs', 'Pipeline.gs', 'Api.gs']) {
  vm.runInContext(fs.readFileSync(path.join(DIR, f), 'utf8'), ctx, { filename: f });
}
const run = (code) => vm.runInContext(code, ctx);
const assert = (cond, msg) => { if (!cond) { console.error('FAIL:', msg); process.exitCode = 1; } else console.log('ok  -', msg); };


const sk = (a) => a.slice().sort((x, y) => x - y).join(',');
const drawsOf = (code) => sheets.Draws._data.slice(1).filter((r) => r[0] === code).map((r) => ({ d: r[1], n: r.slice(2, 8).map(Number) })).sort((a, b) => (a.d < b.d ? -1 : 1));
const pendMain = (code) => sheets.Projections._data.find((x) => x[1] === code && x[16] === 'PENDING' && x[4] !== 'LAG');
const algoRow = (code) => sheets.Algo._data.find((x) => x[0] === code);

// Independent scorer (plain JS, written from the formula, not from Algo.gs)
function plainPick(code, max, s) {
  const D = drawsOf(code).map((x) => x.n), t = D.length;
  const hits = Array(max + 1).fill(0), first = Array(max + 1).fill(0), last = Array(max + 1).fill(0), rec = Array(max + 1).fill(0);
  D.forEach((d, i) => d.forEach((n) => { hits[n]++; if (!first[n]) first[n] = i + 1; last[n] = i + 1; if (i >= t - s.window) rec[n]++; }));
  const maxH = Math.max(...hits), maxR = Math.max(1, ...rec);
  const skip = new Set(D.slice(Math.max(0, t - (s.excludeLast || 0))).flat());
  const sc = [];
  for (let n = 1; n <= max; n++) {
    if (skip.has(n)) continue;
    const gap = hits[n] ? t - last[n] : t, avg = hits[n] > 1 ? (last[n] - first[n]) / (hits[n] - 1) : t;
    sc.push({ n, s: s.wFrequency * hits[n] / maxH + s.wOverdue * Math.min(gap / Math.max(avg, 1), s.cap) / s.cap + s.wRecent * rec[n] / maxR + n * 1e-9 });
  }
  return sc.sort((a, b) => b.s - a.s).slice(0, 6).map((x) => x.n);
}

// ---------- 1. setup ----------
const rep = run('setup()');
assert(sheets.Draws._data.length === 703 && sheets.Algo._data.length === 6 && !sheets.Muse, 'setup: 702 draws, 5 Algo rows');
['658', '655', '649', '645', '642'].forEach((code) => {
  const p = pendMain(code), w = JSON.parse(p[13]);
  assert(w.mode === 'manual' && w._row === undefined && w.warnings === undefined && p[5] === 'algorithm' && /Algo sheet/.test(p[14]), code + ' first projection from Algo sheet settings');
});

// ---------- 2. parsers still work (no AI fallback) ----------
const gma = '<h2>Lotto results for December 3, 2026</h2><h3>Lotto 6/42</h3><div><span>05</span><span>11</span><span>19</span><span>27</span><span>33</span><span>40</span></div><p>P 15,500,000.00</p>' +
  '<h2>Lotto results for December 2, 2026</h2><h3>Mega Lotto 6/45</h3><div>07 14 21 28 35 42</div><p>P 22,000,000.00</p>';
const g42 = run("parseNews_(htmlToText_(" + JSON.stringify(gma) + "), GAMES['642'], 'gma')");
assert(g42.length === 1 && g42[0].date === '2026-12-03' && g42[0].nums.join() === '5,11,19,27,33,40', 'GMA parser');
pages['6-45-lotto/history'] = '<p>layout changed</p>';
const fr = run("fetchResults_(GAMES['645'], {}, '2026-11-25')");
assert(fr.notes.some((n) => /lottoresulta.com: 0 row/.test(n)) && aiCalls.length === 0, 'broken page → 0 rows, no AI fallback');

// ---------- 3. pipeline uses exactly the Algo sheet settings ----------
// user types settings in many formats
const r42 = algoRow('642');
r42[1] = '50%'; r42[2] = 0.2; r42[3] = '30'; r42[4] = '15'; r42[5] = 2.5; r42[9] = 0;
const s42 = { wFrequency: 0.5, wOverdue: 0.2, wRecent: 0.3, window: 15, cap: 2.5, excludeLast: 0 };
pages['gmanetwork.com/news/lotto/'] = gma;
const res = run("runPipeline({game:'642'})").results[0];
const p42 = pendMain('642');
assert(res.newDraws.join() === '2026-12-03' && /new result/.test(res.projection.reason), '6/42: new draw fetched → recomputed');
assert(p42.slice(6, 12).map(Number).join() === plainPick('642', 42, s42).join() && p42[2] === '2026-12-05',
  '6/42 projection = independent calc with typed settings (50% / 0.2 / "30" / window 15 / cap 2.5): ' + p42.slice(6, 12).join('-'));
assert(/frequency 50% · overdue 20% · recent 30% · window 15 · cap 2.5 · no skipping/.test(p42[14]), 'projection explains the settings used');
assert(r42[1] === '50%' && r42[7] !== 'muse-spark-1.3', 'pipeline never overwrites your Algo row');

// ---------- 4. change detection ----------
const before = sheets.Log._data.length;
const none = run("runPipeline({game:'642'})").results[0];
assert(none.newDraws.length === 0 && none.projection === null, 'no new draws, same settings → nothing recomputed');
r42[2] = 0.6; r42[1] = 0.2; r42[3] = 0.2;            // user edits weights
const ch = run("runPipeline({game:'642'})").results[0];
assert(ch.projection && ch.projection.reason === 'Algo settings changed' &&
  pendMain('642').slice(6, 12).map(Number).join() === plainPick('642', 42, { wFrequency: 0.2, wOverdue: 0.6, wRecent: 0.2, window: 15, cap: 2.5, excludeLast: 0 }).join(),
  'edited settings → recomputed without new draws');
const d42 = JSON.parse(run("doGet({parameter:{action:'dashboard'}})").text).games.find((g) => g.code === '642');
assert(d42.settingsChanged === false, 'dashboard: settings in sync after run');
r42[4] = 30;
const d42b = JSON.parse(run("doGet({parameter:{action:'dashboard'}})").text).games.find((g) => g.code === '642');
assert(d42b.settingsChanged === true, 'dashboard: flags settings edited but not yet run');
r42[4] = 15;
const f = run("runPipeline({game:'642', force:true})").results[0];
assert(f.projection && f.projection.reason === 'manual recompute', 'force → manual recompute');

// ---------- 5. ExcludeLast and invalid values ----------
const r58 = algoRow('658');
r58[9] = 2;
run("runPipeline({game:'658'})");
const D58 = drawsOf('658'), last2 = D58.slice(-2).flatMap((x) => x.n);
const p58 = pendMain('658').slice(6, 12).map(Number);
assert(p58.every((n) => last2.indexOf(n) < 0) && p58.join() === plainPick('658', 58, { wFrequency: Number(r58[1]), wOverdue: Number(r58[2]), wRecent: Number(r58[3]), window: Number(r58[4]), cap: Number(r58[5]), excludeLast: 2 }).join(),
  'ExcludeLast 2 respected');
r58[1] = 'abc'; r58[2] = ''; r58[3] = -1; r58[5] = 0;
const bad = run("runPipeline({game:'658', force:true})").results[0];
const warnDash = JSON.parse(run("doGet({parameter:{action:'dashboard'}})").text).games.find((g) => g.code === '658');
assert(warnDash.settingsWarnings.length === 2, 'dashboard shows the warnings for invalid values');
assert(bad.projection.warnings.length === 2 && /defaults/.test(pendMain('658')[14]) && pendMain('658')[14].indexOf('⚠') >= 0, 'invalid weights/cap → defaults + warning on the projection');
r58[1] = 1; r58[2] = 0; r58[3] = 0; r58[5] = 3; r58[9] = 0;
run("runPipeline({game:'658'})");
const D = drawsOf('658'), cnt = Array(59).fill(0); D.forEach((x) => x.n.forEach((n) => cnt[n]++));
const freq = Array.from({ length: 58 }, (_, i) => i + 1).sort((a, b) => cnt[b] - cnt[a] || b - a).slice(0, 6);
assert(pendMain('658').slice(6, 12).map(Number).join() === freq.join(), 'typing 1 / 0 / 0 with ExcludeLast 0 reproduces the Frequency model: ' + freq.join('-'));

// ---------- 6. #2–#4, scoring, WinnerAlgo, dashboard ----------
const lag = sheets.Projections._data.filter((x) => x[1] === '642' && x[16] === 'PENDING' && x[4] === 'LAG');
assert(lag.length === 3 && lag.every((x) => x[2] === pendMain('642')[2]), '#2–#4 remade for the same draw');
const pk = pendMain('642').slice(6, 12).map(Number);
const fillers = Array.from({ length: 42 }, (_, i) => i + 1).filter((n) => pk.indexOf(n) < 0).slice(0, 2);
pages['gmanetwork.com/news/lotto/'] = '<h2>Lotto results for December 5, 2026</h2><h3>Lotto 6/42</h3><div>' + pk.slice(0, 4).concat(fillers).map((n) => (n < 10 ? '0' : '') + n).join(' ') + '</div>';
const sc = run("runPipeline({game:'642'})").results[0];
const ev = sc.evaluated.find((e) => e.source !== 'LAG');
assert(sc.newDraws.join() === '2026-12-05' && ev.matched === 4 && sc.evaluated.length === 4, 'Dec 5: projection scored 4/6, #2–#4 scored too');
const evRow = sheets.Projections._data.find((x) => x[0] === 'P-642-2026-12-05');
assert(evRow[16] === 'EVALUATED' && Math.abs(evRow[20] - 66.67) < 0.01, '% matched stored (66.67%)');
assert(sheets.WinnerAlgo._data.some((x) => x[0] === '642' && x[1] === '2026-12-05'), 'WinnerAlgo updated for the new draw');
const dash = JSON.parse(run("doGet({parameter:{action:'dashboard'}})").text);
const g42d = dash.games.find((g) => g.code === '642');
assert(dash.ok && dash.games.length === 5 && dash.muse === undefined && g42d.lastEvaluated.forDate === '2026-12-05' && g42d.next.weights.mode === 'manual' && g42d.nextLag.length === 3,
  'dashboard: 5 games, last result 4/6, next projection from your settings, no Muse fields');
const health = JSON.parse(run("doGet({parameter:{action:'health'}})").text);
assert(health.ok && health.muse === undefined, 'health without Muse');

// ---------- 7. no automatic runs, admin token, no AI ----------
assert(/3 trigger\(s\) removed/.test(run('removeTriggers()')) && triggers.length === 0, 'removeTriggers deletes old nightly triggers');
triggers.push({ id: 9 }); run('scheduledRun()');
assert(triggers.length === 0, 'an old trigger firing scheduledRun just removes itself');
const badTok = JSON.parse(run("doPost({postData:{contents:JSON.stringify({action:'run',token:'x'})}})").text);
const okTok = JSON.parse(run("doPost({postData:{contents:JSON.stringify({action:'run',token:'secret',game:'649'})}})").text);
assert(!badTok.ok && okTok.ok, 'run needs ADMIN_TOKEN');
assert(aiCalls.length === 0, 'no AI endpoint was called during the whole test');
fs.writeFileSync(path.join(__dirname, 'sample-dashboard.json'), JSON.stringify(dash, null, 1));
