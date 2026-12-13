// Webview UI: choose what to test, watch the run, read the result.
(function () {
  const vscode = acquireVsCodeApi();
  const app = document.getElementById('app');
  const DEFAULTS = { prompts: [''], modelIds: [], judgeModelId: '', judgeChosen: false, states: {}, trials: 2, includeCombined: false, maxTurns: 12, concurrency: 2 };
  const CRITERIA = ['relevance', 'completeness', 'specificity', 'accuracy', 'clarity'];
  const VERDICT = { better: 'Better', worse: 'Worse', mixed: 'Mixed', no_clear_difference: 'No clear difference' };

  let catalog = null;
  let cfg = (vscode.getState() || {}).cfg || null;
  let view = 'loading';
  let run = { phase: '', done: 0, total: 0, log: [], cancelling: false };
  let result = null;
  let errorMsg = '';
  const open = new Set();

  // ---------- helpers ----------
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === false || v == null) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style') Object.assign(el.style, v);
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'open' || k === 'selected') el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat(Infinity)) {
      if (c == null || c === false) continue;
      el.append(c.nodeType ? c : document.createTextNode(String(c)));
    }
    return el;
  }
  const persist = () => vscode.setState({ cfg });
  const one = (n) => n.toFixed(1);
  const secs = (ms) => (ms / 1000).toFixed(1) + ' s';
  const plural = (n, word, many) => `${n} ${n === 1 ? word : many || word + 's'}`;
  const usage = (m) => Object.entries(m).map(([k, v]) => `${k} ×${v}`).join(', ') || 'none';
  const stateOf = (id) => cfg.states[id] || 'off';
  const allItems = () => [...catalog.groups, ...catalog.skills];

  function details(key, summary, body, cls) {
    return h('details', { class: cls, open: open.has(key), ontoggle: (e) => (e.target.open ? open.add(key) : open.delete(key)) }, h('summary', null, summary), body);
  }

  function counts() {
    const tested = allItems().filter((i) => stateOf(i.id) === 'test').length;
    const perModel = 1 + tested + (cfg.includeCombined && tested > 1 ? 1 : 0);
    const models = cfg.modelIds.length;
    const prompts = cfg.prompts.filter((p) => p.trim()).length;
    const comparisons = models * (perModel - 1) + Math.max(0, models - 1);
    return { runs: models * perModel * prompts * cfg.trials, judgments: comparisons * prompts * cfg.trials, comparisons, prompts, models };
  }

  function problems() {
    const c = counts();
    const out = [];
    if (c.models === 0) out.push('Choose at least one model to test.');
    if (!cfg.judgeModelId) out.push('Choose a judge model.');
    if (c.models > 0 && c.comparisons === 0) out.push('Set at least one item to "Test", or choose two or more models.');
    if (c.prompts === 0) out.push('Add at least one prompt.');
    return out;
  }

  // Rough ranking by name, used only to pick a sensible default judge: prefer the strongest tier, avoid the small ones.
  function strength(m) {
    const n = `${m.name} ${m.family} ${m.id}`.toLowerCase();
    if (/haiku|mini|nano|flash|lite|small/.test(n)) return 0;
    if (/opus|mythos|fable/.test(n)) return 3;
    if (/sonnet|gpt-?5|\bo3\b|gemini.*pro/.test(n)) return 2;
    return 1;
  }
  const strongest = (models) => models.reduce((best, m) => (!best || strength(m) > strength(best) ? m : best), null);
  const modelName = (id) => (catalog.models.find((m) => m.id === id) || {}).name || '?';

  // ---------- setup view ----------
  function segmented(id, name) {
    const current = stateOf(id);
    const option = (value, label, title) =>
      h('button', {
        class: 'seg' + (current === value ? ' active ' + value : ''),
        'aria-pressed': String(current === value),
        'aria-label': `${name}: ${label}`,
        title,
        onclick: () => {
          cfg.states[id] = value;
          persist();
          render();
        },
      }, label);
    return h('div', { class: 'segmented', role: 'group', 'aria-label': name },
      option('test', 'Test', 'Compare answers with and without this'),
      option('on', 'Keep on', 'Active in every run'),
      option('off', 'Off', 'Never active'));
  }

  function groupRow(g) {
    if (g.kind === 'tools') {
      return h('div', { class: 'row compact' + (stateOf(g.id) === 'off' ? ' is-off' : '') },
        h('div', { class: 'row-main' }, h('code', null, g.label), g.detail ? h('span', { class: 'muted' }, ' — ' + g.detail) : null),
        segmented(g.id, g.label));
    }
    const tools = g.tools.length
      ? details('tools:' + g.id, plural(g.tools.length, 'tool'),
          h('ul', { class: 'tools' }, g.tools.map((t) => h('li', null, h('code', null, t.name), t.description ? ' — ' + t.description : ''))))
      : null;
    return h('div', { class: 'row' + (stateOf(g.id) === 'off' ? ' is-off' : '') },
      h('div', { class: 'row-main' },
        h('div', { class: 'row-title' }, g.label),
        g.detail ? h('div', { class: 'muted' }, g.detail) : null,
        tools),
      segmented(g.id, g.label));
  }

  function skillRow(s) {
    return h('div', { class: 'row' + (stateOf(s.id) === 'off' ? ' is-off' : '') },
      h('div', { class: 'row-main' },
        h('div', { class: 'row-title' }, s.name),
        h('div', { class: 'muted' }, s.description || '(no description)'),
        h('div', { class: 'muted small' }, s.source)),
      segmented(s.id, s.name));
  }

  function numberField(label, key, min, max, hint) {
    return h('label', { class: 'field' }, h('span', null, label),
      h('input', {
        type: 'number', min, max, value: cfg[key],
        onchange: (e) => {
          cfg[key] = Math.min(max, Math.max(min, Math.round(Number(e.target.value)) || min));
          e.target.value = cfg[key];
          persist();
          updateFooter();
        },
      }),
      hint ? h('span', { class: 'muted small' }, hint) : null);
  }

  function footer() {
    const c = counts();
    const issues = problems();
    return h('div', { class: 'footer', id: 'footer' },
      issues.length
        ? h('ul', { class: 'problems' }, issues.map((p) => h('li', null, p)))
        : h('div', { class: 'muted' },
            h('div', null, 'Testing ', h('b', null, cfg.modelIds.map(modelName).join(', ')), ', judged by ', h('b', null, modelName(cfg.judgeModelId)), '.'),
            `${plural(c.runs, 'conversation')}, ${plural(c.judgments, 'blind judgment')} and ${plural(c.comparisons, 'summary', 'summaries')}. Every model request counts against your Copilot allowance.`),
      h('button', { class: 'primary', disabled: issues.length > 0, onclick: start }, 'Run comparison'));
  }

  function updateFooter() {
    const old = document.getElementById('footer');
    if (old) old.replaceWith(footer());
  }

  function renderSetup() {
    const mcp = catalog.groups.filter((g) => g.kind === 'mcp');
    const other = catalog.groups.filter((g) => g.kind === 'tools');
    const otherActive = other.filter((g) => stateOf(g.id) !== 'off').length;

    return [
      h('header', null,
        h('div', null,
          h('h1', null, 'Evaluator'),
          h('p', { class: 'muted' }, 'Run the same prompts with and without an MCP server or skill, then get a blind-judged account of what changed.')),
        h('button', { onclick: () => vscode.postMessage({ type: 'refresh' }) }, 'Refresh')),
      catalog.notes.map((n) => h('div', { class: 'notice' }, n)),
      errorMsg ? h('div', { class: 'notice error' }, errorMsg) : null,

      h('section', null,
        h('h2', null, 'What to test'),
        h('p', { class: 'muted' }, h('b', null, 'Test'), ': compared with and without. ', h('b', null, 'Keep on'), ': active in every run. ', h('b', null, 'Off'), ': never active.'),
        h('h3', null, 'MCP servers'),
        mcp.length ? mcp.map(groupRow) : h('p', { class: 'empty' }, 'No MCP servers found. Add one in VS Code and start it, then press Refresh.'),
        h('h3', null, 'Skills'),
        catalog.skills.length ? catalog.skills.map(skillRow) : h('p', { class: 'empty' }, 'No skills found in .github/skills, .claude/skills, .agents/skills or their counterparts in your home folder.'),
        other.length
          ? details('other', `Built-in and extension tools (${other.length}${otherActive ? `, ${otherActive} active` : ''})`,
              [h('p', { class: 'muted small' }, 'Some built-in tools only work inside Copilot Chat and return an error when called from here.'), other.map(groupRow)], 'other-tools')
          : null,
        h('p', { class: 'muted small' }, 'Tools are really executed during a test. Leave servers that change or delete things off unless that is what you want to test.'),
        details('diag', 'Something missing? Show what Evaluator found',
          [h('p', { class: 'muted small' }, 'A server appears here once its tools are visible to extensions: start it in VS Code (MCP: List Servers), then press Refresh.'),
           h('button', { onclick: (e) => { vscode.postMessage({ type: 'copy', text: (catalog.diagnostics || []).join('\n') }); e.target.textContent = 'Copied'; } }, 'Copy'),
           h('pre', null, (catalog.diagnostics || []).join('\n'))], 'other-tools')),

      h('section', null,
        h('h2', null, 'Models'),
        h('div', { class: 'columns' },
          h('div', null,
            h('h3', null, 'Test with'),
            catalog.models.length === 0 ? h('p', { class: 'empty' }, 'No models available.') : null,
            catalog.models.map((m) =>
              h('label', { class: 'check' },
                h('input', {
                  type: 'checkbox', checked: cfg.modelIds.includes(m.id),
                  onchange: (e) => {
                    cfg.modelIds = e.target.checked ? [...cfg.modelIds, m.id] : cfg.modelIds.filter((x) => x !== m.id);
                    persist();
                    updateFooter();
                  },
                }),
                m.name, h('span', { class: 'muted small' }, ' ' + m.vendor))),
            h('p', { class: 'muted small' }, 'Choose several to also compare the models with each other.')),
          h('div', null,
            h('h3', null, 'Judge'),
            h('select', {
              'aria-label': 'Judge model',
              onchange: (e) => {
                cfg.judgeModelId = e.target.value;
                cfg.judgeChosen = true;
                persist();
                updateFooter();
              },
            }, catalog.models.map((m) => h('option', { value: m.id, selected: m.id === cfg.judgeModelId }, m.name))),
            h('p', { class: 'muted small' }, 'Reads pairs of answers without knowing which setup wrote which. Use the strongest model you have: a small model misses subtle errors. When comparing models with each other, pick a judge from a different family.')))),

      h('section', null,
        h('h2', null, 'Prompts'),
        h('p', { class: 'muted' }, 'Use a few prompts that the server or skill should help with, and one it should not affect.'),
        cfg.prompts.map((p, i) =>
          h('div', { class: 'prompt' },
            h('span', { class: 'prompt-n' }, String(i + 1)),
            h('textarea', {
              rows: 3, placeholder: 'What should the assistant do?', value: p, 'aria-label': 'Prompt ' + (i + 1),
              oninput: (e) => {
                cfg.prompts[i] = e.target.value;
                persist();
                updateFooter();
              },
            }),
            cfg.prompts.length > 1
              ? h('button', {
                  class: 'icon', title: 'Remove prompt', 'aria-label': 'Remove prompt ' + (i + 1),
                  onclick: () => {
                    cfg.prompts.splice(i, 1);
                    persist();
                    render();
                  },
                }, '×')
              : null)),
        h('button', {
          onclick: () => {
            cfg.prompts.push('');
            persist();
            render();
          },
        }, 'Add prompt')),

      h('section', null,
        h('h2', null, 'Options'),
        h('div', { class: 'options' },
          numberField('Trials per setup', 'trials', 1, 5, 'Answers vary from run to run; 2 or more shows whether a difference is consistent.'),
          numberField('Tool rounds allowed', 'maxTurns', 1, 40, 'A run stops after this many rounds of tool calls.'),
          numberField('Runs in parallel', 'concurrency', 1, 4, 'Use 1 if a server cannot handle simultaneous calls.')),
        h('label', { class: 'check' },
          h('input', {
            type: 'checkbox', checked: cfg.includeCombined,
            onchange: (e) => {
              cfg.includeCombined = e.target.checked;
              persist();
              updateFooter();
            },
          }),
          'When testing several items, also run them all together')),

      footer(),
    ];
  }

  function start() {
    errorMsg = '';
    run = { phase: 'Starting', done: 0, total: 0, log: [], cancelling: false };
    view = 'running';
    render();
    vscode.postMessage({ type: 'run', config: cfg });
  }

  // ---------- running view ----------
  function renderRunning() {
    const pct = run.total ? Math.round((run.done / run.total) * 100) : 0;
    return [
      h('header', null, h('div', null, h('h1', null, 'Running comparison'), h('p', { class: 'muted' }, run.phase + (run.total ? ` · ${run.done} of ${run.total}` : ''))),
        h('button', { disabled: run.cancelling, onclick: () => { run.cancelling = true; vscode.postMessage({ type: 'cancel' }); render(); } }, run.cancelling ? 'Cancelling…' : 'Cancel')),
      h('div', { class: 'bar', role: 'progressbar', 'aria-valuenow': pct, 'aria-valuemin': 0, 'aria-valuemax': 100 }, h('div', { class: 'bar-fill', style: { width: pct + '%' } })),
      h('ul', { class: 'log', id: 'log' }, run.log.map((l) => h('li', { class: l.ok ? '' : 'fail' }, l.text))),
    ];
  }

  function onProgress(p) {
    if (p.type === 'plan') run.total = p.totalRuns + p.totalJudgments;
    else if (p.type === 'phase') run.phase = p.text;
    else if (p.type === 'runEnd') {
      run.done++;
      run.log.push({ ok: p.ok, text: `${p.ok ? 'Done' : 'Failed'}: prompt ${p.promptIndex + 1}, trial ${p.trial + 1}, ${p.variantLabel} (${p.detail})` });
    } else if (p.type === 'judgeEnd') {
      run.done++;
      run.log.push({ ok: p.winner !== 'not judged', text: `Judged: prompt ${p.promptIndex + 1}, trial ${p.trial + 1}, ${p.title} → ${p.winner}` });
    } else return;
    if (view === 'running') {
      render();
      const log = document.getElementById('log');
      if (log) log.scrollTop = log.scrollHeight;
    }
  }

  // ---------- results view ----------
  function table(head, rows) {
    return h('table', null, h('thead', null, h('tr', null, head.map((c) => h('th', null, c)))), h('tbody', null, rows.map((r) => h('tr', null, r.map((c) => h('td', null, c))))));
  }
  const list = (items, empty) => (items.length ? h('ul', null, items.map((i) => h('li', null, i))) : h('p', { class: 'muted' }, empty));

  function tally(c) {
    const s = c.stats;
    const seg = (n, cls) => (n ? h('div', { class: 'tally-seg ' + cls, style: { flexGrow: String(n) } }, String(n)) : null);
    return h('div', { class: 'tally' },
      h('div', { class: 'tally-bar' }, seg(s.otherWins, 'other'), seg(s.ties, 'tie'), seg(s.baseWins, 'base')),
      h('div', { class: 'tally-legend' },
        h('span', null, h('i', { class: 'dot other' }), `${c.comparison.otherLabel} better: ${s.otherWins}`),
        h('span', null, h('i', { class: 'dot tie' }), `Tie: ${s.ties}`),
        h('span', null, h('i', { class: 'dot base' }), `${c.comparison.baseLabel} better: ${s.baseWins}`),
        s.notJudged ? h('span', { class: 'muted' }, `${s.notJudged} not judged`) : null));
  }

  function comparisonCard(c, report, index) {
    const cmp = c.comparison;
    const s = c.synthesis;
    const base = report.variants.find((v) => v.id === cmp.baseId).metrics;
    const other = report.variants.find((v) => v.id === cmp.otherId).metrics;
    const metric = (label, f) => [label, f(base), f(other)];
    const winnerLabel = (j) => (j.winner === 'tie' ? 'Tie' : (j.winner === 'other' ? cmp.otherLabel : cmp.baseLabel) + ' better');

    return h('section', { class: 'card' },
      h('h2', null, cmp.title),
      s ? h('p', { class: 'headline' }, s.headline) : null,
      s ? h('p', null, h('span', { class: 'badge ' + s.verdict }, VERDICT[s.verdict]), h('span', { class: 'muted' }, ` Confidence: ${s.confidence}`)) : null,
      !s && c.stats.judged === 0 ? h('div', { class: 'notice' }, 'No pair could be judged, so there is no verdict. Check the failed runs below.') : null,
      !s && c.synthesisError ? h('div', { class: 'notice' }, `The written summary failed (${c.synthesisError}). The numbers below still stand.`) : null,
      c.stats.judged > 0 ? tally(c) : null,
      s ? h('div', { class: 'columns' },
            h('div', null, h('h3', null, 'What got better'), list(s.gains, 'Nothing found.')),
            h('div', null, h('h3', null, 'What got worse or is missing'), list(s.losses, 'Nothing found.')))
        : null,
      s && s.perPrompt.length
        ? [h('h3', null, 'Prompt by prompt'), h('ul', null, s.perPrompt.map((p) => h('li', null, h('b', null, `Prompt ${p.prompt}: `), p.note)))]
        : null,
      c.stats.judged > 0
        ? [h('h3', null, 'Scores (1–5, mean)'),
           table(['Criterion', cmp.baseLabel, cmp.otherLabel, 'Change'], CRITERIA.map((k) => {
             const m = c.stats.meanScores[k];
             const d = m.other - m.base;
             return [k, one(m.base), one(m.other), (d > 0 ? '+' : '') + one(d)];
           }))]
        : null,
      h('h3', null, 'Measurements (mean per run)'),
      table(['', cmp.baseLabel, cmp.otherLabel], [
        metric('Time', (m) => secs(m.meanDurationMs)),
        metric('Tool calls', (m) => one(m.meanToolCalls)),
        metric('Answer length', (m) => Math.round(m.meanAnswerWords) + ' words'),
        metric('Context used', (m) => '~' + Math.round(m.meanContextTokens) + ' tokens'),
        metric('Tools used', (m) => usage(m.toolUse)),
        metric('Skills loaded', (m) => usage(m.skillsLoaded)),
        metric('Failed runs', (m) => `${m.failed} of ${m.runs}`),
      ]),
      s && s.caveats.length ? [h('h3', null, 'Caveats'), list(s.caveats, '')] : null,
      details('judge:' + index, `Individual verdicts (${c.judgments.length})`,
        c.judgments.map((j) =>
          h('div', { class: 'verdict' },
            h('b', null, `Prompt ${j.promptIndex + 1}, trial ${j.trial + 1}: `),
            j.error ? h('span', { class: 'muted' }, j.error) : [winnerLabel(j), h('span', { class: 'muted' }, ` (confidence ${j.confidence})`), h('p', null, j.reasoning), list(j.differences, '')]))));
  }

  function renderResults() {
    const { report, files } = result;
    return [
      h('header', null,
        h('div', null, h('h1', null, 'Comparison result'),
          h('p', { class: 'muted' }, `Judged by ${report.judgeModel} · ${plural(report.trials, 'trial')} per setup · ${plural(report.prompts.length, 'prompt')}`)),
        h('div', { class: 'actions' },
          h('button', { onclick: () => vscode.postMessage({ type: 'openFile', path: files.markdown }) }, 'Open report'),
          h('button', { class: 'primary', onclick: () => { view = 'setup'; render(); } }, 'New comparison'))),
      report.cancelled ? h('div', { class: 'notice' }, 'This run was cancelled before it finished. Results are partial.') : null,
      report.comparisons.map((c, i) => comparisonCard(c, report, i)),
      h('section', null, h('h2', null, 'How to read this'), list(report.notes, ''),
        h('p', { class: 'muted small' }, 'Saved to ' + files.dir)),
      h('section', null, h('h2', null, 'All answers'),
        report.prompts.map((p, pi) => [
          h('h3', null, `Prompt ${pi + 1}`),
          h('p', { class: 'muted' }, p),
          report.runs.filter((r) => r.promptIndex === pi).map((r, ri) => {
            const v = report.variants.find((x) => x.id === r.variantId);
            const tools = r.toolCalls.length ? ` · ${plural(r.toolCalls.length, 'tool call')}` : '';
            return details(`run:${pi}:${ri}`, `${v.label} · trial ${r.trial + 1} · ${secs(r.durationMs)}${tools}${r.error ? ' · failed' : ''}`,
              [r.toolCalls.length ? h('p', { class: 'muted small' }, 'Tools: ' + r.toolCalls.map((t) => t.name + (t.isError ? ' (error)' : '')).join(', ')) : null,
               h('pre', null, r.error ? 'Run failed: ' + r.error : r.answer || '(empty answer)')]);
          }),
        ])),
    ];
  }

  // ---------- wiring ----------
  function render() {
    const body = view === 'loading' ? [h('p', { class: 'muted' }, 'Looking for models, MCP servers and skills…')]
      : view === 'setup' ? renderSetup()
      : view === 'running' ? renderRunning()
      : renderResults();
    app.replaceChildren(...body.flat(Infinity).filter((n) => n != null && n !== false));
  }

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg.type === 'init') {
      catalog = msg.catalog;
      if (!cfg) cfg = Object.assign({}, DEFAULTS, msg.saved || {});
      cfg = Object.assign({}, DEFAULTS, cfg);
      if (!Array.isArray(cfg.prompts) || cfg.prompts.length === 0) cfg.prompts = [''];
      const ids = catalog.models.map((m) => m.id);
      cfg.modelIds = cfg.modelIds.filter((id) => ids.includes(id));
      if (cfg.modelIds.length === 0 && ids.length) cfg.modelIds = [ids[0]];
      // Until the user picks a judge themselves, default to the strongest model on offer.
      if (!cfg.judgeChosen || !ids.includes(cfg.judgeModelId)) cfg.judgeModelId = (strongest(catalog.models) || {}).id || '';
      persist();
      if (view === 'loading') view = 'setup';
      if (view === 'setup') render();
    } else if (msg.type === 'progress') onProgress(msg.progress);
    else if (msg.type === 'done') {
      result = { report: msg.report, files: msg.files };
      view = 'results';
      render();
      window.scrollTo(0, 0);
    } else if (msg.type === 'error') {
      errorMsg = msg.message;
      if (view !== 'results') view = catalog ? 'setup' : 'loading';
      render();
    }
  });

  render();
  vscode.postMessage({ type: 'ready' });
})();
