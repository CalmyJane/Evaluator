import { runOnce } from './agentLoop';
import { comparisonStats, judgePair, synthesize, variantMetrics } from './judge';
import type {
  Catalog,
  Comparison,
  ComparisonReport,
  ExperimentConfig,
  Judgment,
  ModelClient,
  Plan,
  Progress,
  Report,
  RunResult,
  Skill,
  ToolHost,
  ToolSpec,
  Variant,
} from './types';

/** Language-model requests accept at most this many tools. */
export const MAX_TOOLS = 128;

function itemLabel(catalog: Catalog, id: string): string | undefined {
  const group = catalog.groups.find((g) => g.id === id);
  if (group) return group.kind === 'mcp' ? `the "${group.label}" MCP server` : `the "${group.label}" tool`;
  const skill = catalog.skills.find((s) => s.id === id);
  return skill ? `the "${skill.name}" skill` : undefined;
}

function shortLabel(catalog: Catalog, id: string): string {
  return catalog.groups.find((g) => g.id === id)?.label ?? catalog.skills.find((s) => s.id === id)?.name ?? id;
}

export function resolveVariant(variant: Variant, catalog: Catalog): { tools: ToolSpec[]; skills: Skill[] } {
  const tools = new Map<string, ToolSpec>();
  for (const g of catalog.groups) if (variant.itemIds.includes(g.id)) for (const t of g.tools) tools.set(t.name, t);
  return { tools: [...tools.values()], skills: catalog.skills.filter((s) => variant.itemIds.includes(s.id)) };
}

/**
 * Works out which setups to run and which pairs to compare.
 * Per model: a baseline (the "keep on" items only), one variant per item under test, and
 * optionally one with all tested items. With several models, their baselines are compared too.
 */
export function planExperiment(config: ExperimentConfig, catalog: Catalog): Plan {
  const known = (id: string) => itemLabel(catalog, id) !== undefined;
  const ids = (state: string) => Object.keys(config.states).filter((id) => config.states[id] === state && known(id)).sort();
  const on = ids('on');
  const tested = ids('test');
  const models = config.modelIds.map((id) => catalog.models.find((m) => m.id === id)).filter((m) => m !== undefined);
  const multiModel = models.length > 1;
  const variants: Variant[] = [];
  const comparisons: Comparison[] = [];

  for (const model of models) {
    const prefix = multiModel ? `${model.name} · ` : '';
    const suffix = multiModel ? ` (${model.name})` : '';
    const baseline: Variant = {
      id: `${model.id}|baseline`,
      label: `${prefix}baseline`,
      modelId: model.id,
      modelName: model.name,
      setupLabel: 'baseline',
      isBaseline: true,
      itemIds: on,
    };
    variants.push(baseline);

    const treatments: { key: string; setup: string; items: string[]; what: string }[] = tested.map((id) => ({
      key: id,
      setup: `+ ${shortLabel(catalog, id)}`,
      items: [id],
      what: itemLabel(catalog, id)!,
    }));
    if (config.includeCombined && tested.length > 1) {
      treatments.push({
        key: 'all',
        setup: '+ all tested',
        items: tested,
        what: `all of: ${tested.map((id) => shortLabel(catalog, id)).join(', ')}`,
      });
    }
    for (const t of treatments) {
      const variant: Variant = {
        id: `${model.id}|${t.key}`,
        label: `${prefix}${t.setup}`,
        modelId: model.id,
        modelName: model.name,
        setupLabel: t.setup,
        isBaseline: false,
        itemIds: [...on, ...t.items],
      };
      variants.push(variant);
      comparisons.push({
        id: `feature|${variant.id}`,
        kind: 'feature',
        baseId: baseline.id,
        otherId: variant.id,
        baseLabel: `without ${t.what}${suffix}`,
        otherLabel: `with ${t.what}${suffix}`,
        title: `Effect of ${t.what}${suffix}`,
      });
    }
  }

  if (multiModel) {
    const first = models[0];
    for (const model of models.slice(1)) {
      comparisons.push({
        id: `model|${first.id}|${model.id}`,
        kind: 'model',
        baseId: `${first.id}|baseline`,
        otherId: `${model.id}|baseline`,
        baseLabel: first.name,
        otherLabel: model.name,
        title: `${model.name} compared with ${first.name}`,
      });
    }
  }
  return { variants, comparisons };
}

