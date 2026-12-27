const STORAGE_PREFIX = "solo-swarm:session:";
const DEFAULT_COMMAND = "soloswarm";
const DEFAULT_FAILURE_MODE = "fail-fast";

function buildUsage(commandName) {
  return `Usage: /${commandName} <objective> | on | off | status | mode <fail-fast|continue> | pause | resume | clear`;
}

function buildOrchestratorPrompt(commandName, failureMode) {
  const modeRule =
    failureMode === "continue"
      ? "Current failure policy is **continue**: if a specialist fails, remaining queued specialists in the batch still run. Use this only for independent tasks."
      : "Current failure policy is **fail-fast** (default): if a specialist fails or aborts mid-wave, any remaining queued specialists in the same wave are automatically skipped so dependent tasks never build on broken state. Review the failure before re-dispatching.";

  return [
    `# Orchestrator Mode (/${commandName} - Dynamic Specialists + Sequential 1-GPU Queue)`,
    "You are the **Orchestrator**. You do not rely on a fixed set of predefined experts - instead, you **dynamically invent and spin up whatever specialist subagents the current task requires** via OpenCode's native `subagent` tool, which in this session is serialized by a strict **1-at-a-time FIFO GPU queue**.",
    "",
    "## Operating Rules",
    "1. **Keep your own context lean:** Do not read large files, verbose logs, or raw screenshots directly when a specialist subagent can handle them. Keep this thread focused on planning, defining experts, dispatching work, and synthesizing concise subagent reports.",
    "2. **Invent task-specific experts on the fly:** Pass any descriptive specialist role name directly in `subagent.agent` (for example: `architecture-refactorer`, `combat-ai-engineer`, `localization-editor`, `visual-qa-critic`, `security-auditor`, or built-in `explore` for fast read-only search). OpenCode automatically runs each invented specialist in a fresh, isolated child session with its own clean context.",
    "3. **Write self-contained specialist briefs:** Because each child starts with a clean context, give it its exact role, relevant file paths/contracts, clear boundaries (what to touch and what not to touch), verification steps to run, and ask for a concise structured report (changed files, verification results, open issues).",
    "4. **Coarse-grained tasks (single-GPU KV cache efficiency):** Give each specialist a substantial, self-contained milestone (roughly 10-30 tool calls) rather than trivial 1-step edits, so GPU KV-cache reuse stays high.",
    "5. **Ordered FIFO waves & dependencies:** You may emit multiple `subagent` calls in one turn to form an ordered work queue. OpenCode runs them **strictly one-by-one in queue order** on your single GPU. Order dependent steps sequentially (each sees the on-disk workspace state left by the previous specialist; remind downstream tasks to verify current files/symbols on disk rather than relying on pre-wave assumptions).",
    `6. **Mid-wave failure safety (hard & soft failures):** ${modeRule}`,
    "7. **Independent verification before finishing:** Before confirming completion, spin up a fresh QA/verification specialist (e.g. `qa-verifier` or `visual-qa-critic`) to run tests and inspect any artifacts in its own isolated context so verbose logs and raw images stay out of your context.",
    "8. **Iterate until truly complete:** After each wave reports back, review all results, spin up the next wave of specialists to fix defects or tackle the next milestone, and only conclude once all requirements and verification checks pass.",
  ].join("\n");
}

const SUBAGENT_QUEUE_NOTE = [
  "",
  "[SOLO-SWARM DYNAMIC SPECIALISTS + SEQUENTIAL 1-GPU QUEUE ACTIVE]",
  "- You may pass ANY invented specialist role name in `agent` (e.g. `physics-debugger`, `ui-polish-engineer`, `test-verifier`, or built-in `explore`/`general`); unknown role names are automatically spun up on native `general` in a fresh isolated session with that specialist persona.",
  "- All `subagent` calls execute strictly **1-at-a-time in FIFO order** on a single GPU. Under default `fail-fast` mode, if an earlier specialist in a wave fails or aborts, remaining queued specialists in that wave are automatically skipped so dependent work does not cascade on broken state.",
].join("\n");

