# Evaluator

A VS Code extension that shows what an MCP server or a skill actually changes about an assistant's answers.

You pick the servers and skills to test, write a few prompts, and it runs every prompt with and without each one through the models of your GitHub Copilot login. A judge model then compares the answers blind, and you get a plain-language account of what got better and what got worse, with the numbers behind it.

## Install

```bash
npm install
```

```bash
npm run package
```

```bash
code --install-extension evaluator-0.1.3.vsix
```

Needs VS Code 1.102 or later with GitHub Copilot signed in.

## Use

1. Run **Evaluator: Open Evaluator** from the Command Palette.
2. The panel lists your MCP servers, skills and built-in tools. Set each to:
   - **Test**: compared with and without
   - **Keep on**: active in every run
   - **Off**: never active
3. Choose the model to test and a judge model. Choose several test models to compare them with each other as well.
4. Enter prompts. Use a few the server or skill should help with, and one it should not affect.
5. Press **Run comparison**. VS Code asks once for permission to use language models.

The first time, start your MCP servers in VS Code (**MCP: List Servers**) so their tools are visible, then press **Refresh**.

Each run saves `report.md` and `results.json` under `.evaluator/` in your workspace.

## What you get

For each tested item:

- a one-sentence headline and a verdict (better, worse, mixed, no clear difference)
- what got better and what got worse or is missing, citing prompts
- a tally of blind verdicts across all prompts and trials
- mean scores for relevance, completeness, specificity, accuracy and clarity
- measurements: time, tool calls, answer length, context used, which tools and skills were actually used
- every answer and every individual verdict, for checking

## How it works

- **Setups.** Per model: a baseline with only the "keep on" items, plus one setup per tested item. Everything else is identical, so a difference in answers comes from the tested item or from run-to-run variation.
- **Trials.** Each setup runs each prompt several times, because answers vary. Two or more trials show whether a difference is consistent.
- **Blind judging.** The judge sees two answers labelled A and B in random order and nothing about the setups. Deterministic measurements are reported next to its verdicts.
- **MCP servers** are reached through VS Code: the extension calls the same tools Copilot sees (`vscode.lm.tools`), so servers use your existing configuration and sign-ins.
- **Skills** are found in `.github/skills`, `.claude/skills` and `.agents/skills` in the workspace, and `~/.copilot/skills`, `~/.claude/skills` and `~/.agents/skills`. The model sees each skill's name and description and loads the instructions on demand.

## Limits

- Runs use this extension's own tool loop, not Copilot's agent mode. Copilot adds its own system prompt and built-in tools, so results show what a server or skill contributes rather than exactly how Copilot Chat will behave.
- The judge reads only the final answers. It cannot check facts that came from a tool.
- Tools are really executed. Leave servers that change or delete things off unless that is what you want to test.
- Every model request counts against your Copilot allowance. The panel shows how many conversations a run needs before you start.
- A few prompts and trials are a small sample. Treat a 2–1 result as a hint, not a finding.

## Development

```bash
npm test
```

runs the core logic against a stand-in model.

```bash
npm run test:vscode
```

downloads VS Code and checks that the extension loads and discovers a fixture workspace (on Linux without a display, prefix with `xvfb-run -a`).

`src/core` holds everything that does not depend on VS Code (discovery, run loop, judging, report); `src/extension.ts` and `src/vscodeAdapter.ts` connect it to the editor; `media/` is the panel.
