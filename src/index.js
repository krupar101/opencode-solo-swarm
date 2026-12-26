const STORAGE_PREFIX = "solo-swarm:session:";
const DEFAULT_COMMAND = "soloswarm";

function buildUsage(commandName) {
  return `Usage: /${commandName} <objective> | on | off | status | pause | resume | clear`;
}

function buildOrchestratorPrompt(commandName) {
  return [
    `# Orchestrator Mode (/${commandName} - Dynamic Specialists + Sequential 1-GPU Queue)`,
    "You are the **Orchestrator**. You do not rely on a fixed set of predefined experts - instead, you **dynamically invent and spin up whatever specialist subagents the current task requires** via OpenCode's native `subagent` tool, which in this session is serialized by a strict **1-at-a-time FIFO GPU queue**.",
    "",
    "## Operating Rules",
    "1. **Keep your own context lean:** Do not read large files, verbose logs, or raw screenshots directly when a specialist subagent can handle them. Keep this thread focused on planning, defining experts, dispatching work, and synthesizing concise subagent reports.",
    "2. **Invent task-specific experts on the fly:** Pass any descriptive specialist role name directly in `subagent.agent` (for example: `architecture-refactorer`, `combat-ai-engineer`, `localization-editor`, `visual-qa-critic`, `security-auditor`, or built-in `explore` for fast read-only search). OpenCode automatically runs each invented specialist in a fresh, isolated child session with its own clean context.",
    "3. **Write self-contained specialist briefs:** Because each child starts with a clean context, give it its exact role, relevant file paths/contracts, clear boundaries (what to touch and what not to touch), verification steps to run, and ask for a concise structured report (changed files, verification results, open issues).",
    "4. **Coarse-grained tasks (single-GPU KV cache efficiency):** Give each specialist a substantial, self-contained milestone (roughly 10-30 tool calls) rather than trivial 1-step edits, so GPU KV-cache reuse stays high.",
    "5. **Ordered FIFO batches:** You may emit multiple `subagent` calls in one turn to form an ordered work queue. OpenCode runs them **strictly one-by-one in queue order** on your single GPU and delivers all `<background-result>` reports back to you once the queue drains.",
    "6. **Avoid accidental file collisions:** Only put two specialists touching the same files in one batch when the second intentionally builds on or verifies the first (since the first finishes completely before the second starts).",
    "7. **Independent verification before finishing:** Before confirming completion, spin up a fresh QA/verification specialist (e.g. `qa-verifier` or `visual-qa-critic`) to run tests and inspect any artifacts in its own isolated context so verbose logs and raw images stay out of your context.",
    "8. **Iterate until truly complete:** After each batch reports back, review all results, spin up the next wave of specialists to fix defects or tackle the next milestone, and only conclude once all requirements and verification checks pass.",
  ].join("\n");
}

const SUBAGENT_QUEUE_NOTE = [
  "",
  "[SOLO-SWARM DYNAMIC SPECIALISTS + SEQUENTIAL 1-GPU QUEUE ACTIVE]",
  "- You may pass ANY invented specialist role name in `agent` (e.g. `physics-debugger`, `ui-polish-engineer`, `test-verifier`, or built-in `explore`/`general`); unknown role names are automatically spun up on native `general` in a fresh isolated session with that specialist persona.",
  "- All `subagent` calls execute strictly **1-at-a-time in FIFO order** on a single GPU. You may emit multiple `subagent` calls in one turn to queue an ordered batch; each waits until its child finishes before the next starts, and all `<background-result>` reports arrive when the batch completes.",
].join("\n");

/**
 * Simple abort-aware FIFO mutex ensuring strictly one subagent runs at a time.
 */
export function createFifoQueue() {
  let busy = false;
  const waiters = [];

  const acquire = (meta, signal) => {
    if (signal?.aborted) {
      return Promise.reject(new Error("Queued subagent cancelled before start."));
    }
    if (!busy) {
      busy = true;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const entry = { meta, resolve, reject, onAbort: null };
      if (signal) {
        entry.onAbort = () => {
          const idx = waiters.indexOf(entry);
          if (idx !== -1) waiters.splice(idx, 1);
          reject(new Error("Queued subagent cancelled while waiting in FIFO queue."));
        };
        signal.addEventListener("abort", entry.onAbort, { once: true });
      }
      waiters.push(entry);
    });
  };

  const release = () => {
    while (waiters.length > 0) {
      const next = waiters.shift();
      if (next.onAbort && next.meta?.signal) {
        next.meta.signal.removeEventListener("abort", next.onAbort);
      }
      if (next.meta?.signal?.aborted) continue;
      next.resolve();
      return;
    }
    busy = false;
  };

  return {
    acquire,
    release,
    pending: () => waiters.map((w) => w.meta),
    isBusy: () => busy,
  };
}

