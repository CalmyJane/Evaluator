import {
  CRITERIA,
  type Comparison,
  type ComparisonStats,
  type Criterion,
  type Judgment,
  type ModelClient,
  type RunResult,
  type SideNotes,
  type Synthesis,
  type VariantMetrics,
} from './types';

const MAX_ANSWER_CHARS = 24_000;

const CRITERIA_TEXT: Record<Criterion, string> = {
  relevance: 'answers what was actually asked, without drifting',
  completeness: 'covers everything the request needs',
  specificity: 'gives concrete, usable detail rather than generalities',
  accuracy: 'statements are correct as far as you can tell; penalise claims that look invented or unsupported',
  clarity: 'well organised and easy to follow',
};

async function ask(model: ModelClient, prompt: string, signal: AbortSignal): Promise<string> {
  let out = '';
  for await (const part of model.send([{ role: 'user', parts: [{ type: 'text', text: prompt }] }], [], signal)) {
    if (part.type === 'text') out += part.text;
  }
  return out;
}

/** Pulls the first JSON object out of a model reply, tolerating code fences and surrounding prose. */
export function extractJson(text: string): any {
  const start = text.indexOf('{');
  if (start < 0) throw new Error('no JSON object in reply');
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return JSON.parse(text.slice(start, i + 1));
  }
  throw new Error('unterminated JSON object in reply');
}

async function askJson(model: ModelClient, prompt: string, signal: AbortSignal): Promise<any> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await ask(model, attempt === 0 ? prompt : `${prompt}\n\nReply with the JSON object only.`, signal);
    try {
      return extractJson(reply);
    } catch (e) {
      lastError = e;
    }
  }
  throw new Error(`Judge reply was not valid JSON (${lastError instanceof Error ? lastError.message : lastError})`);
}

const clip = (s: string) => (s.length > MAX_ANSWER_CHARS ? s.slice(0, MAX_ANSWER_CHARS) + '\n…[truncated]' : s);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String).filter(Boolean) : []);
const score = (v: unknown): number => Math.min(5, Math.max(1, Math.round(Number(v)) || 3));
const level = (v: unknown): 'low' | 'medium' | 'high' => (v === 'low' || v === 'high' ? v : 'medium');

export function judgePrompt(request: string, answerA: string, answerB: string): string {
  const criteria = CRITERIA.map((c) => `- ${c}: ${CRITERIA_TEXT[c]}`).join('\n');
  const scoreShape = CRITERIA.map((c) => `"${c}": {"A": 1-5, "B": 1-5}`).join(', ');
  return `You are an impartial evaluator. Two AI assistants received the same request. Compare their responses.

You do not know how the two assistants differ and you must not guess. Judge only what is written.

Score each response from 1 (poor) to 5 (excellent) on:
${criteria}

Longer is not better. Reward detail only when it is relevant and correct; penalise padding and vagueness.
If the responses are equally good, say "tie" rather than forcing a winner.

<request>
${request}
</request>

<response_A>
${clip(answerA) || '(empty response)'}
</response_A>

<response_B>
${clip(answerB) || '(empty response)'}
</response_B>

Reply with one JSON object and nothing else:
{
  "scores": {${scoreShape}},
  "differences": ["the concrete differences that matter, one per item"],
  "strengths_A": ["..."], "weaknesses_A": ["..."],
  "strengths_B": ["..."], "weaknesses_B": ["..."],
  "winner": "A" | "B" | "tie",
  "confidence": "low" | "medium" | "high",
  "reasoning": "two or three sentences explaining the verdict"
}`;
}

export interface PairInput {
  judge: ModelClient;
  comparison: Comparison;
  prompt: string;
  base: RunResult;
  other: RunResult;
  /** Returns a number in [0, 1); decides which answer is shown first. */
  rng: () => number;
  signal: AbortSignal;
}

