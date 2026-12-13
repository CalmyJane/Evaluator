import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { runOnce } from '../src/core/agentLoop';
import { groupTools, mcpToolPrefixes, parseSkillFile, readServerNames, scanSkills } from '../src/core/discovery';
import { planExperiment, runExperiment, validate } from '../src/core/experiment';
import { extractJson } from '../src/core/judge';
import { toMarkdown } from '../src/core/report';
import type { Catalog, ExperimentConfig, Message, ModelClient, Progress, StreamPart, ToolHost, ToolSpec } from '../src/core/types';

const tool = (name: string): ToolSpec => ({ name, description: `does ${name}` });
const textOf = (m: Message[]) => m.flatMap((x) => x.parts).map((p) => (p.type === 'text' ? p.text : p.type === 'toolResult' ? p.text : '')).join('\n');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'evaluator-'));

/** A model that looks things up when it has the docs tool and loads a skill when it has one. */
function fakeModel(id: string, opts: { failWithTools?: boolean } = {}): ModelClient {
  return {
    info: { id, name: id.toUpperCase(), vendor: 'fake', family: 'fake', maxInputTokens: 1000 },
    async *send(messages, tools): AsyncIterable<StreamPart> {
      const all = textOf(messages);
      if (all.includes('impartial evaluator')) {
        const a = /<response_A>([\s\S]*?)<\/response_A>/.exec(all)![1];
        const b = /<response_B>([\s\S]*?)<\/response_B>/.exec(all)![1];
        const good = (s: string) => s.includes('DETAIL');
        const winner = good(a) === good(b) ? 'tie' : good(a) ? 'A' : 'B';
        const s = (x: string) => (good(x) ? 5 : 2);
        const scores = Object.fromEntries(['relevance', 'completeness', 'specificity', 'accuracy', 'clarity'].map((c) => [c, { A: s(a), B: s(b) }]));
        yield { type: 'text', text: '```json\n' + JSON.stringify({ scores, winner, confidence: 'high', differences: ['one cites detail'], strengths_A: [], weaknesses_A: [], strengths_B: [], weaknesses_B: [], reasoning: 'r' }) + '\n```' };
        return;
      }
      if (all.includes('A/B test')) {
        yield { type: 'text', text: JSON.stringify({ headline: 'It helped.', verdict: 'better', gains: ['more detail'], losses: ['slower'], perPrompt: [{ prompt: 1, note: 'better' }], confidence: 'medium', caveats: ['small sample'] }) };
        return;
      }
      const hasResult = messages.some((m) => m.parts.some((p) => p.type === 'toolResult'));
      const docs = tools.find((t) => t.name === 'mcp_docs_search');
      const skill = tools.find((t) => t.name === 'load_skill');
      if (opts.failWithTools && tools.length) throw new Error('quota exceeded');
      if (!hasResult && docs) {
        yield { type: 'text', text: 'Let me look that up.' };
        yield { type: 'toolCall', callId: 'c1', name: docs.name, input: { q: 'x' } };
      } else if (!hasResult && skill) {
        yield { type: 'toolCall', callId: 'c1', name: 'load_skill', input: { name: 'style' } };
      } else if (hasResult) {
        yield { type: 'text', text: `Answer with DETAIL from: ${all.split('\n').pop()}` };
      } else {
        yield { type: 'text', text: 'A generic answer.' };
      }
    },
    countTokens: async (t) => t.length,
  };
}

const host: ToolHost = { invoke: async (name) => `result of ${name}` };

function catalog(skillDir?: string): Catalog {
  return {
    models: [fakeModel('m1').info, fakeModel('m2').info],
    groups: groupTools([tool('mcp_docs_search'), tool('copilot_readFile')], [{ name: 'docs', source: '.vscode/mcp.json' }]),
    skills: skillDir ? scanSkills([{ dir: skillDir, source: '.github/skills' }]) : [],
    notes: [],
    diagnostics: [],
  };
}

const baseConfig: ExperimentConfig = {
  prompts: ['How do I configure X?', 'Say hello.'],
  modelIds: ['m1'],
  judgeModelId: 'm2',
  states: { 'mcp:docs': 'test' },
  trials: 2,
  includeCombined: false,
  maxTurns: 5,
  concurrency: 2,
  seed: 7,
};

