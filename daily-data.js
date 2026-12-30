// "Daily Data": three sourced numbers per category. Claude researches them with
// web search once a day (Mountain time); later editions that day reuse them.
// The results are stored inside the published page, so no database is needed.

const SITE_URL = 'https://jakesangster4-svg.github.io/daily_brief/';
const BUDGET_MS = 4 * 60 * 1000; // publish without data rather than run longer
const AT_ONCE = 3;               // categories researched at the same time
const HISTORY_DAYS = 14;         // how long to remember numbers already used
const PER_CATEGORY = 3;

const FOCUS = {
  'AI & Technology': 'compute and data center spending, adoption, chip supply, US vs China',
  'Energy': 'power plant and grid build-out, US vs China and Europe, prices, demand growth, storage',
  'Venture Capital': 'deal value and count, fundraising, exits, valuations, sector shares',
  'Healthcare & Healthcare VC': 'health spending, outcomes, drug pricing, biotech and digital health funding',
  'Politics': 'polling, federal budget and debt, legislation, elections',
  'World News': 'economies, conflicts, trade, migration, population, climate impacts',
};

const DATA_TOOL = {
  name: 'submit_data',
  description: 'Submit the data points found for this category.',
  strict: true,
  input_schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      dataPoints: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            figure: { type: 'string', description: 'The headline number, short. e.g. "429 GW vs 50 GW"' },
            text: { type: 'string', description: 'One or two plain sentences saying what it means and why it matters.' },
            period: { type: 'string', description: 'Year or period the figure covers. e.g. "2025"' },
            sourceName: { type: 'string', description: 'Publisher, e.g. "EIA"' },
            sourceUrl: { type: 'string', description: 'Copied exactly from the search result or story the figure came from.' }
          },
          required: ['figure', 'text', 'period', 'sourceName', 'sourceUrl']
        }
      }
    },
    required: ['dataPoints']
  }
};

const mountainDate = (date) => date.toLocaleDateString('en-CA', { timeZone: 'America/Denver' });

function normalizeUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
    url.hash = '';
    return url.href.replace(/\/$/, '');
  } catch (e) {
    return '';
  }
}

function readState(html) {
  try {
    const match = String(html).match(/<script type="application\/json" id="daily-data">([\s\S]*?)<\/script>/);
    return JSON.parse(match[1]) || {};
  } catch (e) {
    return {};
  }
}

async function loadPublishedState() {
  try {
    const res = await fetch(SITE_URL + '?_=' + Date.now(), { signal: AbortSignal.timeout(15000) });
    return readState(await res.text());
  } catch (e) {
    return {};
  }
}

// Keep only points whose link really appeared in the search results or the
// feeds, so a made-up web address can never reach the page.
function pickPoints(points, knownUrls) {
  return (points || [])
    .filter(p => p && p.figure && p.text && knownUrls.has(normalizeUrl(p.sourceUrl)))
    .slice(0, 5)
    .map(p => ({ figure: p.figure, text: p.text, period: p.period, sourceName: p.sourceName, url: p.sourceUrl }));
}

