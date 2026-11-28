# OpenCode Provider Usage

See how much of your Claude or ChatGPT subscription limit you've used and when it resets, right in the OpenCode terminal sidebar.

![ChatGPT sidebar showing usage bars and reset times for 5-hour and weekly limits](docs/sidebar.png)

*Sample usage, not live account data.*

## Install

Requires OpenCode v2 (tested on v2.4.1). Clone or download this repo, then add its folder to the `plugins` array in `~/.config/opencode/cli.json`:

```json
{
  "plugins": ["/absolute/path/to/opencode-provider-usage"]
}
```

## Use

- **Claude:** Sign in to Claude Code. Select a Claude Agent model (`claude-agent`) or run `/claude-usage`.
- **ChatGPT:** Install Codex CLI and run `codex login` to sign in with ChatGPT. Select an OpenAI model (`openai`) or run `/chatgpt-usage`.
- Run `/provider-usage` to refresh the selected provider. The sidebar also refreshes automatically.

## Source and data

[`tui.tsx`](tui.tsx) renders the sidebar and reads the Claude Code login locally. It sends the token to Anthropic for usage and updates the local login when it refreshes the token. [`chatgpt.ts`](chatgpt.ts) asks the local Codex CLI for limits without reading its credentials. The plugin keeps usage results in memory and doesn't send telemetry.