test('groupTools follows the editor naming rule for MCP tools and lists other tools one by one', () => {
  assert.deepEqual(mcpToolPrefixes('My Docs.Server v2').slice(0, 2), ['mcp_my_docs_serve_', 'mcp_my_docs_serv2_']);
  const groups = groupTools(
    [tool('mcp_my-server_do_thing'), tool('mcp_my_list'), tool('mcp_a_very_long_s_run'), tool('mcp_my2_other'), tool('mcp_unknown_x'), tool('copilot_readFile'), tool('plain')],
    [{ name: 'my-server', source: 'a' }, { name: 'my', source: 'b' }, { name: 'A very long server name', source: 'c' }, { name: 'idle', source: 'd' }, { name: 'my', source: 'e' }],
  );
  const byId = Object.fromEntries(groups.map((g) => [g.id, g]));
  assert.deepEqual(byId['mcp:my-server'].tools.map((t) => t.name), ['mcp_my-server_do_thing']);
  assert.deepEqual(byId['mcp:my'].tools.map((t) => t.name), ['mcp_my_list', 'mcp_my2_other']);
  assert.equal(byId['mcp:A very long server name'].tools.length, 1);
  assert.equal(byId['mcp:unknown'].tools.length, 1);
  assert.equal(byId['mcp:idle'].tools.length, 0);
  assert.match(byId['mcp:idle'].detail!, /no tools visible/);
  assert.equal(byId['tool:copilot_readFile'].kind, 'tools');
  assert.equal(byId['tool:plain'].tools[0].name, 'plain');
  assert.equal(groups[0].kind, 'mcp');
});

test('readServerNames reads both layouts and tolerates comments', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'a.json'), '{\n // comment\n "servers": {"github": {"type": "http"}},\n}');
  fs.writeFileSync(path.join(dir, 'b.json'), '{"mcpServers": {"docs": {}}}');
  assert.deepEqual(readServerNames(path.join(dir, 'a.json'), 'a').map((s) => s.name), ['github']);
  assert.deepEqual(readServerNames(path.join(dir, 'b.json'), 'b').map((s) => s.name), ['docs']);
  assert.deepEqual(readServerNames(path.join(dir, 'missing.json'), 'c'), []);
});

test('skills are parsed from SKILL.md folders', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'style', 'refs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'style', 'SKILL.md'), '---\nname: style\ndescription: >\n  House style.\n  Use for docs.\n---\n\n# Style\nBe brief.');
  fs.writeFileSync(path.join(dir, 'style', 'refs', 'words.md'), 'avoid: utilize');
  fs.mkdirSync(path.join(dir, 'not-a-skill'));
  const skills = scanSkills([{ dir, source: 'x' }, { dir: path.join(dir, 'nope'), source: 'y' }]);
  assert.equal(skills.length, 1);
  assert.equal(skills[0].description, 'House style. Use for docs.');
  assert.equal(skills[0].body, '# Style\nBe brief.');
  assert.deepEqual(skills[0].files, ['refs/words.md']);
  assert.equal(parseSkillFile('no frontmatter', 'folder')!.name, 'folder');
});

test('extractJson handles fences, prose and braces inside strings', () => {
  assert.deepEqual(extractJson('Here:\n```json\n{"a": "x } y", "b": {"c": 1}}\n```\nDone'), { a: 'x } y', b: { c: 1 } });
  assert.throws(() => extractJson('nothing'));
});

test('runOnce executes tool calls and returns the final answer', async () => {
  const r = await runOnce({ model: fakeModel('m1'), host, prompt: 'q', tools: [tool('mcp_docs_search')], skills: [], maxTurns: 5, signal: new AbortController().signal });
  assert.equal(r.stopped, 'done');
  assert.equal(r.turns, 2);
  assert.deepEqual(r.toolCalls.map((c) => c.name), ['mcp_docs_search']);
  assert.match(r.answer, /DETAIL from: result of mcp_docs_search/);
});

test('runOnce serves skills through load_skill and stops at the turn limit', async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'style'));
  fs.writeFileSync(path.join(dir, 'style', 'SKILL.md'), '---\nname: style\ndescription: d\n---\nBe brief.');
  const skills = scanSkills([{ dir, source: 'x' }]);
  const r = await runOnce({ model: fakeModel('m1'), host, prompt: 'q', tools: [], skills, maxTurns: 5, signal: new AbortController().signal });
  assert.deepEqual(r.skillsLoaded, ['style']);
  assert.match(r.answer, /DETAIL from: Be brief\./);

  const limited = await runOnce({ model: fakeModel('m1'), host, prompt: 'q', tools: [tool('mcp_docs_search')], skills: [], maxTurns: 1, signal: new AbortController().signal });
  assert.equal(limited.stopped, 'maxTurns');

  const failing: ToolHost = { invoke: async () => { throw new Error('server down'); } };
  const withError = await runOnce({ model: fakeModel('m1'), host: failing, prompt: 'q', tools: [tool('mcp_docs_search')], skills: [], maxTurns: 5, signal: new AbortController().signal });
  assert.equal(withError.toolCalls[0].isError, true);
  assert.equal(withError.stopped, 'done');
});

