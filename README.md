# opencode-solo-swarm (`/soloswarm`)

> **Swarm-grade multi-agent focus on a single GPU (or rate-limited API) — zero predefined agent files, zero parallel VRAM contention, 100% native OpenCode.**

`opencode-solo-swarm` is a zero-dependency OpenCode plugin that lets an Orchestrator dynamically invent task-specific specialist subagents on the fly and execute them **strictly 1-at-a-time in a FIFO queue** using OpenCode's native `subagent` tool and `/goal` loop.

---

## Why This Exists

Running big autonomous coding tasks with **local single-GPU models** (Ollama, llama.cpp, vLLM) or **rate-limited cloud plans** usually fails in one of two ways:

1. **One long thread degrades:** After 60k–150k tokens of diffs, test logs, and repeated compactions, smaller/quantized models (e.g., 27B–35B MoE) lose focus and repeat mistakes.
2. **Parallel swarms break 1-GPU setups:** Spawning 4 subagents simultaneously thrashes VRAM / KV-cache on a single GPU or triggers HTTP 429 burst limits on cloud APIs.

**`opencode-solo-swarm` solves both by trading wall-clock time for clean context:**

```text
User: /soloswarm <objective>
         │
         ▼
┌────────────────────────────┐
│  Orchestrator (Lean Thread)│  Plans milestones, invents specialist roles,
│  Native /goal loop         │  reviews concise reports, never bloats context
└────────────┬───────────────┘
             │ emits ordered batch of native `subagent` calls
             ▼
┌──────────────────────────────────────────────────────────┐
│            Strict 1-at-a-Time FIFO GPU Queue             │
│                                                          │
│  [1. architecture-refactorer]  ──▶ runs alone (clean ctx)│
│  [2. stealth-systems-engineer] ──▶ waits, then runs alone│
│  [3. qa-verifier]              ──▶ waits, then runs alone│
└────────────┬─────────────────────────────────────────────┘
             │ <background-result> summaries delivered back
             ▼
┌────────────────────────────┐
│  Orchestrator Reviews Wave │  Dispatches next wave until verified complete
└────────────────────────────┘
```

### Key Features

- **Zero predefined agent `.md` files:** The model invents whatever expert role fits the work (`physics-debugger`, `sql-migration-auditor`, `localization-editor`, `visual-qa-critic`, etc.). Unknown role names automatically resolve onto native `general` with an ephemeral `# Dynamic Specialist Persona` anchored across compactions.
- **Strict 1-at-a-time FIFO mutex:** Emit 3–6 subagent calls in a single turn to build a wave queue; each runs solo on your GPU until completion before the next launches.
- **Zero-touch on normal sessions:** Sessions where `/soloswarm` isn't active behave 100% identically to stock OpenCode.
- **Abort-safe & hot-reload safe:** Cancelling a turn interrupts the active child and cleanly releases the lock; `opencode reload` disposes immediately with zero hangs.
- **Zero runtime dependencies:** Plain ESM JavaScript using OpenCode's official plugin APIs.

---

## Installation

### Option 1 — Via OpenCode CLI (once published to npm)

```bash
opencode plugin add opencode-solo-swarm
```

### Option 2 — Via `opencode.json` / `opencode.jsonc`

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "opencode-solo-swarm"
  ]
}
```

### Option 3 — Local Drop-In (No npm needed)

Copy `src/index.js` directly into your OpenCode plugins folder and reload:

```bash
mkdir -p ~/.config/opencode/plugins
cp src/index.js ~/.config/opencode/plugins/solo-swarm.js
opencode reload
```

---

## Usage

Inside any OpenCode session:

```text
/soloswarm <your objective>
```

For large multi-wave projects (OpenCode's built-in `/goal` objective is capped at 4,000 characters), put your detailed checklist in a markdown file (e.g., `docs/PLAN.md`) and run:

```text
/soloswarm Execute docs/PLAN.md wave by wave, checking off completed items and committing after each verified wave.
```

### Subcommands

| Command | Behavior |
|---|---|
| `/soloswarm <objective>` | Enables Solo-Swarm orchestrator mode and starts native `/goal` |
| `/soloswarm status` | Shows active status, truncated objective, currently running GPU worker, and pending FIFO queue |
| `/soloswarm pause` | Pauses the active `/goal` loop |
| `/soloswarm resume` | Re-enables orchestrator mode and resumes `/goal` (also grants a fresh 50-round allowance) |
| `/soloswarm on` | Enables dynamic specialist + FIFO queue mode without starting `/goal` |
| `/soloswarm off` | Disables orchestrator mode for this session |
| `/soloswarm clear` | Disables orchestrator mode and clears the active `/goal` |

### Viewing Subagents in OpenCode TUI

- Press **`Down`** to open the subagent picker
- Press **`Left` / `Right`** to cycle between child specialist sessions
- Press **`Up`** to return to the parent Orchestrator

---

## Tips for Single-GPU Local Models (Ollama / llama.cpp)

- **Coarse-grained tasks win:** Switching between the Orchestrator and each worker evicts Ollama's single KV-cache slot once. `opencode-solo-swarm` explicitly guides the Orchestrator to assign substantial milestones (~10–30 tool calls per specialist) so each worker stays hot in KV-cache for minutes at a time.
- **Works great on quantized 27B–35B models:** Because each specialist starts fresh and only loads files relevant to its milestone (while raw test logs and screenshots stay inside child sessions), quantized models stay dramatically sharper than in a single compacted thread.
- **Avoid `opencode reload` mid-batch:** Reloading OpenCode shuts down the previous location instance; the active worker finishes, and any queued waiters are cancelled cleanly (the Orchestrator recovers on the next turn, though letting a wave finish first avoids re-dispatching).

---

## Development & Testing

Requires Node.js >= 20 (zero external dependencies):

```bash
npm run check
```

## License

MIT © 2026 Krupar