async function research(category, items, recent, deps, today) {
  const stories = items.slice(0, 25).map(i => '- ' + i.title + ' (' + i.link + ')').join('\n');
  const prompt = [
    'Today is ' + today + '. Find data points for the "Daily Data" box in the "' + category + '" section of a daily news briefing read by a busy professional.',
    'Search the web for numbers that make a reader stop: a comparison (for example how far the US trails China in building energy infrastructure), a trend over time, a market size, or a surprising share. Good territory for this section: ' + (FOCUS[category] || category) + '.',
    'Connect them to today\'s news where you can:\n' + stories,
    'Rules:\n- Every figure must come from a page you found by searching, or be stated in one of the story titles above. Never supply a number from memory and never estimate one.\n- Prefer original sources (government agencies, international bodies, research firms) over news rewrites.\n- Give the year or period each figure covers, and prefer the most recent.\n- Cover a different topic with each data point.\n- Leave out any number you only saw in a headline or could not confirm on a page. Write plain facts, with no notes about your research.' +
      (recent.length ? '\n- These were used in recent days, so find different ones:\n' + recent.map(r => '  - ' + r).join('\n') : ''),
    'Then call the submit_data tool with 5 data points, strongest first.'
  ].join('\n\n');

  const messages = [{ role: 'user', content: prompt }];
  const knownUrls = new Set(items.map(i => normalizeUrl(i.link)).filter(Boolean));
  const usage = { input: 0, output: 0, searches: 0 };

  for (let step = 1; step <= 4; step++) {
    const data = await deps.callClaude({
      model: deps.model,
      max_tokens: 16000,
      output_config: { effort: 'low' },
      tools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: 2, allowed_callers: ['direct'] }, DATA_TOOL],
      tool_choice: { type: 'auto' },
      messages
    }, 3);

    const u = data.usage || {};
    usage.input += u.input_tokens || 0;
    usage.output += u.output_tokens || 0;
    usage.searches += (u.server_tool_use && u.server_tool_use.web_search_requests) || 0;

    const content = data.content || [];
    content.forEach(block => {
      if (block.type === 'web_search_tool_result' && Array.isArray(block.content)) {
        block.content.forEach(r => knownUrls.add(normalizeUrl(r.url)));
      }
    });

    const call = content.find(c => c.type === 'tool_use' && c.name === 'submit_data');
    if (call && data.stop_reason === 'tool_use') {
      knownUrls.delete('');
      return { points: pickPoints(call.input.dataPoints, knownUrls), usage };
    }

    if (data.stop_reason === 'pause_turn') {
      messages.push({ role: 'assistant', content });
    } else if (data.stop_reason === 'end_turn') {
      messages.push({ role: 'assistant', content });
      messages.push({ role: 'user', content: 'Now call submit_data with what you found.' });
    } else {
      throw new Error('stop_reason=' + data.stop_reason);
    }
  }
  throw new Error('no data after 4 steps');
}

const EDITOR_TOOL = {
  name: 'choose_data',
  description: 'The chosen data points with their rewritten text.',
  strict: true,
  input_schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      picks: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', description: 'The candidate id, copied exactly.' },
            text: { type: 'string', description: 'One or two witty sentences about this number.' }
          },
          required: ['id', 'text']
        }
      }
    },
    required: ['picks']
  }
};

const numbersIn = (s) => String(s).match(/\d+(?:[.,]\d+)*/g) || [];

// A rewrite may only use numbers the researched data point already had.
function addsNoNumbers(rewrite, point) {
  const known = new Set(numbersIn([point.figure, point.text, point.period].join(' ')));
  return numbersIn(rewrite).every(n => known.has(n));
}

// One call to the writer for all new categories. If it fails, the
// researcher's own top three are shown instead.
async function edit(found, deps) {
  const candidates = new Map();
  Object.keys(found).forEach(category => found[category].forEach((p, i) => candidates.set(category + ' #' + (i + 1), { category, point: p })));
  const chosen = {};
  let usage = {};
  try {
    const list = Array.from(candidates, ([id, c]) => 'id: ' + id + '\nnumber: ' + c.point.figure + ' (' + c.point.period + ')\nfacts: ' + c.point.text).join('\n\n');
    const data = await deps.callClaude({
      model: deps.editorModel,
      max_tokens: 16000,
      output_config: { effort: 'low' },
      fallbacks: 'default',
      tools: [EDITOR_TOOL],
      tool_choice: { type: 'auto' },
      messages: [{ role: 'user', content: 'You write the "Daily Data" boxes for a witty daily briefing read by busy professionals. For EACH category below, pick the ' + PER_CATEGORY + ' most surprising or useful candidates and rewrite each one\'s text in one or two sentences: dry, candid wit like a sharp columnist, never goofy. Keep every fact exactly as given. Do not add any number, comparison or claim that is not in that candidate. Readers see your text as-is, so never mention the research, the candidates, or whether something was verified. Skip a weak or unverified candidate (for example a number taken only from a headline) when a stronger one is available.\n\n' + list + '\n\nDeliver your picks by calling the choose_data tool exactly once.' }]
    }, 2);
    usage = data.usage || {};
    const call = (data.content || []).find(c => c.type === 'tool_use' && c.name === 'choose_data');
    if (!call || data.stop_reason !== 'tool_use') throw new Error('stop_reason=' + data.stop_reason);
    call.input.picks.forEach(pick => {
      const c = candidates.get(pick.id);
      if (!c) return;
      candidates.delete(pick.id);
      const list = chosen[c.category] || (chosen[c.category] = []);
      if (list.length < PER_CATEGORY) list.push(addsNoNumbers(pick.text, c.point) ? { ...c.point, text: pick.text } : c.point);
    });
  } catch (err) {
    console.log('  Daily Data editor error: ' + err.message);
  }
  Object.keys(found).forEach(category => {
    const list = chosen[category] || (chosen[category] = []);
    found[category].forEach(p => {
      if (list.length < PER_CATEGORY && !list.some(x => x.url === p.url && x.figure === p.figure)) list.push(p);
    });
  });
  return { chosen, usage };
}

