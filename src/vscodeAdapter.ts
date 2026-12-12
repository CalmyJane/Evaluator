import * as vscode from 'vscode';
import type { Message, ModelClient, StreamPart, ToolHost, ToolSpec } from './core/types';

function toVsMessage(m: Message): vscode.LanguageModelChatMessage {
  if (m.role === 'assistant') {
    const parts: (vscode.LanguageModelTextPart | vscode.LanguageModelToolCallPart)[] = [];
    for (const p of m.parts) {
      if (p.type === 'text') parts.push(new vscode.LanguageModelTextPart(p.text));
      else if (p.type === 'toolCall') parts.push(new vscode.LanguageModelToolCallPart(p.callId, p.name, (p.input ?? {}) as object));
    }
    return vscode.LanguageModelChatMessage.Assistant(parts);
  }
  const parts: (vscode.LanguageModelTextPart | vscode.LanguageModelToolResultPart)[] = [];
  for (const p of m.parts) {
    if (p.type === 'text') parts.push(new vscode.LanguageModelTextPart(p.text));
    else if (p.type === 'toolResult') parts.push(new vscode.LanguageModelToolResultPart(p.callId, [new vscode.LanguageModelTextPart(p.text)]));
  }
  return vscode.LanguageModelChatMessage.User(parts);
}

function linkAbort(signal: AbortSignal): vscode.CancellationTokenSource {
  const cts = new vscode.CancellationTokenSource();
  if (signal.aborted) cts.cancel();
  else signal.addEventListener('abort', () => cts.cancel(), { once: true });
  return cts;
}

/** Wraps one of the editor's chat models (for example a Copilot model) behind the core interface. */
export function wrapModel(model: vscode.LanguageModelChat): ModelClient {
  return {
    info: { id: model.id, name: model.name, vendor: model.vendor, family: model.family, maxInputTokens: model.maxInputTokens },
    async *send(messages: Message[], tools: ToolSpec[], signal: AbortSignal): AsyncIterable<StreamPart> {
      const cts = linkAbort(signal);
      try {
        const response = await model.sendRequest(
          messages.map(toVsMessage),
          {
            justification: 'Evaluator runs your test prompts and judges the answers.',
            tools: tools.length ? tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) : undefined,
          },
          cts.token,
        );
        for await (const part of response.stream) {
          if (part instanceof vscode.LanguageModelTextPart) yield { type: 'text', text: part.value };
          else if (part instanceof vscode.LanguageModelToolCallPart) yield { type: 'toolCall', callId: part.callId, name: part.name, input: part.input };
        }
      } finally {
        cts.dispose();
      }
    },
    countTokens: (text: string) => Promise.resolve(model.countTokens(text)),
  };
}

function partToText(part: unknown): string {
  if (part instanceof vscode.LanguageModelTextPart) return part.value;
  const p = part as { value?: unknown; data?: unknown; mimeType?: string };
  // Data parts (newer editors): decode text-like payloads, describe the rest.
  if (p && p.data instanceof Uint8Array && typeof p.mimeType === 'string') {
    return /^(text\/|application\/json)/.test(p.mimeType) ? new TextDecoder().decode(p.data) : `[${p.mimeType} data, ${p.data.length} bytes]`;
  }
  if (p && typeof p.value === 'string') return p.value;
  try {
    return JSON.stringify(p?.value ?? part);
  } catch {
    return String(part);
  }
}

/** Executes tools registered in the editor, which includes the tools of running MCP servers. */
export const toolHost: ToolHost = {
  async invoke(name: string, input: unknown, signal: AbortSignal): Promise<string> {
    const cts = linkAbort(signal);
    try {
      const result = await vscode.lm.invokeTool(name, { input: (input ?? {}) as object, toolInvocationToken: undefined }, cts.token);
      return result.content.map(partToText).join('\n');
    } finally {
      cts.dispose();
    }
  },
};
