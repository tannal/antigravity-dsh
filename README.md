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

## Android client (early preview)

The Android app wraps the existing Mission Control UI. It connects to the Hub
through ADB port forwarding, keeping the Hub bound to the host's loopback
interface. Start the Hub on port 3000 (the current DSH dependency requires a
recent Node.js; Node 26 works), then run:

```bash
cd android
./gradlew assembleDebug
adb -s <device-serial> reverse tcp:3000 tcp:3000
adb -s <device-serial> install -r app/build/outputs/apk/debug/app-debug.apk
adb -s <device-serial> shell am start -n com.antigravity.dsh/.MainActivity
```

Run `adb devices` to find the emulator or USB-connected device serial. Repeat
the `adb reverse` command after reconnecting a device. If the Hub is down,
the app displays a retry screen. This preview requires ADB and does not yet
provide remote server configuration or native file uploads.

Android preview versions use tags such as `android-v0.1.0`, separate from the
server package version. Update `versionName` and increment `versionCode` in
`android/app/build.gradle` before tagging. CI checks the tag, builds a debug
APK and publishes it with SHA-256 checksums as a GitHub pre-release. The CI
debug signing key is not stable; installing a newer build may require removing
the previous app and its data. Production signing is not configured.

## License

MIT