// categories: [{ category, items }]. Never throws: a category that fails is left
// empty, shown without a data box, and retried by the next edition.
async function getDailyData(categories, deps) {
  const today = mountainDate(deps.now);
  const cutoff = mountainDate(new Date(deps.now.getTime() - HISTORY_DAYS * 86400000));
  const previous = await loadPublishedState();
  const sameDay = previous.date === today;
  const state = {
    date: today,
    categories: {},
    history: previous.history || {},
    usage: sameDay && previous.usage ? previous.usage : { input: 0, output: 0, searches: 0 }
  };

  const todo = [];
  categories.forEach(entry => {
    const kept = sameDay && previous.categories && previous.categories[entry.category];
    if (kept && kept.length) state.categories[entry.category] = kept;
    else todo.push(entry);
  });

  let closed = false;
  const found = {};
  const worker = async () => {
    while (todo.length && !closed) {
      const { category, items } = todo.shift();
      try {
        const past = (state.history[category] || []).filter(h => h.date >= cutoff);
        const { points, usage } = await research(category, items, past.map(h => h.text), deps, today);
        if (closed) return;
        found[category] = points;
        state.history[category] = past;
        Object.keys(usage).forEach(k => { state.usage[k] += usage[k]; });
        console.log('  ' + category + ': ' + points.length + ' data points (' + usage.searches + ' searches, ' + usage.input + ' tokens in, ' + usage.output + ' out)');
      } catch (err) {
        console.log('  Daily Data error for ' + category + ': ' + err.message);
      }
    }
  };

  let timer;
  await Promise.race([
    Promise.all(Array.from({ length: AT_ONCE }, worker)),
    new Promise(resolve => { timer = setTimeout(resolve, BUDGET_MS); })
  ]);
  clearTimeout(timer);
  closed = true;

  if (Object.keys(found).length) {
    const { chosen, usage } = await edit(found, deps);
    state.editor = { input: usage.input_tokens || 0, output: usage.output_tokens || 0 };
    Object.keys(chosen).forEach(category => {
      state.categories[category] = chosen[category];
      state.history[category] = (state.history[category] || []).concat(chosen[category].map(p => ({ date: today, text: p.figure + ': ' + p.text })));
    });
  }
  return state;
}

function renderDailyData(points, escapeHtml) {
  if (!points || !points.length) return '';
  return '<div class="daily-data"><div class="daily-data-label">Daily Data</div>' +
    points.map(p =>
      '<div class="data-point"><div class="data-figure">' + escapeHtml(p.figure) + '</div>' +
      '<div class="data-text">' + escapeHtml(p.text) + '</div>' +
      '<a class="read-more" href="' + escapeHtml(p.url) + '" target="_blank" rel="noopener">' +
      escapeHtml(p.sourceName) + (p.period ? ' \u00B7 ' + escapeHtml(p.period) : '') + ' \u2192</a></div>'
    ).join('') + '</div>';
}

const stateScript = (state) =>
  '<script type="application/json" id="daily-data">' + JSON.stringify(state).replace(/</g, '\\u003c') + '</script>';

const DAILY_DATA_CSS = '.daily-data{border:1px solid var(--rule-soft);border-radius:10px;padding:20px 24px;margin-bottom:28px}.daily-data-label{font-family:"DM Mono",monospace;font-size:11px;letter-spacing:.25em;text-transform:uppercase;color:var(--navy);font-weight:500}.data-point{padding:16px 0;border-bottom:1px solid var(--rule-soft)}.data-point:last-child{border-bottom:none;padding-bottom:0}.data-figure{font-family:"Fraunces",serif;font-size:26px;font-weight:600;color:var(--accent);line-height:1.2;margin-bottom:6px}.data-text{font-size:16px;line-height:1.6;color:var(--ink-2);margin-bottom:8px}';

module.exports = { getDailyData, renderDailyData, stateScript, DAILY_DATA_CSS };
