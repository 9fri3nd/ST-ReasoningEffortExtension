# ST-ReasoningEffortExtension

A SillyTavern UI extension and companion server plugin that adds per-source and per-model reasoning effort controls, custom API endpoint/auth overrides, and bidirectional wire-protocol translation across nine Chat Completion sources—without editing any SillyTavern core files.

## Supported Sources

OpenAI, Anthropic Claude, Google AI Studio, Google Vertex AI, Mistral AI, DeepSeek, xAI (Grok), Z.AI (GLM), and Moonshot (Kimi).

## Features

- **Reasoning Effort / Level Controls:** Supports OpenAI `reasoning_effort`, OpenAI Responses `reasoning` (`effort` + `summary`), nested `reasoning` (OpenRouter/NanoGPT style), Anthropic extended thinking (`budget_tokens`) and adaptive effort (`output_config.effort`), Google Gemini `thinkingConfig` (`thinkingLevel` / `thinkingBudget`, including `-1` dynamic budget), Google Interactions `thinking_level` (`low`/`medium`/`high`/`xhigh` + `thinking_summaries`), toggle `thinking.type` (DeepSeek/Z.AI/Moonshot), plus custom JSON merge/exclude patches.
- **API Endpoint & Auth Overrides:** Per-source and per-model custom base URLs (`append` or `exact` path mode), saved endpoint presets, custom headers, and selectable auth mode (keep SillyTavern vault key, custom API key with configurable header/query placement, or no auth), plus model discovery and Sync-to-ST connection support.
- **Multi-Protocol Wire Translation:** Switch any of the nine sources between `Native`, **OpenAI Chat Completions** (`/chat/completions`), **OpenAI Responses API** (`/responses`), **Anthropic Messages** (`/messages`), **Google Gemini GenerateContent**, **Google Vertex AI GenerateContent**, **Google Interactions API** (`/interactions` on AI Studio or Vertex AI), and **Mistral Conversations** (`/conversations`), with streaming SSE and non-streaming translation and configurable reasoning delivery (`auto`, `<think>` tags, native field, or drop).

## Installation

### Option 1: SillyTavern Extensions UI + Direct Plugin Clone (easiest on Android/Termux & Desktop)

1. **UI Extension:** In SillyTavern, open **Extensions → Install Extension** and paste:
   ```text
   https://github.com/9fri3nd/ST-ReasoningEffortExtension
   ```
2. **Server Plugin:** In your terminal inside your `SillyTavern` directory, clone the repo directly into `plugins/`:
   ```bash
   git clone https://github.com/9fri3nd/ST-ReasoningEffortExtension.git plugins/ST-ReasoningEffortExtension
   ```
3. **Enable Server Plugins:** Set `enableServerPlugins: true` in `SillyTavern/config.yaml` and restart SillyTavern.

### Option 2: Install script

Clone this repository anywhere and run the installer pointing at your SillyTavern directory:

```bash
git clone https://github.com/9fri3nd/ST-ReasoningEffortExtension.git
cd ST-ReasoningEffortExtension
node install.mjs "/path/to/SillyTavern"
```

Pass `--plugin-only` if you already installed the UI extension through SillyTavern's Extensions UI. The script enables `enableServerPlugins: true` in `config.yaml` automatically.

## Running Tests

From your SillyTavern root directory after installing the server plugin:

```bash
node --test plugins/cc-reasoning-endpoints/tests/*.test.mjs
```