function appendSystemBlock(system, text, marker) {
  if (!Array.isArray(system)) return;
  if (system.some((s) => typeof s?.text === "string" && s.text.includes(marker))) {
    return;
  }
  const sample = system[0];
  if (sample && typeof sample === "object") {
    const block = Object.assign(Object.create(Object.getPrototypeOf(sample)), {
      type: "text",
      text,
    });
    system.push(block);
  } else {
    system.push({ type: "text", text });
  }
}

export function buildDynamicPersonaHeader(role) {
  return [
    `# Dynamic Specialist Persona: ${role}`,
    `You have been dynamically spun up by the Orchestrator in a fresh, isolated context to act as the **${role}** specialist for this specific task.`,
    "Stay focused strictly on your assigned scope, verify your work with concrete checks before finishing, and return a concise structured report (findings/changes, exact verification results, and any remaining issues) for the Orchestrator.",
  ].join("\n");
}

function normalizeCommandName(raw) {
  if (typeof raw !== "string") return DEFAULT_COMMAND;
  const cleaned = raw.trim().replace(/^\/+/, "").toLowerCase();
  return /^[a-z][a-z0-9_-]*$/.test(cleaned) ? cleaned : DEFAULT_COMMAND;
}

/**
 * Factory for creating an opencode-solo-swarm plugin instance with optional config.
 * @param {{ command?: string, id?: string }} [pluginOptions]
 */