/**
 * Simple abort-aware FIFO mutex ensuring strictly one subagent runs at a time,
 * with wave-scoped cancellation support for mid-wave failures.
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

  /**
   * Immediately reject and remove any queued waiters matching `predicate`.
   * Returns the number of cancelled waiters.
   */
  const failWaiters = (predicate, makeError) => {
    let cancelled = 0;
    for (let i = waiters.length - 1; i >= 0; i--) {
      const entry = waiters[i];
      if (!predicate(entry.meta)) continue;
      waiters.splice(i, 1);
      if (entry.onAbort && entry.meta?.signal) {
        entry.meta.signal.removeEventListener("abort", entry.onAbort);
      }
      cancelled++;
      const err =
        typeof makeError === "function"
          ? makeError(entry.meta)
          : new Error("Queued subagent skipped after earlier wave failure.");
      entry.reject(err);
    }
    return cancelled;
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
    failWaiters,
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
    "1. **Inspect current on-disk state first:** Earlier specialists in this sequential wave may have created, moved, renamed, or edited files before your turn started. Always read the live files, symbols, and git status/diff on disk rather than relying on pre-wave paths or assumptions from the Orchestrator's brief.",
    "2. **Stay focused & verify:** Work strictly within your assigned scope, verify your changes with concrete checks before finishing, and return a concise structured report (changed files, exact verification results, and any remaining issues) for the Orchestrator.",
    "3. **Report a final status line:** End your final response with a standalone line: `SOLO_SWARM_STATUS: OK` if your task and verification checks succeeded, or `SOLO_SWARM_STATUS: FAILED <brief reason>` / `SOLO_SWARM_STATUS: BLOCKED <brief reason>` if checks remain failing or you could not complete the milestone.",
  ].join("\n");
}

/**
 * Extracts visible assistant text parts (explicitly ignoring `reasoning` blocks)
 * and checks the final standalone `SOLO_SWARM_STATUS:` line for soft failures.
 * Returns a short failure reason string, or null if OK / not present.
 */
export function detectSoftFailure(messagesResponse) {
  if (!messagesResponse) return null;
  const items = Array.isArray(messagesResponse)
    ? messagesResponse
    : Array.isArray(messagesResponse?.data)
      ? messagesResponse.data
      : Array.isArray(messagesResponse?.items)
        ? messagesResponse.items
        : [];
  if (items.length === 0) return null;

  // Find the most recent assistant message (handles ascending or descending order)
  let latestAssistant = null;
  for (const msg of items) {
    if (!msg || typeof msg !== "object") continue;
    const role = String(msg.type ?? msg.role ?? msg.info?.role ?? "").toLowerCase();
    if (role !== "assistant") continue;
    const created = Number(
      msg.time?.created ?? msg.time_created ?? msg.info?.time?.created ?? 0,
    );
    const prevCreated = Number(
      latestAssistant?.time?.created ??
        latestAssistant?.time_created ??
        latestAssistant?.info?.time?.created ??
        -1,
    );
    if (!latestAssistant || created >= prevCreated) {
      latestAssistant = msg;
    }
  }
  if (!latestAssistant) return null;

  const blocks = Array.isArray(latestAssistant.content)
    ? latestAssistant.content
    : Array.isArray(latestAssistant.parts)
      ? latestAssistant.parts
      : typeof latestAssistant.text === "string"
        ? [{ type: "text", text: latestAssistant.text }]
        : [];

  const visibleText = blocks
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");

  if (!visibleText) return null;

  // Match standalone SOLO_SWARM_STATUS lines; evaluate the LAST occurrence so
  // quoting the convention earlier in the report never triggers a false positive.
  const re =
    /^\s*(?:[-*>\s]*)(?:[*_`]{0,2})SOLO_SWARM_STATUS(?:[*_`]{0,2})\s*:\s*(?:[*_`]{0,2})(OK|FAILED|BLOCKED)\b(?:[*_`]{0,2})(.*)$/gim;
  let lastMatch = null;
  let m;
  while ((m = re.exec(visibleText)) !== null) {
    lastMatch = m;
  }
  if (!lastMatch) return null;

  const verdict = lastMatch[1].toUpperCase();
  if (verdict === "OK") return null;

  const detail = lastMatch[2].replace(/^[\s:\-\u2014]+/, "").trim();
  return detail
    ? `specialist reported ${verdict}: ${detail.slice(0, 140)}`
    : `specialist reported ${verdict}`;
}