/** Judges one pair of answers blind: the judge sees "A" and "B" in random order and nothing about the setups. */
export async function judgePair(input: PairInput): Promise<Judgment> {
  const { comparison, base, other } = input;
  const blank: Judgment = {
    comparisonId: comparison.id,
    promptIndex: base.promptIndex,
    trial: base.trial,
    shownFirst: 'base',
    winner: 'tie',
    confidence: 'low',
    scores: Object.fromEntries(CRITERIA.map((c) => [c, { base: 0, other: 0 }])) as Judgment['scores'],
    differences: [],
    base: { strengths: [], weaknesses: [] },
    other: { strengths: [], weaknesses: [] },
    reasoning: '',
  };
  const failed = [base, other].find((r) => r.stopped === 'error' || r.stopped === 'cancelled');
  if (failed) return { ...blank, error: `Not judged: a run ${failed.stopped === 'error' ? `failed (${failed.error})` : 'was cancelled'}.` };

  const baseFirst = input.rng() < 0.5;
  const [a, b] = baseFirst ? [base, other] : [other, base];
  let raw: any;
  try {
    raw = await askJson(input.judge, judgePrompt(input.prompt, a.answer, b.answer), input.signal);
  } catch (e) {
    return { ...blank, error: e instanceof Error ? e.message : String(e) };
  }
  const baseKey = baseFirst ? 'A' : 'B';
  const otherKey = baseFirst ? 'B' : 'A';
  const notes = (k: string): SideNotes => ({ strengths: strings(raw[`strengths_${k}`]), weaknesses: strings(raw[`weaknesses_${k}`]) });
  const w = String(raw.winner ?? '').trim().toUpperCase();
  return {
    ...blank,
    shownFirst: baseFirst ? 'base' : 'other',
    winner: w === baseKey ? 'base' : w === otherKey ? 'other' : 'tie',
    confidence: level(raw.confidence),
    scores: Object.fromEntries(
      CRITERIA.map((c) => [c, { base: score(raw.scores?.[c]?.[baseKey]), other: score(raw.scores?.[c]?.[otherKey]) }]),
    ) as Judgment['scores'],
    differences: strings(raw.differences),
    base: notes(baseKey),
    other: notes(otherKey),
    reasoning: String(raw.reasoning ?? ''),
  };
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export function comparisonStats(judgments: Judgment[]): ComparisonStats {
  const ok = judgments.filter((j) => !j.error);
  const count = (js: Judgment[], w: Judgment['winner']) => js.filter((j) => j.winner === w).length;
  const prompts = [...new Set(judgments.map((j) => j.promptIndex))].sort((a, b) => a - b);
  return {
    judged: ok.length,
    notJudged: judgments.length - ok.length,
    otherWins: count(ok, 'other'),
    baseWins: count(ok, 'base'),
    ties: count(ok, 'tie'),
    meanScores: Object.fromEntries(
      CRITERIA.map((c) => [c, { base: mean(ok.map((j) => j.scores[c].base)), other: mean(ok.map((j) => j.scores[c].other)) }]),
    ) as ComparisonStats['meanScores'],
    perPrompt: prompts.map((promptIndex) => {
      const js = ok.filter((j) => j.promptIndex === promptIndex);
      return { promptIndex, otherWins: count(js, 'other'), baseWins: count(js, 'base'), ties: count(js, 'tie') };
    }),
  };
}

export function variantMetrics(runs: RunResult[]): VariantMetrics {
  const ok = runs.filter((r) => r.stopped !== 'error' && r.stopped !== 'cancelled');
  const tally = (names: string[]) => names.reduce<Record<string, number>>((acc, n) => ((acc[n] = (acc[n] ?? 0) + 1), acc), {});
  return {
    runs: runs.length,
    failed: runs.length - ok.length,
    hitTurnLimit: ok.filter((r) => r.stopped === 'maxTurns').length,
    meanDurationMs: mean(ok.map((r) => r.durationMs)),
    meanToolCalls: mean(ok.map((r) => r.toolCalls.length)),
    meanTurns: mean(ok.map((r) => r.turns)),
    meanAnswerWords: mean(ok.map((r) => r.answer.split(/\s+/).filter(Boolean).length)),
    meanAnswerTokens: mean(ok.map((r) => r.answerTokens)),
    meanContextTokens: mean(ok.map((r) => r.contextTokens)),
    toolUse: tally(ok.flatMap((r) => r.toolCalls.map((c) => c.name))),
    skillsLoaded: tally(ok.flatMap((r) => r.skillsLoaded)),
  };
}

export interface SynthesisInput {
  judge: ModelClient;
  comparison: Comparison;
  prompts: string[];
  judgments: Judgment[];
  stats: ComparisonStats;
  baseMetrics: VariantMetrics;
  otherMetrics: VariantMetrics;
  signal: AbortSignal;
}

/** Turns the individual blind verdicts into a plain-language account of what the change did. */
export async function synthesize(input: SynthesisInput): Promise<Synthesis> {
  const { comparison, stats } = input;
  const BASE = 'BASELINE';
  const OTHER = 'CANDIDATE';
  const evidence = input.judgments
    .filter((j) => !j.error)
    .map((j) => ({
      prompt: j.promptIndex + 1,
      trial: j.trial + 1,
      winner: j.winner === 'base' ? BASE : j.winner === 'other' ? OTHER : 'tie',
      confidence: j.confidence,
      scores: Object.fromEntries(CRITERIA.map((c) => [c, { [BASE]: j.scores[c].base, [OTHER]: j.scores[c].other }])),
      differences: j.differences,
      [`${BASE}_strengths`]: j.base.strengths,
      [`${BASE}_weaknesses`]: j.base.weaknesses,
      [`${OTHER}_strengths`]: j.other.strengths,
      [`${OTHER}_weaknesses`]: j.other.weaknesses,
      reasoning: j.reasoning,
    }));
  const metric = (m: VariantMetrics) => ({
    seconds: +(m.meanDurationMs / 1000).toFixed(1),
    toolCalls: +m.meanToolCalls.toFixed(1),
    answerWords: Math.round(m.meanAnswerWords),
    toolsUsed: m.toolUse,
    skillsLoaded: m.skillsLoaded,
    failedRuns: m.failed,
  });
  const prompt = `You are writing up an A/B test of an AI assistant for the person who ran it.

${BASE} = ${comparison.baseLabel}
${OTHER} = ${comparison.otherLabel}

The same requests were sent to both. An evaluator compared each pair of answers without knowing which was which. Below are the requests, the evaluator's verdicts, and measurements. Explain what difference the ${OTHER} setup made.

Rules:
- Be concrete: say in which areas the answers got better or worse and how (for example more detail, more accurate, better structured, slower, off-topic), citing prompt numbers.
- Use only the evidence below. Do not speculate about why beyond what it shows.
- Match your certainty to the evidence: ${stats.judged} judged pair(s) is a small sample. If trials of the same prompt disagree, say the result is inconsistent.
- If the ${OTHER} setup's tools or skills were never used (see measurements), say so plainly: then the test shows nothing about them.
- In your text, call the two sides "${comparison.baseLabel}" and "${comparison.otherLabel}", never ${BASE} or ${OTHER}.

<requests>
${input.prompts.map((p, i) => `Prompt ${i + 1}: ${p}`).join('\n\n')}
</requests>

<tally>
${OTHER} better: ${stats.otherWins}, ${BASE} better: ${stats.baseWins}, ties: ${stats.ties}
</tally>

<measurements>
${JSON.stringify({ [BASE]: metric(input.baseMetrics), [OTHER]: metric(input.otherMetrics) }, null, 1)}
</measurements>

<verdicts>
${JSON.stringify(evidence, null, 1)}
</verdicts>

Reply with one JSON object and nothing else:
{
  "headline": "one sentence: the overall effect",
  "verdict": "better" | "worse" | "mixed" | "no_clear_difference",
  "gains": ["what got better, one specific point per item"],
  "losses": ["what got worse or is missing, one specific point per item"],
  "perPrompt": [{"prompt": 1, "note": "what happened on this prompt"}],
  "confidence": "low" | "medium" | "high",
  "caveats": ["anything that limits how far to trust this"]
}
"verdict" describes the ${OTHER} side relative to the ${BASE} side.`;

  const raw = await askJson(input.judge, prompt, input.signal);
  const verdicts = ['better', 'worse', 'mixed', 'no_clear_difference'] as const;
  return {
    headline: String(raw.headline ?? ''),
    verdict: verdicts.includes(raw.verdict) ? raw.verdict : 'mixed',
    gains: strings(raw.gains),
    losses: strings(raw.losses),
    perPrompt: Array.isArray(raw.perPrompt)
      ? raw.perPrompt.map((p: any) => ({ prompt: Number(p?.prompt) || 0, note: String(p?.note ?? '') })).filter((p: any) => p.note)
      : [],
    confidence: level(raw.confidence),
    caveats: strings(raw.caveats),
  };
}
