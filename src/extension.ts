import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { groupTools, readServerNames, scanSkills, type ConfiguredServer } from './core/discovery';
import { runExperiment } from './core/experiment';
import { toMarkdown } from './core/report';
import type { Catalog, ExperimentConfig, ModelClient } from './core/types';
import { toolHost, wrapModel } from './vscodeAdapter';

const LAST_CONFIG_KEY = 'evaluator.lastConfig';

export function activate(context: vscode.ExtensionContext) {
  context.subscriptions.push(vscode.commands.registerCommand('evaluator.open', () => EvaluatorPanel.show(context)));
  // Exposed so other extensions and integration tests can see what was discovered.
  return { getCatalog: async (): Promise<Catalog> => (await buildCatalog(context)).catalog };
}

export function deactivate(): void {}

const expandHome = (p: string) => (p === '~' || p.startsWith('~/') || p.startsWith('~\\') ? path.join(os.homedir(), p.slice(2)) : p);

/** Collects what is installed: chat models, tools (grouped by MCP server), and skills. */
async function buildCatalog(context: vscode.ExtensionContext): Promise<{ catalog: Catalog; models: Map<string, ModelClient> }> {
  const notes: string[] = [];
  const chatModels = await vscode.lm.selectChatModels();
  const models = new Map(chatModels.map((m) => [m.id, wrapModel(m)]));
  if (chatModels.length === 0) {
    notes.push('No language models are available yet. Sign in to GitHub Copilot, check that Copilot Chat answers, then press Refresh.');
  }

  const folders = vscode.workspace.workspaceFolders ?? [];
  const home = os.homedir();
  const userDir = path.resolve(context.globalStorageUri.fsPath, '..', '..');
  const copilotHome = process.env.COPILOT_HOME || path.join(home, '.copilot');
  const appData = process.env.APPDATA || (process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : path.join(home, '.config'));

  // Every place VS Code can pick MCP servers up from that is a plain file.
  const configFiles: { file: string; source: string }[] = [];
  for (const f of folders) {
    configFiles.push({ file: path.join(f.uri.fsPath, '.vscode', 'mcp.json'), source: '.vscode/mcp.json' });
    configFiles.push({ file: path.join(f.uri.fsPath, '.mcp.json'), source: '.mcp.json' });
    configFiles.push({ file: path.join(f.uri.fsPath, '.cursor', 'mcp.json'), source: '.cursor/mcp.json' });
  }
  configFiles.push({ file: path.join(userDir, 'mcp.json'), source: 'user mcp.json' });
  try {
    for (const profile of fs.readdirSync(path.join(userDir, 'profiles'))) {
      configFiles.push({ file: path.join(userDir, 'profiles', profile, 'mcp.json'), source: 'profile mcp.json' });
    }
  } catch {
    // No extra profiles.
  }
  configFiles.push({ file: path.join(copilotHome, 'mcp-config.json'), source: '~/.copilot/mcp-config.json' });
  configFiles.push({ file: path.join(appData, 'Claude', 'claude_desktop_config.json'), source: 'Claude Desktop config' });
  configFiles.push({ file: path.join(home, '.cursor', 'mcp.json'), source: '~/.cursor/mcp.json' });
  configFiles.push({ file: path.join(home, '.codeium', 'windsurf', 'mcp_config.json'), source: 'Windsurf config' });

  const diagnostics: string[] = [`VS Code ${vscode.version} on ${process.platform}${vscode.env.remoteName ? `, remote: ${vscode.env.remoteName}` : ''}`];
  const servers: ConfiguredServer[] = [];
  diagnostics.push('', 'MCP config files:');
  for (const { file, source } of configFiles) {
    const found = readServerNames(file, source);
    servers.push(...found);
    const state = fs.existsSync(file) ? (found.length ? `servers: ${found.map((x) => x.name).join(', ')}` : 'found, no servers in it') : 'not found';
    diagnostics.push(`  ${file} — ${state}`);
  }
  // Older setups keep servers in settings.json under "mcp".
  const legacy = vscode.workspace.getConfiguration('mcp').get<Record<string, unknown>>('servers');
  if (legacy && typeof legacy === 'object' && Object.keys(legacy).length) {
    for (const name of Object.keys(legacy)) servers.push({ name, source: 'settings.json' });
    diagnostics.push(`  settings.json "mcp.servers" — servers: ${Object.keys(legacy).join(', ')}`);
  }

  const tools = vscode.lm.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema ?? undefined }));
  const groups = groupTools(tools, servers);

  const providers = vscode.extensions.all.flatMap((e) =>
    ((e.packageJSON?.contributes?.mcpServerDefinitionProviders ?? []) as { id?: string; label?: string }[]).map((p) => `${p.label ?? p.id} (${e.id})`),
  );
  const mcpTools = tools.filter((t) => t.name.toLowerCase().startsWith('mcp_')).map((t) => t.name);
  const chat = vscode.workspace.getConfiguration('chat');
  diagnostics.push(
    '',
    `Extensions that provide MCP servers: ${providers.join(', ') || 'none'}`,
    `Settings: chat.mcp.access=${JSON.stringify(chat.get('mcp.access'))}, chat.mcp.discovery.enabled=${JSON.stringify(chat.get('mcp.discovery.enabled'))}, chat.mcp.autostart=${JSON.stringify(chat.get('mcp.autostart'))}`,
    '',
    `Tools visible to extensions: ${tools.length}, of which MCP tools: ${mcpTools.length}`,
    ...mcpTools.map((n) => `  ${n}`),
    '',
    'Other tools:',
    `  ${tools.filter((t) => !t.name.toLowerCase().startsWith('mcp_')).map((t) => t.name).join(', ') || 'none'}`,
  );

  const locations: { dir: string; source: string }[] = [];
  for (const f of folders) {
    for (const rel of ['.github/skills', '.claude/skills', '.agents/skills']) locations.push({ dir: path.join(f.uri.fsPath, rel), source: rel });
  }
  for (const rel of ['.copilot/skills', '.claude/skills', '.agents/skills']) {
    locations.push({ dir: path.join(home, rel), source: `~/${rel}` });
  }
  const extra = vscode.workspace.getConfiguration('chat').get<unknown>('agentSkillsLocations');
  const extraPaths = Array.isArray(extra)
    ? extra.map(String)
    : extra && typeof extra === 'object'
      ? Object.entries(extra).filter(([, on]) => on !== false).map(([p]) => p)
      : [];
  for (const p of extraPaths) {
    const expanded = expandHome(p);
    if (path.isAbsolute(expanded)) locations.push({ dir: expanded, source: p });
    else for (const f of folders) locations.push({ dir: path.join(f.uri.fsPath, expanded), source: p });
  }
  const skills = scanSkills(locations);

  return { catalog: { models: chatModels.map((m) => models.get(m.id)!.info), groups, skills, notes, diagnostics }, models };
}

