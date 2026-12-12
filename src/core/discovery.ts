import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseJsonc } from 'jsonc-parser';
import { parse as parseYaml } from 'yaml';
import type { Skill, ToolGroup, ToolSpec } from './types';

export interface ConfiguredServer {
  name: string;
  /** Human-readable config file location. */
  source: string;
}

/**
 * The prefixes VS Code gives the tools of an MCP server (taken from VS Code 1.150):
 * `mcp_` + the server name, lower-cased, with runs of other characters than `a-z 0-9 _ . -`
 * replaced by `_`, cut to 13 characters, + `_`. When two servers share a prefix, later ones get a
 * number before the final `_`. The tool id is prefix + tool name with `.` replaced by `_`.
 */
export function mcpToolPrefixes(serverName: string): string[] {
  const base = serverName.toLowerCase().replace(/[^a-z0-9_.-]+/g, '_').slice(0, 13);
  const out = [`mcp_${base}_`];
  for (let i = 2; i <= 9; i++) out.push(`mcp_${base.slice(0, 12)}${i}_`);
  return out.map((p) => p.replaceAll('.', '_'));
}

/** Reads MCP server names from one config file. Accepts both the `servers` and `mcpServers` layouts. */
export function readServerNames(file: string, source: string): ConfiguredServer[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const json = parseJsonc(text) as Record<string, unknown> | undefined;
  if (!json || typeof json !== 'object') return [];
  const out: ConfiguredServer[] = [];
  for (const key of ['servers', 'mcpServers']) {
    const servers = json[key];
    if (servers && typeof servers === 'object') {
      for (const name of Object.keys(servers)) out.push({ name, source });
    }
  }
  return out;
}

/**
 * Splits the editor's flat tool list into selectable items: one per MCP server (with all of its
 * tools), and one per built-in or extension tool.
 */
export function groupTools(tools: ToolSpec[], servers: ConfiguredServer[]): ToolGroup[] {
  const groups = new Map<string, ToolGroup>();
  const names = [...new Set(servers.map((s) => s.name))];
  // Configured servers always get a row, even when none of their tools are visible yet.
  for (const s of servers) {
    const id = `mcp:${s.name}`;
    if (!groups.has(id)) groups.set(id, { id, kind: 'mcp', label: s.name, detail: s.source, tools: [] });
  }
  // Exact prefixes first, longest first, so "my-server" wins over "my"; numbered ones only as a fallback.
  const exact = names.map((name) => ({ name, prefix: mcpToolPrefixes(name)[0] })).sort((a, b) => b.prefix.length - a.prefix.length);
  const numbered = names.flatMap((name) => mcpToolPrefixes(name).slice(1).map((prefix) => ({ name, prefix })));

  for (const tool of tools) {
    const lower = tool.name.toLowerCase();
    if (!lower.startsWith('mcp_')) {
      groups.set(`tool:${tool.name}`, { id: `tool:${tool.name}`, kind: 'tools', label: tool.name, detail: tool.description, tools: [tool] });
      continue;
    }
    const match = exact.find((c) => lower.startsWith(c.prefix)) ?? numbered.find((c) => lower.startsWith(c.prefix));
    // A server this extension has no config file for (for example one provided by another extension).
    const server = match?.name ?? lower.slice(4).split('_')[0] ?? 'unknown';
    const id = `mcp:${server}`;
    let group = groups.get(id);
    if (!group) {
      group = { id, kind: 'mcp', label: server, tools: [] };
      groups.set(id, group);
    }
    group.tools.push(tool);
  }

  for (const g of groups.values()) {
    g.tools.sort((a, b) => a.name.localeCompare(b.name));
    if (g.kind === 'mcp' && g.tools.length === 0) {
      g.detail = `${g.detail ?? 'configured'} · no tools visible: start the server in VS Code, then refresh`;
    }
  }
  return [...groups.values()].sort((a, b) =>
    a.kind === b.kind ? a.label.localeCompare(b.label) : a.kind === 'mcp' ? -1 : 1,
  );
}

/** Parses a SKILL.md into its frontmatter fields and body. Returns undefined if it has no usable name. */
export function parseSkillFile(text: string, fallbackName: string): { name: string; description: string; body: string } | undefined {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  let meta: Record<string, unknown> = {};
  let body = text;
  if (m) {
    try {
      const parsed = parseYaml(m[1]);
      if (parsed && typeof parsed === 'object') meta = parsed as Record<string, unknown>;
    } catch {
      // Broken frontmatter: fall back to the folder name and keep the whole file as the body.
    }
    body = m[2];
  }
  const name = String(meta.name ?? fallbackName).trim();
  if (!name) return undefined;
  const description = String(meta.description ?? '').trim();
  return { name, description, body: body.trim() };
}

function listFiles(dir: string, base = dir, out: string[] = [], depth = 0): string[] {
  if (depth > 4 || out.length > 200) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(full, base, out, depth + 1);
    else if (entry.name !== 'SKILL.md') out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

/** Finds skills in the given folders. Each skill is a subfolder containing SKILL.md. First location wins on duplicates. */
export function scanSkills(locations: { dir: string; source: string }[]): Skill[] {
  const found = new Map<string, Skill>();
  for (const { dir, source } of locations) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const skillDir = path.join(dir, entry.name);
      let text: string;
      try {
        text = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
      } catch {
        continue;
      }
      const parsed = parseSkillFile(text, entry.name);
      if (!parsed || found.has(parsed.name)) continue;
      let files: string[] = [];
      try {
        files = listFiles(skillDir);
      } catch {
        // Unreadable resources just are not offered to the model.
      }
      found.set(parsed.name, { id: `skill:${parsed.name}`, ...parsed, dir: skillDir, source, files });
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}