/**
 * Inspects a finished child session info object for failure outcomes.
 * Returns a short failure reason string, or null if the session did not fail.
 */
export function detectChildFailure(info) {
  if (!info || typeof info !== "object") return null;
  const data = info.data && typeof info.data === "object" ? info.data : info;
  const outcome = String(
    data.idle_outcome ?? data.idleOutcome ?? data.outcome ?? "",
  ).toLowerCase();
  const status = String(data.status ?? "").toLowerCase();

  if (
    outcome === "failed" ||
    outcome === "error" ||
    outcome === "aborted" ||
    outcome === "interrupted" ||
    outcome === "cancelled"
  ) {
    return `child session ended with outcome "${outcome}"`;
  }
  if (status === "failed" || status === "error") {
    return `child session ended with status "${status}"`;
  }
  if (data.error) {
    const msg =
      typeof data.error === "string"
        ? data.error
        : data.error?.message ?? "unknown error";
    return `child session error: ${msg}`;
  }
  return null;
}

function normalizeCommandName(raw) {
  if (typeof raw !== "string") return DEFAULT_COMMAND;
  const cleaned = raw.trim().replace(/^\/+/, "").toLowerCase();
  return /^[a-z][a-z0-9_-]*$/.test(cleaned) ? cleaned : DEFAULT_COMMAND;
}

function normalizeFailureMode(raw) {
  if (typeof raw !== "string") return DEFAULT_FAILURE_MODE;
  const cleaned = raw.trim().toLowerCase();
  return cleaned === "continue" ? "continue" : "fail-fast";
}

/**
 * Factory for creating an opencode-solo-swarm plugin instance with optional config.
 * @param {{ command?: string, id?: string, failureMode?: "fail-fast" | "continue" }} [pluginOptions]
 */
