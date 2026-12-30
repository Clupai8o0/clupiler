# Provider setup

Clupiler runs the coding agents installed on your computer and uses the logins they already have. You need one working agent to start. There are three ways to get one:

- [Install an agent Clupiler knows](#agents-clupiler-knows), such as Claude Code or Codex, and use the plan you pay for.
- [Connect a provider](#your-own-key-or-a-local-model) with your own API key, or run a local model.
- [Add another agent](#any-other-agent) that speaks the Agent Client Protocol (ACP).

## Agents Clupiler knows

Each link opens that agent’s own guide. The commands install it and sign you in.

- [Claude Code](https://claude.com/product/claude-code) - `claude auth login`
- [Codex](https://developers.openai.com/codex/cli) - `codex login`
- [Cursor CLI](https://cursor.com/cli) - `agent login`
- [Grok Build](https://docs.x.ai/build/overview) - `curl -fsSL https://x.ai/cli/install.sh | bash` then `grok login`
- [OpenCode](https://opencode.ai) - `opencode auth login`
- [Antigravity](https://antigravity.google/docs/cli-install) (macOS/Linux) - `curl -fsSL https://antigravity.google/cli/install.sh | bash`, then run `agy` once to sign in
- [Pi](https://pi.dev/) - `npm install -g @earendil-works/pi-coding-agent`
- [omp](https://omp.sh) - `curl -fsSL https://omp.sh/install | sh`
- [fx](https://fx.sh) - `curl -fsSL https://fx.sh/setup.sh | bash` then `fx login`
- [Hermes Agent](https://github.com/NousResearch/hermes-agent) - macOS/Linux: `curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash`; Windows PowerShell: `iex (irm https://hermes-agent.nousresearch.com/install.ps1)`; then run `hermes model`
- [Devin CLI](https://docs.devin.ai/cli) - macOS/Linux: `curl -fsSL https://cli.devin.ai/install.sh | bash` (or `brew install --cask devin-cli`); Windows PowerShell: `irm https://static.devin.ai/cli/setup.ps1 | iex`; then run `devin auth login` (Clupiler reuses that login)
- [DeepSeek Harness](https://platform.deepseek.com) - `npm install -g @deepseek-ai/dsh`, then run `dsh` once to sign in

Clupiler looks for each of these when it starts and shows the ones it finds. The setup guide has the install command for the rest. To hide an agent you have installed, turn it off in Settings → Accounts and agents.

## Your own key or a local model

Open Settings → Providers. Pick a provider, such as OpenRouter, Groq or Mistral, and paste your key. For a local model, start Ollama or LM Studio and Clupiler offers it on the same page. You can also add any address that speaks the OpenAI format.

These models run through [OpenCode](https://opencode.ai), a free agent, so install that first. You pick them under OpenCode in the model menu. Your keys go to OpenCode’s own store on that computer, and Clupiler keeps no copy.

## Any other agent

Open Settings → More agents. The page lists agents already on your computer and the public ACP registry. You can also type a command yourself.

- Clupiler shows you the exact command and runs it only after you approve it.
- An approval counts for one computer. Each other computer asks again.
- An agent from the registry is installed at one exact version. A download is checked against the registry's checksum. An npm or Python package is fetched by `npx` or `uvx`. Clupiler never updates an agent unless you say so.
- You only see the controls the agent says it supports.
- If the agent has a mode that asks before it acts, Clupiler switches to it unless the chat has full access. Some agents have none and edit files on their own. The chat tells you the first time Clupiler sees it.

Projects you mark as private never use your own keys, local models or added agents. They stay on Claude Code, Codex and Antigravity.

## Start a chat

Once an agent is ready, open a project folder in Clupiler, choose that agent, and send a message. For sessions on another machine, install and sign in to the agents on that machine as described in [remote access](remote-access.md).

To run Clupiler from a checkout, see [building from source](building.md). Return to the [README](../README.md) for desktop downloads.
