import { CRITERIA, type ComparisonReport, type Report, type VariantMetrics } from './types';

const VERDICT: Record<string, string> = {
  better: 'Better',
  worse: 'Worse',
  mixed: 'Mixed',
  no_clear_difference: 'No clear difference',
};

const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const one = (n: number) => n.toFixed(1);
const bullets = (items: string[]) => (items.length ? items.map((i) => `- ${i}`).join('\n') : '- (none found)');
const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
const usage = (m: Record<string, number>) => Object.entries(m).map(([k, v]) => `${k} ×${v}`).join(', ') || 'none';

function comparisonSection(c: ComparisonReport, report: Report): string {
  const { comparison: cmp, stats, synthesis: s } = c;
  const base = report.variants.find((v) => v.id === cmp.baseId)!.metrics;
  const other = report.variants.find((v) => v.id === cmp.otherId)!.metrics;
  const out: string[] = [`## ${cmp.title}`, ''];

  if (s) {
    out.push(`**${s.headline}**`, '', `Verdict: ${VERDICT[s.verdict]} · Confidence: ${s.confidence}`, '');
  } else if (stats.judged === 0) {
    out.push('No pair could be judged, so there is no verdict.', '');
  } else if (c.synthesisError) {
    out.push(`The written summary failed (${c.synthesisError}); the numbers below still stand.`, '');
  }

  out.push(
    `Blind verdicts over ${stats.judged} pair(s): **${cmp.otherLabel}** better in ${stats.otherWins}, **${cmp.baseLabel}** better in ${stats.baseWins}, ${stats.ties} tie(s).` +
      (stats.notJudged ? ` ${stats.notJudged} pair(s) could not be judged.` : ''),
    '',
  );

  if (s) {
    out.push(`### What got better`, '', bullets(s.gains), '', `### What got worse or is missing`, '', bullets(s.losses), '');
    if (s.perPrompt.length) {
      out.push('### Prompt by prompt', '');
      for (const p of s.perPrompt) {
        const t = stats.perPrompt.find((x) => x.promptIndex === p.prompt - 1);
        const tally = t ? ` (${t.otherWins} better, ${t.baseWins} worse, ${t.ties} tie)` : '';
        out.push(`- **Prompt ${p.prompt}**${tally}: ${p.note}`);
      }
      out.push('');
    }
  }

  if (stats.judged > 0) {
    out.push('### Scores (1–5, mean over judged pairs)', '', `| Criterion | ${cell(cmp.baseLabel)} | ${cell(cmp.otherLabel)} | Change |`, '|---|---|---|---|');
    for (const k of CRITERIA) {
      const m = stats.meanScores[k];
      const d = m.other - m.base;
      out.push(`| ${k} | ${one(m.base)} | ${one(m.other)} | ${d > 0 ? '+' : ''}${one(d)} |`);
    }
    out.push('');
  }

  const row = (label: string, f: (m: VariantMetrics) => string) => `| ${label} | ${f(base)} | ${f(other)} |`;
  out.push(
    '### Measurements (mean per run)',
    '',
    `| | ${cell(cmp.baseLabel)} | ${cell(cmp.otherLabel)} |`,
    '|---|---|---|',
    row('Time', (m) => secs(m.meanDurationMs)),
    row('Tool calls', (m) => one(m.meanToolCalls)),
    row('Answer length', (m) => `${Math.round(m.meanAnswerWords)} words`),
    row('Context used', (m) => `~${Math.round(m.meanContextTokens)} tokens`),
    row('Tools used', (m) => cell(usage(m.toolUse))),
    row('Skills loaded', (m) => cell(usage(m.skillsLoaded))),
    row('Failed runs', (m) => `${m.failed} of ${m.runs}`),
    '',
  );

  if (s?.caveats.length) out.push('### Caveats', '', bullets(s.caveats), '');
  return out.join('\n');
}

export function toMarkdown(report: Report): string {
  const out: string[] = [
    '# Evaluator report',
    '',
    `${new Date(report.createdAt).toLocaleString()} · judged by ${report.judgeModel} · ${report.trials} trial(s) per setup`,
    '',
  ];
  if (report.cancelled) out.push('> This run was cancelled before it finished. Results are partial.', '');
  out.push('## Prompts', '', ...report.prompts.map((p, i) => `${i + 1}. ${p.replace(/\s*\n\s*/g, ' ')}`), '');

  for (const c of report.comparisons) out.push(comparisonSection(c, report));

  out.push('## How to read this', '', bullets(report.notes), '');

  out.push('## All answers', '');
  for (let p = 0; p < report.prompts.length; p++) {
    out.push(`### Prompt ${p + 1}`, '');
    for (const run of report.runs.filter((r) => r.promptIndex === p)) {
      const v = report.variants.find((x) => x.id === run.variantId)!;
      const tools = run.toolCalls.length ? ` · tools: ${run.toolCalls.map((t) => t.name).join(', ')}` : '';
      out.push(
        '<details>',
        `<summary>${v.label} · trial ${run.trial + 1} · ${secs(run.durationMs)}${tools}</summary>`,
        '',
        run.error ? `Run failed: ${run.error}` : run.answer || '(empty answer)',
        '',
        '</details>',
        '',
      );
    }
  }
  return out.join('\n');
}