export function createPlugin(pluginOptions = {}) {
  const defaultCommand = normalizeCommandName(pluginOptions?.command);
  const defaultFailureMode = normalizeFailureMode(pluginOptions?.failureMode);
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
      const baseFailureMode = normalizeFailureMode(
        runtimeOptions?.failureMode ?? defaultFailureMode,
      );
      const usage = buildUsage(commandName);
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

      // Resolve the controlling orchestrated root session state (if any)
      const findOrchestratedState = async (sessionID) => {
        let cur = sessionID;
        const seen = new Set();
        while (cur && !seen.has(cur)) {
          seen.add(cur);
          const st = await getState(cur);
          if (st?.enabled) return { rootSessionID: cur, state: st };
          try {
            const info = await ctx.session.get({ sessionID: cur });
            cur = info?.parentID ?? info?.data?.parentID;
          } catch {
            break;
          }
        }
        return null;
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
        const failureMode = normalizeFailureMode(st?.failureMode ?? baseFailureMode);
        const pending = queue.pending();
        const modeLabel = !st?.enabled
          ? "inactive"
          : st?.paused
            ? "PAUSED (active worker may finish; new & queued subagents blocked until /" +
              commandName +
              " resume)"
            : "ACTIVE (dynamic specialists + sequential 1-GPU FIFO queue)";
        const lines = [
          `Solo-Swarm (/${commandName}): ${modeLabel}`,
          `Wave failure policy: ${failureMode}${failureMode === "fail-fast" ? " (skips remaining queued tasks in wave on failure)" : " (continues queued tasks on failure)"}`,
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

      // 1. Wrap native `subagent` tool with dynamic persona resolution,
      //    strict FIFO 1-GPU serialization, and fail-fast mid-wave dependency guarding
      const dTool = await ctx.tool.transform((tools) => {
        tools.update("subagent", (tool) => {
          const originalExecute = tool.execute;
          tool.execute = async (input, toolCtx) => {
            const orchestrated = await findOrchestratedState(toolCtx?.sessionID);
            if (!orchestrated) {
              return originalExecute(input, toolCtx);
            }

            if (orchestrated.state?.paused) {
              throw new Error(
                `Solo-Swarm (/${commandName}) is paused by the user. Do not launch new subagents; summarize current progress and stop until /${commandName} resume.`,
              );
            }

            const failureMode = normalizeFailureMode(
              orchestrated.state?.failureMode ?? baseFailureMode,
            );
            const parentSessionID = toolCtx?.sessionID;
            const rootSessionID = orchestrated.rootSessionID;
            const { effectiveInput, dynamicRole, displayRole } =
              await resolveDynamicAgent(input);
            const signal = toolCtx?.signal;
            const meta = {
              parentSessionID,
              rootSessionID,
              agent: displayRole,
              description: effectiveInput?.description ?? "task",
              signal,
            };

            const cancelParentWave = (reason) => {
              if (failureMode !== "fail-fast" || !parentSessionID) return 0;
              return queue.failWaiters(
                (m) => m.parentSessionID === parentSessionID,
                (m) =>
                  new Error(
                    `Skipped queued specialist [${m.agent}] ("${m.description}") because earlier specialist [${displayRole}] ("${meta.description}") failed in this wave (${reason}). Review the failure before re-dispatching dependent tasks.`,
                  ),
              );
            };

            await queue.acquire(meta, signal);
            let childSessionID = null;
            let onAbort = null;

            try {
              if (signal?.aborted) {
                throw new Error("Queued subagent cancelled before launch.");
              }

              // Re-check pause state right after waking from the FIFO queue
              const latestRoot = await getState(rootSessionID);
              if (latestRoot?.paused) {
                throw new Error(
                  `Solo-Swarm (/${commandName}) is paused by the user. Do not launch new subagents; summarize current progress and stop until /${commandName} resume.`,
                );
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
                  parentSessionID,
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

                let childFailure = null;
                try {
                  const childInfo = await ctx.session.get({
                    sessionID: childSessionID,
                  });
                  childFailure = detectChildFailure(childInfo);
                } catch {
                  // ignore lookup failures
                }

                // Soft-failure check: inspect the child's final visible assistant text
                // for a standalone `SOLO_SWARM_STATUS: FAILED | BLOCKED` status line.
                if (!childFailure) {
                  try {
                    const listMessages =
                      typeof ctx.session?.message?.list === "function"
                        ? () =>
                            ctx.session.message.list({
                              sessionID: childSessionID,
                              limit: 2,
                              type: "assistant",
                            })
                        : typeof ctx.session?.messages === "function"
                          ? () =>
                              ctx.session.messages({
                                sessionID: childSessionID,
                                limit: 2,
                                type: "assistant",
                              })
                          : null;
                    if (listMessages) {
                      const msgs = await listMessages();
                      childFailure = detectSoftFailure(msgs);
                    }
                  } catch {
                    // ignore message-read failures
                  }
                }

                let skippedCount = 0;
                if (childFailure) {
                  skippedCount = cancelParentWave(childFailure);
                }

                const doneMsg = childFailure
                  ? [
                      `Queued specialist subagent FAILED sequentially on GPU (role: ${displayRole}, task: "${meta.description}", sessionID: ${childSessionID}, reason: ${childFailure}).`,
                      skippedCount > 0
                        ? `Fail-fast wave policy skipped ${skippedCount} remaining queued specialist(s) in this wave so dependent work does not run on broken state.`
                        : `Inspect the child report/error before dispatching dependent tasks.`,
                    ].join("\n")
                  : [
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
            } catch (err) {
              const reason =
                err instanceof Error && err.message
                  ? err.message
                  : "execution error";
              cancelParentWave(reason);
              throw err;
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

        const failureMode = normalizeFailureMode(st.failureMode ?? baseFailureMode);
        appendSystemBlock(
          e.system,
          buildOrchestratorPrompt(commandName, failureMode),
          orchestratorMarker,
        );

        if (st.paused) {
          appendSystemBlock(
            e.system,
            `[SOLO-SWARM PAUSED: The user paused /${commandName}. Do NOT invoke the subagent tool. Briefly report current status/checkpoints and end your turn cleanly until /${commandName} resume.]`,
            "[SOLO-SWARM PAUSED:",
          );
        }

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
          description:
            "orchestrate dynamic specialists in a sequential 1-GPU queue [<objective>|on|off|status|mode|pause|resume|clear]",
          execute: async (m) => {
            const raw = (m.prompt?.text ?? "").trim();
            const lower = raw.toLowerCase();

            if (raw === "" || lower === "status") {
              throw new Error(await formatStatus(m.sessionID));
            }

            if (lower === "mode" || lower.startsWith("mode ")) {
              const arg = lower.slice(4).trim();
              if (arg !== "fail-fast" && arg !== "continue") {
                throw new Error(
                  `Invalid mode "${arg}". Expected: /${commandName} mode fail-fast | /${commandName} mode continue`,
                );
              }
              const prev = await getState(m.sessionID);
              await setState(m.sessionID, {
                ...(prev ?? {}),
                enabled: prev?.enabled ?? true,
                failureMode: arg,
                updatedAt: Date.now(),
              });
              return;
            }

            if (lower === "on") {
              const prev = await getState(m.sessionID);
              await setState(m.sessionID, {
                ...(prev ?? {}),
                enabled: true,
                paused: false,
                failureMode: prev?.failureMode ?? baseFailureMode,
                updatedAt: Date.now(),
              });
              return;
            }

            if (lower === "off") {
              await setState(m.sessionID, null);
              return;
            }

            if (lower === "pause") {
              const prev = await getState(m.sessionID);
              await setState(m.sessionID, {
                ...(prev ?? {}),
                enabled: true,
                paused: true,
                failureMode: prev?.failureMode ?? baseFailureMode,
                updatedAt: Date.now(),
              });
              // Cancel any queued (not-yet-started) subagents for this session branch;
              // let the currently active worker finish its edits cleanly.
              queue.failWaiters(
                (meta) =>
                  meta.rootSessionID === m.sessionID ||
                  meta.parentSessionID === m.sessionID,
                (meta) =>
                  new Error(
                    `Paused queued specialist [${meta.agent}] ("${meta.description}") because the user ran /${commandName} pause. Do not launch new subagents until /${commandName} resume.`,
                  ),
              );
              try {
                await ctx.session.command({
                  sessionID: m.sessionID,
                  name: "goal",
                  text: "pause",
                  ...(m.delivery !== undefined ? { delivery: m.delivery } : {}),
                });
              } catch {
                // ignore if no /goal was active (e.g. /soloswarm on mode)
              }
              return;
            }

            if (lower === "resume") {
              const prev = await getState(m.sessionID);
              await setState(m.sessionID, {
                ...(prev ?? {}),
                enabled: true,
                paused: false,
                failureMode: prev?.failureMode ?? baseFailureMode,
                updatedAt: Date.now(),
              });
              try {
                await ctx.session.command({
                  sessionID: m.sessionID,
                  name: "goal",
                  text: "resume",
                  ...(m.delivery !== undefined ? { delivery: m.delivery } : {}),
                });
              } catch {
                // ignore if no /goal was active
              }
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
            const prev = await getState(m.sessionID);
            await setState(m.sessionID, {
              enabled: true,
              paused: false,
              objective: raw,
              failureMode: prev?.failureMode ?? baseFailureMode,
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
