// Runs inside VS Code's extension host: checks the extension loads, opens, and discovers the fixture workspace.
const assert = require('node:assert/strict');
const vscode = require('vscode');

exports.run = async () => {
  const ext = vscode.extensions.getExtension('calmyjane.evaluator');
  assert.ok(ext, 'extension is installed');
  await vscode.commands.executeCommand('evaluator.open');
  assert.equal(ext.isActive, true);
  assert.ok(vscode.window.tabGroups.all.some((g) => g.tabs.some((t) => t.label === 'Evaluator')), 'panel is open');

  const catalog = await ext.exports.getCatalog();
  const server = catalog.groups.find((g) => g.id === 'mcp:docs-server');
  assert.ok(server, 'configured MCP server is listed');
  assert.match(server.detail, /\.vscode\/mcp\.json/);
  const skill = catalog.skills.find((s) => s.id === 'skill:style');
  assert.ok(skill, 'workspace skill is listed');
  assert.equal(skill.description, 'House style for docs.');
  assert.equal(skill.body, 'Be brief.');
  console.log(`[evaluator] ok: ${catalog.groups.length} tool items, ${catalog.skills.length} skills, ${catalog.models.length} models`);
};
