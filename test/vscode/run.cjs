// Downloads VS Code (once, ~350 MB) and runs suite.cjs in it. On Linux without a display: xvfb-run -a npm run test:vscode
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { runTests } = require('@vscode/test-electron');

const root = path.resolve(__dirname, '..', '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'evaluator-vscode-'));
runTests({
  extensionDevelopmentPath: root,
  extensionTestsPath: path.join(__dirname, 'suite.cjs'),
  launchArgs: [
    path.join(__dirname, 'workspace'),
    '--disable-workspace-trust',
    '--disable-gpu',
    `--user-data-dir=${path.join(scratch, 'user')}`,
    `--extensions-dir=${path.join(scratch, 'extensions')}`,
    ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
  ],
}).catch((e) => {
  console.error(e);
  process.exit(1);
});
