import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Message, ModelClient, Part, RunResult, Skill, ToolCallRecord, ToolHost, ToolSpec } from './types';

const MAX_TOOL_RESULT_CHARS = 30_000;

const BASE_INSTRUCTIONS =
  "You are a capable AI assistant. Answer the user's request as well as you can. " +
  'You may call the tools you are given when they help; if you have no tools, answer from your own knowledge. ' +
  'When you are finished, reply with your final answer for the user.';

const LOAD_SKILL: ToolSpec = {
  name: 'load_skill',
  description: "Load a skill's full instructions. Call this before working on a task that matches the skill's description.",
  inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'The skill name' } }, required: ['name'] },
};

const READ_SKILL_FILE: ToolSpec = {
  name: 'read_skill_file',
  description: "Read a file that a loaded skill's instructions refer to, by its path relative to the skill folder.",
  inputSchema: {
    type: 'object',
    properties: { name: { type: 'string', description: 'The skill name' }, path: { type: 'string', description: 'Relative file path' } },
    required: ['name', 'path'],
  },
};

/** The instructions every variant gets. Skills are advertised by name and description only, as Copilot does. */
export function buildInstructions(skills: Skill[]): string {
  if (skills.length === 0) return BASE_INSTRUCTIONS;
  const list = skills.map((s) => `- ${s.name}: ${s.description || '(no description)'}`).join('\n');
  return (
    BASE_INSTRUCTIONS +
    '\n\n## Skills\n' +
    'You have skills: packaged instructions for particular kinds of task. Before working on a task that matches ' +
    "a skill's description, call `load_skill` with its name and follow what it says. Read files a skill refers to " +
    'with `read_skill_file`.\n\nAvailable skills:\n' +
    list
  );
}

function runSkillTool(name: string, input: any, skills: Skill[], loaded: Set<string>): string {
  const skill = skills.find((s) => s.name === input?.name);
  if (!skill) throw new Error(`Unknown skill "${input?.name}". Available: ${skills.map((s) => s.name).join(', ')}`);
  if (name === LOAD_SKILL.name) {
    loaded.add(skill.name);
    const files = skill.files.length ? `\n\nFiles in this skill:\n${skill.files.map((f) => `- ${f}`).join('\n')}` : '';
    return skill.body + files;
  }
  const rel = String(input?.path ?? '');
  const full = path.resolve(skill.dir, rel);
  if (!full.startsWith(path.resolve(skill.dir) + path.sep)) throw new Error('Path is outside the skill folder.');
  return fs.readFileSync(full, 'utf8');
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + `\n…[truncated, ${s.length - n} more characters]` : s);

async function tokens(model: ModelClient, text: string): Promise<number> {
  try {
    return await model.countTokens(text);
  } catch {
    return Math.ceil(text.length / 4);
  }
}

export interface RunInput {
  model: ModelClient;
  host: ToolHost;
  prompt: string;
  tools: ToolSpec[];
  skills: Skill[];
  maxTurns: number;
  signal: AbortSignal;
}

/**
 * Runs one conversation to completion: send the prompt, execute any tool calls the model makes,
 * feed the results back, and repeat until the model answers without calling a tool.
 */
export async function runOnce(input: RunInput): Promise<Omit<RunResult, 'variantId' | 'promptIndex' | 'trial'>> {
  const { model, host, skills, signal } = input;
  const tools = skills.length ? [...input.tools, LOAD_SKILL, READ_SKILL_FILE] : input.tools;
  const messages: Message[] = [
    { role: 'user', parts: [{ type: 'text', text: `${buildInstructions(skills)}\n\n---\n\n${input.prompt}` }] },
  ];
  const toolCalls: ToolCallRecord[] = [];
  const loaded = new Set<string>();
  const started = Date.now();
  let turns = 0;
  let answer = '';
  let allText = '';
  let stopped: RunResult['stopped'] = 'done';
  let error: string | undefined;

  try {
    for (;;) {
      if (signal.aborted) {
        stopped = 'cancelled';
        break;
      }
      turns++;
      let text = '';
      const calls: Extract<Part, { type: 'toolCall' }>[] = [];
      for await (const part of model.send(messages, tools, signal)) {
        if (part.type === 'text') text += part.text;
        else calls.push(part);
      }
      allText += text;
      if (text.trim()) answer = text;
      const assistantParts: Part[] = [];
      if (text) assistantParts.push({ type: 'text', text });
      assistantParts.push(...calls);
      messages.push({ role: 'assistant', parts: assistantParts });
      if (calls.length === 0) break;

      const results: Part[] = [];
      for (const call of calls) {
        const t0 = Date.now();
        let result: string;
        let isError = false;
        try {
          result =
            skills.length && (call.name === LOAD_SKILL.name || call.name === READ_SKILL_FILE.name)
              ? runSkillTool(call.name, call.input, skills, loaded)
              : await host.invoke(call.name, call.input, signal);
        } catch (e) {
          isError = true;
          result = `Tool error: ${e instanceof Error ? e.message : String(e)}`;
        }
        toolCalls.push({
          name: call.name,
          input: call.input,
          resultChars: result.length,
          resultPreview: clip(result, 600),
          isError,
          durationMs: Date.now() - t0,
        });
        results.push({ type: 'toolResult', callId: call.callId, text: clip(result, MAX_TOOL_RESULT_CHARS), isError });
      }
      messages.push({ role: 'user', parts: results });

      if (turns >= input.maxTurns) {
        stopped = 'maxTurns';
        break;
      }
    }
  } catch (e) {
    if (signal.aborted) stopped = 'cancelled';
    else {
      stopped = 'error';
      error = e instanceof Error ? e.message : String(e);
    }
  }

  const transcript = messages
    .flatMap((m) => m.parts)
    .map((p) => (p.type === 'text' ? p.text : p.type === 'toolCall' ? JSON.stringify(p.input) : p.text))
    .join('\n');
  return {
    answer: answer.trim(),
    toolCalls,
    skillsLoaded: [...loaded],
    turns,
    durationMs: Date.now() - started,
    answerTokens: await tokens(model, allText),
    contextTokens: await tokens(model, transcript),
    stopped,
    error,
  };
}