/** Returns a list of problems that stop the experiment from running; empty means it is good to go. */
export function validate(config: ExperimentConfig, catalog: Catalog): string[] {
  const problems: string[] = [];
  if (config.prompts.filter((p) => p.trim()).length === 0) problems.push('Add at least one prompt.');
  if (config.modelIds.length === 0) problems.push('Choose at least one model to test.');
  if (!catalog.models.some((m) => m.id === config.judgeModelId)) problems.push('Choose a judge model.');
  const plan = planExperiment(config, catalog);
  if (config.modelIds.length > 0 && plan.comparisons.length === 0) {
    problems.push('Nothing to compare: set at least one MCP server, skill or tool to "Test", or choose two or more models.');
  }
  for (const v of plan.variants) {
    const n = resolveVariant(v, catalog).tools.length;
    if (n > MAX_TOOLS) problems.push(`"${v.label}" would have ${n} tools active; models accept at most ${MAX_TOOLS}. Turn some tools off.`);
  }
  return problems;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(size, items.length)) }, worker));
}

export interface Deps {
  models: Map<string, ModelClient>;
  host: ToolHost;
  catalog: Catalog;
  onProgress: (p: Progress) => void;
  signal: AbortSignal;
}

export async function runExperiment(rawConfig: ExperimentConfig, deps: Deps): Promise<Report> {
  const config = { ...rawConfig, prompts: rawConfig.prompts.map((p) => p.trim()).filter(Boolean) };
  const { catalog, signal, onProgress } = deps;
  const problems = validate(config, catalog);
  if (problems.length) throw new Error(problems.join(' '));
  const plan = planExperiment(config, catalog);
  const model = (id: string) => {
    const m = deps.models.get(id);
    if (!m) throw new Error(`Model ${id} is no longer available.`);
    return m;
  };
  const judge = model(config.judgeModelId);
  const rng = mulberry32(config.seed ?? Date.now());

  // ---- Runs. Ordered so the variants of one prompt and trial run close together in time.
  const jobs: { variant: Variant; promptIndex: number; trial: number }[] = [];
  for (let promptIndex = 0; promptIndex < config.prompts.length; promptIndex++)
    for (let trial = 0; trial < config.trials; trial++) for (const variant of plan.variants) jobs.push({ variant, promptIndex, trial });
  const pairs: { comparison: Comparison; promptIndex: number; trial: number; baseFirst: number }[] = [];
  for (const comparison of plan.comparisons)
    for (let promptIndex = 0; promptIndex < config.prompts.length; promptIndex++)
      for (let trial = 0; trial < config.trials; trial++) pairs.push({ comparison, promptIndex, trial, baseFirst: rng() });
  onProgress({ type: 'plan', totalRuns: jobs.length, totalJudgments: pairs.length });

  const runs: RunResult[] = [];
  let done = 0;
  onProgress({ type: 'phase', text: 'Running prompts' });
  await pool(jobs, config.concurrency, async ({ variant, promptIndex, trial }) => {
    onProgress({ type: 'runStart', variantLabel: variant.label, promptIndex, trial });
    const { tools, skills } = resolveVariant(variant, catalog);
    const result = await runOnce({
      model: model(variant.modelId),
      host: deps.host,
      prompt: config.prompts[promptIndex],
      tools,
      skills,
      maxTurns: config.maxTurns,
      signal,
    });
    runs.push({ variantId: variant.id, promptIndex, trial, ...result });
    const ok = result.stopped === 'done' || result.stopped === 'maxTurns';
    const detail = ok
      ? `${(result.durationMs / 1000).toFixed(0)}s, ${result.toolCalls.length} tool call(s)${result.stopped === 'maxTurns' ? ', hit the turn limit' : ''}`
      : (result.error ?? result.stopped);
    onProgress({ type: 'runEnd', variantLabel: variant.label, promptIndex, trial, ok, detail, done: ++done, total: jobs.length });
  });
  runs.sort((a, b) => a.promptIndex - b.promptIndex || a.trial - b.trial || a.variantId.localeCompare(b.variantId));

  // ---- Blind pairwise judging.
  const judgments: Judgment[] = [];
  if (!signal.aborted) {
    onProgress({ type: 'phase', text: 'Judging answers' });
    const find = (variantId: string, promptIndex: number, trial: number) =>
      runs.find((r) => r.variantId === variantId && r.promptIndex === promptIndex && r.trial === trial)!;
    let judged = 0;
    await pool(pairs, config.concurrency, async ({ comparison, promptIndex, trial, baseFirst }) => {
      if (signal.aborted) return;
      const j = await judgePair({
        judge,
        comparison,
        prompt: config.prompts[promptIndex],
        base: find(comparison.baseId, promptIndex, trial),
        other: find(comparison.otherId, promptIndex, trial),
        rng: () => baseFirst,
        signal,
      });
      judgments.push(j);
      const winner = j.error ? 'not judged' : j.winner === 'tie' ? 'tie' : j.winner === 'other' ? comparison.otherLabel : comparison.baseLabel;
      onProgress({ type: 'judgeEnd', title: comparison.title, promptIndex, trial, winner, done: ++judged, total: pairs.length });
    });
  }

  // ---- Summaries.
  const metrics = new Map(plan.variants.map((v) => [v.id, variantMetrics(runs.filter((r) => r.variantId === v.id))]));
  const comparisons: ComparisonReport[] = [];
  if (!signal.aborted) onProgress({ type: 'phase', text: 'Writing the summary' });
  for (const comparison of plan.comparisons) {
    const js = judgments
      .filter((j) => j.comparisonId === comparison.id)
      .sort((a, b) => a.promptIndex - b.promptIndex || a.trial - b.trial);
    const stats = comparisonStats(js);
    const entry: ComparisonReport = { comparison, stats, judgments: js };
    if (stats.judged > 0 && !signal.aborted) {
      try {
        entry.synthesis = await synthesize({
          judge,
          comparison,
          prompts: config.prompts,
          judgments: js,
          stats,
          baseMetrics: metrics.get(comparison.baseId)!,
          otherMetrics: metrics.get(comparison.otherId)!,
          signal,
        });
      } catch (e) {
        entry.synthesisError = e instanceof Error ? e.message : String(e);
      }
    }
    comparisons.push(entry);
  }

  const notes = [
    "Runs use this extension's own tool loop with the models from your Copilot login. Copilot's agent mode adds its own system prompt and built-in tools, so results show what a server or skill contributes, not exactly how Copilot Chat will behave.",
    'The judge reads only the final answers, in random order and without knowing the setups. It cannot check facts that came from a tool.',
  ];
  if (plan.variants.some((v) => resolveVariant(v, catalog).skills.length > 0)) {
    notes.push('Skills are offered the way Copilot offers them: the model sees each name and description and loads the instructions on demand. Scripts inside a skill only run if a tool that can run them is switched on.');
  }
  if (plan.variants.some((v) => v.modelId === config.judgeModelId)) {
    notes.push('The judge model is also one of the models under test. Models tend to favour their own style, which matters most for model-versus-model comparisons.');
  }

  return {
    createdAt: new Date().toISOString(),
    prompts: config.prompts,
    judgeModel: judge.info.name,
    trials: config.trials,
    variants: plan.variants.map((v) => ({ ...v, metrics: metrics.get(v.id)! })),
    comparisons,
    runs,
    cancelled: signal.aborted,
    notes,
  };
}