test('planExperiment builds baseline, one variant per tested item, combined and model comparisons', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'style'));
  fs.writeFileSync(path.join(dir, 'style', 'SKILL.md'), '---\nname: style\ndescription: d\n---\nx');
  const cat = catalog(dir);
  const plan = planExperiment({ ...baseConfig, modelIds: ['m1', 'm2'], includeCombined: true, states: { 'mcp:docs': 'test', 'skill:style': 'test', 'tool:copilot_readFile': 'on', 'mcp:gone': 'test' } }, cat);
  assert.equal(plan.variants.length, 8);
  assert.deepEqual(plan.variants[0].itemIds, ['tool:copilot_readFile']);
  assert.deepEqual(plan.variants[3].itemIds, ['tool:copilot_readFile', 'mcp:docs', 'skill:style']);
  assert.equal(plan.comparisons.filter((c) => c.kind === 'feature').length, 6);
  assert.equal(plan.comparisons.filter((c) => c.kind === 'model').length, 1);
  assert.equal(plan.comparisons[0].otherLabel, 'with the "docs" MCP server (M1)');
  assert.match(validate({ ...baseConfig, states: {} }, cat).join(' '), /Nothing to compare/);
  assert.deepEqual(validate(baseConfig, cat), []);
});

test('runExperiment: the blind judge credits the right side whichever answer is shown first', async () => {
  const events: Progress[] = [];
  const models = new Map([['m1', fakeModel('m1')], ['m2', fakeModel('m2')]]);
  const report = await runExperiment(baseConfig, { models, host, catalog: catalog(), onProgress: (p) => events.push(p), signal: new AbortController().signal });
  const c = report.comparisons[0];
  assert.equal(report.runs.length, 8);
  assert.equal(c.stats.judged, 4);
  assert.equal(c.stats.otherWins, 4);
  assert.equal(c.stats.meanScores.accuracy.other, 5);
  assert.equal(c.stats.meanScores.accuracy.base, 2);
  assert.ok(new Set(c.judgments.map((j) => j.shownFirst)).size === 2, 'both orders should occur with this seed');
  assert.equal(c.synthesis?.verdict, 'better');
  const withServer = report.variants.find((v) => !v.isBaseline)!;
  assert.equal(withServer.metrics.meanToolCalls, 1);
  assert.deepEqual(withServer.metrics.toolUse, { mcp_docs_search: 4 });
  assert.deepEqual(events.find((e) => e.type === 'plan'), { type: 'plan', totalRuns: 8, totalJudgments: 4 });
  const md = toMarkdown(report);
  assert.match(md, /## Effect of the "docs" MCP server/);
  assert.match(md, /\*\*with the "docs" MCP server\*\* better in 4/);
  assert.match(md, /\| accuracy \| 2\.0 \| 5\.0 \| \+3\.0 \|/);
});

test('runExperiment: failed runs are reported and not judged', async () => {
  const models = new Map([['m1', fakeModel('m1', { failWithTools: true })], ['m2', fakeModel('m2')]]);
  const report = await runExperiment({ ...baseConfig, trials: 1 }, { models, host, catalog: catalog(), onProgress: () => {}, signal: new AbortController().signal });
  const c = report.comparisons[0];
  assert.equal(c.stats.judged, 0);
  assert.equal(c.stats.notJudged, 2);
  assert.equal(c.synthesis, undefined);
  assert.equal(report.variants[1].metrics.failed, 2);
  assert.match(toMarkdown(report), /No pair could be judged/);
});

test('runExperiment: cancelling stops before judging', async () => {
  const ac = new AbortController();
  const models = new Map([['m1', fakeModel('m1')], ['m2', fakeModel('m2')]]);
  const report = await runExperiment(baseConfig, { models, host, catalog: catalog(), onProgress: (p) => { if (p.type === 'runEnd') ac.abort(); }, signal: ac.signal });
  assert.equal(report.cancelled, true);
  assert.equal(report.comparisons[0].judgments.length, 0);
});
