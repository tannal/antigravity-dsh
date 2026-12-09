# Antigravity DSH (`antigravity-dsh`)

An open-source **Multi-Machine Antigravity Mission Control** built on top of [`@deepseek-ai/dsh`](https://github.com/deepseek-ai/deepseek-harness) — control your **local laptop** and **all your remote servers / GPU boxes / Colab VMs** from one unified `localhost:3000` Mission Control UI, with **pure `DEEPSEEK_API_KEY` mode (zero account login)** and **split-screen multi-machine view**.

---

## Architecture: Mission Control Hub + Remote Daemons

```mermaid
flowchart LR
    subgraph Laptop["Your Laptop (Master Mission Control — bun start)"]
        UI["Antigravity Mission Control UI (http://127.0.0.1:3000)<br/>Fleet Rail · Split View · Pairing Modal"]
        HUB["Hub Reverse Proxy & Tunnel Server<br/>/nodes/local/ · /nodes/gpu-box/ · /api/hub/tunnel"]
        LOCAL["Local @deepseek-ai/dsh Engine"]
        CACHE["Local Standby Cache<br/>~/.antigravity-dsh/cache/nodes/"]
    end

    subgraph Remote1["Remote Machine A (GPU Server / Colab — behind NAT)"]
        D1["antigravity daemon --hub ... --secret ...<br/>Outbound WebSocket Reverse Tunnel"]
        E1["Remote @deepseek-ai/dsh Engine"]
    end

    subgraph Remote2["Remote Machine B (VPS / Tailscale / LAN)"]
        D2["antigravity daemon --host 0.0.0.0 --port 4100"]
        E2["Remote @deepseek-ai/dsh Engine"]
    end

    UI <--> HUB
    HUB <--> LOCAL
    HUB --> CACHE
    D1 <==>|"Outbound WS Reverse Tunnel"| HUB
    D1 --- E1
    HUB <-->|"Direct HTTP+SSE (x-agy-secret)"| D2
    D2 --- E2
```

---

## Quick Start

### 1. On Your Own Computer (Master Mission Control Hub)

```bash
git clone https://github.com/tannal/antigravity-dsh.git
cd antigravity-dsh
bun install   # or: npm install
DEEPSEEK_API_KEY=sk-your-key bun start
```

Open **`http://127.0.0.1:3000`** — you immediately get:
- Far-left **Machine Fleet Rail** (`💻 Local` + remote machines + `⊞ Split View` + `+ Remote Machine`)
- Full Antigravity-branded DeepSeek Harness workspace (Plan Mode, Goal Mode, Subagents + Fork, Agent Team, Skills, MCP, Browser/Terminal/Files dock, pure API-key mode with zero DeepSeek account sign-in!)

### 2. On Any Other Machine (Remote Control Daemon)

Install `antigravity-dsh` on your VPS, GPU box, Mac mini, or Google Colab VM, then start the daemon:

#### Mode A: Outbound Reverse Tunnel (Works behind NAT / Firewalls / Colab — No Public IP Needed!)

Click **`+ Remote Machine`** in your Mission Control UI to copy the ready-to-run command with your pairing secret:

```bash
git clone https://github.com/tannal/antigravity-dsh.git && cd antigravity-dsh && bun install
DEEPSEEK_API_KEY=sk-your-key bun run daemon -- --name gpu-box --hub http://<your-hub-ip>:3000 --secret <your-hub-secret>
```

The remote machine connects outbound to your Hub and **instantly lights up green in your left Fleet Rail** — click it to drive the remote agent directly from your laptop!

#### Mode B: Direct Daemon (Tailscale / LAN / SSH Tunnel)

```bash
DEEPSEEK_API_KEY=sk-your-key bun run daemon -- --name vps-1 --host 0.0.0.0 --port 4100 --secret mysecret
```

Then click **`+ Remote Machine` → Option 2** in your Mission Control UI and add `http://<remote-ip>:4100` + `mysecret`.

---

## Other CLI Modes

```bash
bun run single     # Boot single-machine web UI without Mission Control fleet shell
bun run tui        # Terminal UI (like `agy` CLI)
bun run headless "Run tests and summarize failures"
bun test           # End-to-end test (Hub + Remote Daemon over Reverse Tunnel)
```

## License

MIT