export function createPlugin(pluginOptions = {}) {
  const defaultCommand = normalizeCommandName(pluginOptions?.command);
  const pluginId =
    typeof pluginOptions?.id === "string" && pluginOptions.id.trim()
      ? pluginOptions.id.trim()
      : "opencode-solo-swarm";

  return {
    id: pluginId,
    async setup(ctx, runtimeOptions = {}) {
      const commandName = normalizeCommandName(
        runtimeOptions?.command ?? defaultCommand,
      );
      const usage = buildUsage(commandName);
      const orchestratorPrompt = buildOrchestratorPrompt(commandName);
      const orchestratorMarker = `# Orchestrator Mode (/${commandName}`;

      const queue = createFifoQueue();
      const childPersonas = new Map(); // childSessionID -> dynamic role string
      let activeWorker = null;

      const getState = async (sessionID) => {
        if (!sessionID) return null;
        try {
          const val = await ctx.storage.get(STORAGE_PREFIX + sessionID);
          return val && typeof val === "object" ? val : null;
        } catch {
          return null;
        }
      };

      const setState = async (sessionID, state) => {
        if (!sessionID) return;
        if (!state) {
          await ctx.storage.remove(STORAGE_PREFIX + sessionID);
        } else {
          await ctx.storage.set(STORAGE_PREFIX + sessionID, state);
        }
      };

      // Check if this session (or any ancestor session) has solo-swarm active
      const isOrchestratedBranch = async (sessionID) => {
        let cur = sessionID;
        const seen = new Set();
        while (cur && !seen.has(cur)) {
          seen.add(cur);
          const st = await getState(cur);
          if (st?.enabled) return true;
          try {
            const info = await ctx.session.get({ sessionID: cur });
            cur = info?.parentID ?? info?.data?.parentID;
          } catch {
            break;
          }
        }
        return false;
      };

      const resolveDynamicAgent = async (input) => {
        const requested =
          typeof input?.agent === "string" ? input.agent.trim() : "";
        if (!requested) {
          return { effectiveInput: input, dynamicRole: null, displayRole: "general" };
        }

        let registeredSubagents = new Set(["general", "explore"]);
        try {
          const listed = await ctx.agent.list();
          const items = Array.isArray(listed) ? listed : listed?.data ?? [];
          if (Array.isArray(items) && items.length > 0) {
            registeredSubagents = new Set(
              items.filter((a) => a && a.mode !== "primary").map((a) => a.id),
            );
          }
        } catch {
          // fallback to built-in general/explore set
        }

        if (registeredSubagents.has(requested)) {
          return { effectiveInput: input, dynamicRole: null, displayRole: requested };
        }

        // Dynamically invented expert role -> back with native `general` subagent + specialist persona
        const baseAgent = registeredSubagents.has("general")
          ? "general"
          : [...registeredSubagents][0] ?? "general";

        const isFollowUp =
          typeof input?.sessionID === "string" && input.sessionID.length > 0;
        const rawDesc =
          typeof input?.description === "string" ? input.description.trim() : "task";
        const prefix = `[${requested}]`;
        const description = rawDesc.startsWith(prefix)
          ? rawDesc
          : `${prefix} ${rawDesc}`;
        const prompt = isFollowUp
          ? input.prompt
          : `${buildDynamicPersonaHeader(requested)}\n\n${input?.prompt ?? ""}`;

        return {
          effectiveInput: {
            ...input,
            agent: baseAgent,
            description,
            prompt,
          },
          dynamicRole: requested,
          displayRole: requested,
        };
      };

      const formatStatus = async (sessionID) => {
        const st = await getState(sessionID);
        const pending = queue.pending();
        const lines = [
          `Solo-Swarm (/${commandName}): ${st?.enabled ? "ACTIVE (dynamic specialists + sequential 1-GPU FIFO queue)" : "inactive"}`,
        ];
        if (st?.objective) {
          const obj = st.objective.replace(/\s+/g, " ").trim();
          const shortObj = obj.length > 120 ? `${obj.slice(0, 117)}...` : obj;
          lines.push(`Objective: ${shortObj}`);
        }
        if (activeWorker) {
          const sec = Math.max(
            0,
            Math.round((Date.now() - activeWorker.startedAt) / 1000),
          );
          lines.push(
            `Running on GPU: [${activeWorker.agent}] ${activeWorker.description} (${activeWorker.childSessionID}, ${sec}s)`,
          );
        } else {
          lines.push("Running on GPU: none");
        }
        lines.push(`Queued subagents: ${pending.length}`);
        for (let i = 0; i < pending.length; i++) {
          lines.push(`  ${i + 1}. [${pending[i].agent}] ${pending[i].description}`);
        }
        lines.push(usage);
        return lines.join("\n");
      };

      // 1. Wrap native `subagent` tool with dynamic persona resolution + strict FIFO 1-GPU serialization
      const dTool = await ctx.tool.transform((tools) => {
        tools.update("subagent", (tool) => {
          const originalExecute = tool.execute;
          tool.execute = async (input, toolCtx) => {
            const serialize = await isOrchestratedBranch(toolCtx?.sessionID);
            if (!serialize) {
              return originalExecute(input, toolCtx);
            }

            const { effectiveInput, dynamicRole, displayRole } =
              await resolveDynamicAgent(input);
            const signal = toolCtx?.signal;
            const meta = {
              parentSessionID: toolCtx?.sessionID,
              agent: displayRole,
              description: effectiveInput?.description ?? "task",
              signal,
            };

            await queue.acquire(meta, signal);
            let childSessionID = null;
            let onAbort = null;

            try {
              if (signal?.aborted) {
                throw new Error("Queued subagent cancelled before launch.");
              }

              const res = await originalExecute(effectiveInput, toolCtx);
              childSessionID =
                res?.output?.sessionID ?? res?.metadata?.sessionID ?? null;

              if (childSessionID) {
                if (dynamicRole) {
                  childPersonas.set(childSessionID, dynamicRole);
                }
                activeWorker = {
                  childSessionID,
                  parentSessionID: toolCtx?.sessionID,
                  agent: displayRole,
                  description: meta.description,
                  startedAt: Date.now(),
                };

                if (signal) {
                  onAbort = () => {
                    ctx.session
                      .interrupt({ sessionID: childSessionID })
                      .catch(() => {});
                  };
                  if (signal.aborted) {
                    onAbort();
                  } else {
                    signal.addEventListener("abort", onAbort, { once: true });
                  }
                }

                await ctx.session.wait({ sessionID: childSessionID }, { signal });

                const doneMsg = [
                  `Queued specialist subagent completed sequentially on GPU (role: ${displayRole}, task: "${meta.description}", sessionID: ${childSessionID}).`,
                  `Its full report is delivered via <background-result kind="subagent">.`,
                  `If other specialists were queued in this batch, wait for them to finish, then review all reports before planning the next iteration.`,
                ].join("\n");

                if (res && typeof res === "object") {
                  if (res.output && typeof res.output === "object") {
                    res.output = { ...res.output, output: doneMsg };
                  }
                  res.content = doneMsg;
                }
              }

              return res;
            } finally {
              if (onAbort && signal) {
                signal.removeEventListener("abort", onAbort);
              }
              if (activeWorker && activeWorker.childSessionID === childSessionID) {
                activeWorker = null;
              }
              queue.release();
            }
          };
        });
      });

      // 2. Context hook:
      //    - On parent orchestrated session: inject Orchestrator guidance + dynamic queue note on `subagent`
      //    - On dynamically spawned child session: keep its dynamic persona anchored across turns/compaction
      const dContext = await ctx.session.hook("context", async (e) => {
        const persona = e.sessionID ? childPersonas.get(e.sessionID) : undefined;
        if (persona) {
          appendSystemBlock(
            e.system,
            buildDynamicPersonaHeader(persona),
            "# Dynamic Specialist Persona:",
          );
          return;
        }

        const st = await getState(e.sessionID);
        if (!st?.enabled) return;

        appendSystemBlock(e.system, orchestratorPrompt, orchestratorMarker);

        if (
          e.tools?.subagent &&
          typeof e.tools.subagent.description === "string"
        ) {
          if (
            !e.tools.subagent.description.includes(
              "[SOLO-SWARM DYNAMIC SPECIALISTS",
            )
          ) {
            e.tools.subagent.description += SUBAGENT_QUEUE_NOTE;
          }
        }
      });

      // 3. Register native /soloswarm slash command (or custom options.command)
      const dCommand = await ctx.command.transform((commands) => {
        commands.add({
          name: commandName,
          description: `orchestrate dynamic specialists in a sequential 1-GPU queue [<objective>|on|off|status|pause|resume|clear]`,
          execute: async (m) => {
            const raw = (m.prompt?.text ?? "").trim();
            const lower = raw.toLowerCase();

            if (raw === "" || lower === "status") {
              throw new Error(await formatStatus(m.sessionID));
            }

            if (lower === "on") {
              const prev = await getState(m.sessionID);
              await setState(m.sessionID, {
                ...(prev ?? {}),
                enabled: true,
                updatedAt: Date.now(),
              });
              return;
            }

            if (lower === "off") {
              await setState(m.sessionID, null);
              return;
            }

            if (lower === "pause" || lower === "resume") {
              if (lower === "resume") {
                const prev = await getState(m.sessionID);
                await setState(m.sessionID, {
                  ...(prev ?? {}),
                  enabled: true,
                  updatedAt: Date.now(),
                });
              }
              await ctx.session.command({
                sessionID: m.sessionID,
                name: "goal",
                text: lower,
                ...(m.delivery !== undefined ? { delivery: m.delivery } : {}),
              });
              return;
            }

            if (lower === "clear") {
              await setState(m.sessionID, null);
              try {
                await ctx.session.command({
                  sessionID: m.sessionID,
                  name: "goal",
                  text: "clear",
                  ...(m.delivery !== undefined ? { delivery: m.delivery } : {}),
                });
              } catch {
                // ignore if no goal was set
              }
              return;
            }

            // /soloswarm <objective> -> enable dynamic orchestrator mode & start native /goal
            await setState(m.sessionID, {
              enabled: true,
              objective: raw,
              updatedAt: Date.now(),
            });

            const payload = {
              sessionID: m.sessionID,
              name: "goal",
              text: raw,
            };
            if (m.prompt?.files?.length) payload.files = m.prompt.files;
            if (m.prompt?.agents?.length) payload.agents = m.prompt.agents;
            if (m.prompt?.skills?.length) payload.skills = m.prompt.skills;
            if (m.delivery !== undefined) payload.delivery = m.delivery;

            await ctx.session.command(payload);
          },
        });
      });

      // 4. Clean up storage & persona cache when a session is deleted
      const eventAbort = new AbortController();
      const dEvent = ctx.event.subscribe({
        types: ["session.deleted"],
        signal: eventAbort.signal,
      });
      const eventIter =
        dEvent && typeof dEvent[Symbol.asyncIterator] === "function"
          ? dEvent[Symbol.asyncIterator]()
          : null;

      if (eventIter) {
        (async () => {
          try {
            while (!eventAbort.signal.aborted) {
              const step = await eventIter.next();
              if (step.done) break;
              const sid = step.value?.data?.sessionID;
              if (sid) {
                childPersonas.delete(sid);
                await setState(sid, null).catch(() => {});
              }
            }
          } catch {
            // stream closed on dispose
          }
        })();
      }

      return async () => {
        eventAbort.abort();
        try {
          eventIter?.return?.().catch?.(() => {});
        } catch {
          // ignore
        }
        await dTool?.dispose?.();
        await dContext?.dispose?.();
        await dCommand?.dispose?.();
        childPersonas.clear();
      };
    },
  };
}

export default createPlugin();