class EvaluatorPanel {
  private static current: EvaluatorPanel | undefined;

  static show(context: vscode.ExtensionContext): void {
    if (EvaluatorPanel.current) EvaluatorPanel.current.panel.reveal();
    else EvaluatorPanel.current = new EvaluatorPanel(context);
  }

  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  private catalog: Catalog = { models: [], groups: [], skills: [], notes: [], diagnostics: [] };
  private models = new Map<string, ModelClient>();
  private running: AbortController | undefined;

  private constructor(private readonly context: vscode.ExtensionContext) {
    const media = vscode.Uri.joinPath(context.extensionUri, 'media');
    this.panel = vscode.window.createWebviewPanel('evaluator', 'Evaluator', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [media],
    });
    this.panel.webview.html = this.html(media);
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    // Tools register over time and servers get started; pick that up when the panel comes back into view.
    this.panel.onDidChangeViewState((e) => e.webviewPanel.visible && !this.running && void this.sendCatalog(), null, this.disposables);
    this.panel.webview.onDidReceiveMessage((msg) => this.onMessage(msg), null, this.disposables);
    // Models can appear after the panel opens (for example once Copilot finishes signing in).
    this.disposables.push(vscode.lm.onDidChangeChatModels(() => void this.sendCatalog()));
  }

  private dispose(): void {
    this.running?.abort();
    EvaluatorPanel.current = undefined;
    for (const d of this.disposables) d.dispose();
  }

  private html(media: vscode.Uri): string {
    const nonce = crypto.randomBytes(16).toString('base64');
    const uri = (file: string) => this.panel.webview.asWebviewUri(vscode.Uri.joinPath(media, file));
    const csp = `default-src 'none'; style-src ${this.panel.webview.cspSource}; script-src 'nonce-${nonce}';`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${uri('panel.css')}">
<title>Evaluator</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${uri('panel.js')}"></script>
</body>
</html>`;
  }

  private post(message: unknown): void {
    void this.panel.webview.postMessage(message);
  }

  private async onMessage(msg: any): Promise<void> {
    try {
      if (msg.type === 'ready' || msg.type === 'refresh') await this.sendCatalog();
      else if (msg.type === 'run') await this.run(msg.config);
      else if (msg.type === 'cancel') this.running?.abort();
      else if (msg.type === 'copy') await vscode.env.clipboard.writeText(String(msg.text));
      else if (msg.type === 'openFile') await vscode.commands.executeCommand('markdown.showPreview', vscode.Uri.file(msg.path));
      else if (msg.type === 'revealFile') await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(msg.path));
    } catch (e) {
      this.post({ type: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  }

  private async sendCatalog(): Promise<void> {
    ({ catalog: this.catalog, models: this.models } = await buildCatalog(this.context));
    const brief = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
    this.post({
      type: 'init',
      catalog: {
        models: this.catalog.models,
        notes: this.catalog.notes,
        diagnostics: this.catalog.diagnostics,
        groups: this.catalog.groups.map((g) => ({
          id: g.id,
          kind: g.kind,
          label: g.label,
          detail: g.detail ? brief(g.detail, 240) : undefined,
          tools: g.tools.map((t) => ({ name: t.name, description: brief(t.description ?? '', 240) })),
        })),
        skills: this.catalog.skills.map((s) => ({ id: s.id, name: s.name, description: brief(s.description, 400), source: s.source })),
      },
      saved: this.context.globalState.get<ExperimentConfig>(LAST_CONFIG_KEY),
    });
  }

  private async run(config: ExperimentConfig): Promise<void> {
    if (this.running) return;
    await this.context.globalState.update(LAST_CONFIG_KEY, config);
    this.running = new AbortController();
    try {
      const report = await runExperiment(config, {
        models: this.models,
        host: toolHost,
        catalog: this.catalog,
        signal: this.running.signal,
        onProgress: (progress) => this.post({ type: 'progress', progress }),
      });
      const stamp = report.createdAt.replace(/[:.]/g, '-').slice(0, 19);
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const dir = root ? path.join(root, '.evaluator', stamp) : path.join(this.context.globalStorageUri.fsPath, 'runs', stamp);
      await fs.promises.mkdir(dir, { recursive: true });
      const markdown = path.join(dir, 'report.md');
      await fs.promises.writeFile(markdown, toMarkdown(report));
      await fs.promises.writeFile(path.join(dir, 'results.json'), JSON.stringify({ config, report }, null, 2));
      this.post({ type: 'done', report, files: { dir, markdown } });
    } catch (e) {
      this.post({ type: 'error', message: e instanceof Error ? e.message : String(e) });
    } finally {
      this.running = undefined;
    }
  }
}
