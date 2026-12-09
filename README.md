# Antigravity DSH (`antigravity-dsh`)

An open-source **`antigravity.google.com`** distribution built **directly on top of [`@deepseek-ai/dsh`](https://github.com/deepseek-ai/deepseek-harness)** as a real npm dependency + Cordis patch overlay — no fork bloat, full upstream compatibility, and one-command launch (`bun start` or `npm start`).

---

## Architecture: Standing on DeepSeek Harness's Shoulders

Instead of maintaining a hard fork of 60+ packages, `antigravity-dsh` pins `@deepseek-ai/dsh` as a normal npm dependency and layers Antigravity's identity, persona, and configuration through DeepSeek Harness's native **Cordis `--patch` overlay** (`antigravity.patch.yml`) + a dual-face browser plugin (`@antigravity-oss/ui-brand-antigravity`):

```mermaid
flowchart TB
    Launch["bun start / npm start<br/>bin/antigravity.mjs"] --> DSH["@deepseek-ai/dsh (npm dependency)<br/>web / tui / headless / sdk / acp"]
    Patch["antigravity.patch.yml<br/>Cordis --patch Overlay"] --> DSH
    Brand["@antigravity-oss/ui-brand-antigravity<br/>Orbital Logo · Wordmark · Hero Constellation Canvas"] --> DSH

    subgraph Upstream["Included Automatically from @deepseek-ai/dsh"]
        U1["Plan Mode (/plan) + Goal Mode (/goal) + /compact"]
        U2["Subagents + Fork + Agent Team (Multi-Agent)"]
        U3["Right Auxiliary Dock: Files · Document Preview · Terminal · Browser"]
        U4["Deliverables & Git Workspace Changes (Diffs)"]
        U5["Skills · AGENTS.md · MCP Manager · Schedules/Cron"]
        U6["Multi-Provider Models (DeepSeek + OpenAI/Gemini/Anthropic via pi-ai)"]
        U7["Permission Presets & Bash Sandbox"]
    end

    DSH --- Upstream
```

---

## Quick Start

```bash
git clone https://github.com/tannal/antigravity-dsh.git
cd antigravity-dsh
bun install   # or: npm install
DEEPSEEK_API_KEY=sk-your-key bun start   # no DeepSeek account login required!
```

Open **`http://127.0.0.1:3000`** in your browser! (Or start without env vars and paste your DeepSeek / Gemini / OpenAI / Anthropic API key in **Settings → Models**.)

### Other Surfaces (Same Overlay)

```bash
# Terminal UI (like `agy` CLI)
bun run tui

# One-shot Headless CLI
bun run headless "Summarize this repository"

# Inspect the full composed Cordis plugin tree
bun run dump-config

# Run automated verification (boots real @deepseek-ai/dsh web server)
bun test      # or: npm test
```

### Updating Upstream DeepSeek Harness

Because `@deepseek-ai/dsh` is a clean npm dependency (not a vendored fork), upgrading to the latest upstream DeepSeek Harness release is just:

```bash
bun update @deepseek-ai/dsh
```

---

## Repository Layout

- [`package.json`](package.json) — Pins `@deepseek-ai/dsh` + local workspace plugin `@antigravity-oss/ui-brand-antigravity`
- [`antigravity.patch.yml`](antigravity.patch.yml) — Cordis patch overlay (persona, brand replacement, browser dock, SQLite session search, port 3000)
- [`packages/ui-brand-antigravity/`](packages/ui-brand-antigravity/) — Native DSH dual-face Cordis client plugin (`sidebar.brand.mark`, `sidebar.brand.name`, `conversation.hero.brand.mark`, `conversation.hero.frame`)
- [`bin/antigravity.mjs`](bin/antigravity.mjs) — Unified launcher (`web`, `tui`, `headless`, `sdk`, `acp`, `plugin`)
- [`tests/smoke.test.mjs`](tests/smoke.test.mjs) — Live end-to-end test against the real `@deepseek-ai/dsh` web server

## License

MIT
