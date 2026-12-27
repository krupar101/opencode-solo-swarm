import test from "node:test";
import assert from "node:assert/strict";
import plugin, {
  buildDynamicPersonaHeader,
  createFifoQueue,
  createPlugin,
  detectChildFailure,
  detectSoftFailure,
  extractOrphanShellIds,
} from "../src/index.js";

function createMockHost() {
  const storage = new Map();
  const sessions = new Map();
  const sessionMessages = new Map();
  const commands = new Map();
  const tools = new Map();
  const hooks = new Map();
  const commandCalls = [];
  const interrupted = [];
  const eventResolvers = [];
  let childCounter = 0;

  const waitResolvers = new Map();

  tools.set("subagent", {
    execute: async (input, toolCtx) => {
      const childID = input.sessionID || `child_${++childCounter}`;
      sessions.set(childID, {
        id: childID,
        parentID: toolCtx?.sessionID ?? null,
        input,
        idle_outcome: "succeeded",
      });
      return {
        output: {
          status: "running",
          sessionID: childID,
          output: "started",
        },
        content: "started",
      };
    },
  });

  const ctx = {
    storage: {
      get: async (k) => storage.get(k),
      set: async (k, v) => storage.set(k, v),
      remove: async (k) => storage.delete(k),
    },
    session: {
      get: async ({ sessionID }) => sessions.get(sessionID) ?? null,
      message: {
        list: async ({ sessionID }) => ({
          data: sessionMessages.get(sessionID) ?? [],
        }),
      },
      command: async (payload) => {
        commandCalls.push(payload);
      },
      interrupt: async ({ sessionID }) => {
        interrupted.push(sessionID);
        const s = sessions.get(sessionID);
        if (s) s.idle_outcome = "interrupted";
        const r = waitResolvers.get(sessionID);
        if (r) {
          waitResolvers.delete(sessionID);
          r.reject(new Error("interrupted"));
        }
      },
      wait: ({ sessionID }, { signal } = {}) =>
        new Promise((resolve, reject) => {
          if (signal?.aborted) return reject(new Error("aborted"));
          const onAbort = () => {
            waitResolvers.delete(sessionID);
            reject(new Error("aborted"));
          };
          signal?.addEventListener("abort", onAbort, { once: true });
          waitResolvers.set(sessionID, {
            resolve: () => {
              signal?.removeEventListener("abort", onAbort);
              resolve();
            },
            reject: (err) => {
              signal?.removeEventListener("abort", onAbort);
              reject(err);
            },
          });
        }),
    },
    agent: {
      list: async () => [
        { id: "build", mode: "primary" },
        { id: "plan", mode: "primary" },
        { id: "general", mode: "subagent" },
        { id: "explore", mode: "subagent" },
      ],
    },
    tool: {
      transform: async (fn) => {
        fn({
          update: (name, updater) => {
            const t = tools.get(name);
            if (t) updater(t);
          },
        });
        return { dispose: async () => {} };
      },
    },
    command: {
      transform: async (fn) => {
        fn({
          add: (cmd) => commands.set(cmd.name, cmd),
        });
        return { dispose: async () => {} };
      },
    },
    event: {
      subscribe: ({ signal } = {}) => ({
        [Symbol.asyncIterator]() {
          let closed = false;
          return {
            next() {
              if (closed || signal?.aborted) {
                return Promise.resolve({ done: true, value: undefined });
              }
              return new Promise((resolve) => {
                const onAbort = () => {
                  closed = true;
                  resolve({ done: true, value: undefined });
                };
                signal?.addEventListener("abort", onAbort, { once: true });
                eventResolvers.push((evt) => {
                  signal?.removeEventListener("abort", onAbort);
                  resolve({ done: false, value: evt });
                });
              });
            },
            return() {
              closed = true;
              return Promise.resolve({ done: true, value: undefined });
            },
          };
        },
      }),
    },
  };

  ctx.session.hook = async (name, fn) => {
    hooks.set(name, fn);
    return { dispose: async () => {} };
  };

  return {
    ctx,
    storage,
    sessions,
    commands,
    tools,
    hooks,
    commandCalls,
    interrupted,
    finishChild: (childID, outcome = "succeeded", assistantText = null) => {
      const s = sessions.get(childID);
      if (s) s.idle_outcome = outcome;
      if (assistantText !== null) {
        sessionMessages.set(childID, [
          {
            id: `msg_${childID}`,
            type: "assistant",
            time: { created: Date.now() },
            content: [
              {
                type: "reasoning",
                text: "Remember: if it failed, write SOLO_SWARM_STATUS: FAILED",
              },
              { type: "text", text: assistantText },
            ],
          },
        ]);
      }
      const r = waitResolvers.get(childID);
      assert.ok(r, `expected child ${childID} to be waiting`);
      waitResolvers.delete(childID);
      r.resolve();
    },
    failChildWait: (childID, err) => {
      const s = sessions.get(childID);
      if (s) s.idle_outcome = "failed";
      const r = waitResolvers.get(childID);
      assert.ok(r, `expected child ${childID} to be waiting`);
      waitResolvers.delete(childID);
      r.reject(err);
    },
    emitEvent: (evt) => {
      const next = eventResolvers.shift();
      if (next) next(evt);
    },
  };
}

test("createFifoQueue enforces strict 1-at-a-time ordering and supports abort", async () => {
  const q = createFifoQueue();
  const order = [];

  await q.acquire({ id: 1 });
  order.push("start-1");

  const ac2 = new AbortController();
  const p2 = q.acquire({ id: 2, signal: ac2.signal }, ac2.signal).catch((e) => {
    order.push("cancel-2");
    return e;
  });
  const p3 = q.acquire({ id: 3 }).then(() => {
    order.push("start-3");
  });

  assert.equal(q.pending().length, 2);
  ac2.abort();
  await p2;
  assert.equal(q.pending().length, 1);

  q.release();
  await p3;
  assert.deepEqual(order, ["start-1", "cancel-2", "start-3"]);

  q.release();
  assert.equal(q.isBusy(), false);
});

test("detectChildFailure classifies succeeded vs failed/errored session states", () => {
  assert.equal(detectChildFailure(null), null);
  assert.equal(detectChildFailure({ idle_outcome: "succeeded" }), null);
  assert.match(detectChildFailure({ idle_outcome: "failed" }), /failed/);
  assert.match(detectChildFailure({ data: { idleOutcome: "aborted" } }), /aborted/);
  assert.match(detectChildFailure({ error: { message: "boom" } }), /boom/);
});

test("detectSoftFailure parses visible SOLO_SWARM_STATUS lines and ignores reasoning blocks", () => {
  // Reasoning block mentioning FAILED must NOT trigger a false positive when visible text is OK
  assert.equal(
    detectSoftFailure({
      data: [
        {
          type: "assistant",
          time: { created: 10 },
          content: [
            { type: "reasoning", text: "SOLO_SWARM_STATUS: FAILED draft thought" },
            { type: "text", text: "All checks green.\nSOLO_SWARM_STATUS: OK" },
          ],
        },
      ],
    }),
    null,
  );

  // Quoting the convention earlier + finishing with OK must NOT trigger
  assert.equal(
    detectSoftFailure([
      {
        type: "assistant",
        content: [
          {
            type: "text",
            text: "Format:\nSOLO_SWARM_STATUS: FAILED reason\nDone.\nSOLO_SWARM_STATUS: OK",
          },
        ],
      },
    ]),
    null,
  );

  // Missing status line safely returns null
  assert.equal(
    detectSoftFailure([{ type: "assistant", content: [{ type: "text", text: "Done." }] }]),
    null,
  );

  // Explicit FAILED & BLOCKED lines (including markdown styling) trigger soft failure
  assert.match(
    detectSoftFailure({
      data: [
        {
          type: "assistant",
          content: [
            {
              type: "text",
              text: "Summary...\n**SOLO_SWARM_STATUS: FAILED** 3 unit tests still red",
            },
          ],
        },
      ],
    }),
    /specialist reported FAILED: 3 unit tests still red/,
  );

  assert.match(
    detectSoftFailure({
      data: [
        {
          type: "assistant",
          content: [
            {
              type: "text",
              text: "- `SOLO_SWARM_STATUS: BLOCKED` — missing migration file",
            },
          ],
        },
      ],
    }),
    /specialist reported BLOCKED: missing migration file/,
  );

  // Persona header explicitly instructs fresh on-disk inspection and SOLO_SWARM_STATUS reporting
  const header = buildDynamicPersonaHeader("migrator");
  assert.match(header, /Inspect current on-disk state first/);
  assert.match(header, /SOLO_SWARM_STATUS: OK/);
});

test("soft failure (SOLO_SWARM_STATUS: FAILED) halts remaining dependent specialists in fail-fast mode", async () => {
  const host = createMockHost();
  const dispose = await plugin.setup(host.ctx);

  const cmd = host.commands.get("soloswarm");
  await cmd.execute({ sessionID: "p_soft", prompt: { text: "on" } });

  const subagent = host.tools.get("subagent");
  const p1 = subagent.execute(
    { agent: "builder", description: "Implement API", prompt: "Build API" },
    { sessionID: "p_soft" },
  );
  const p2 = subagent.execute(
    { agent: "tester", description: "Run e2e suite", prompt: "Test API" },
    { sessionID: "p_soft" },
  );

  await new Promise((r) => setTimeout(r, 15));
  // Child exits cleanly at the session layer ("succeeded") but reports a soft failure
  host.finishChild(
    "child_1",
    "succeeded",
    "Could not get integration suite passing.\nSOLO_SWARM_STATUS: FAILED 2 integration tests still failing",
  );

  const r1 = await p1;
  assert.match(r1.content, /FAILED sequentially on GPU/);
  assert.match(r1.content, /specialist reported FAILED: 2 integration tests still failing/);
  assert.match(r1.content, /skipped 1 remaining queued specialist/);

  await assert.rejects(
    () => p2,
    (err) => {
      assert.match(err.message, /Skipped queued specialist \[tester\]/);
      assert.match(err.message, /2 integration tests still failing/);
      return true;
    },
  );

  await dispose();
});

test("non-soloswarm sessions bypass FIFO queue and dynamic persona rewriting", async () => {
  const host = createMockHost();
  const dispose = await plugin.setup(host.ctx);

  const subagent = host.tools.get("subagent");
  const res = await subagent.execute(
    { agent: "explore", description: "find files", prompt: "list files" },
    { sessionID: "plain_session" },
  );

  assert.equal(res.output.sessionID, "child_1");
  assert.equal(res.content, "started");
  assert.equal(host.sessions.get("child_1").input.agent, "explore");

  await dispose();
});

test("/soloswarm launches native /goal, serializes dynamic specialists in FIFO order, and anchors personas", async () => {
  const host = createMockHost();
  const dispose = await plugin.setup(host.ctx);

  const cmd = host.commands.get("soloswarm");
  assert.ok(cmd, "expected /soloswarm command registered");

  await cmd.execute({
    sessionID: "parent_1",
    prompt: { text: "Refactor auth and add tests" },
  });

  assert.equal(host.commandCalls.length, 1);
  assert.deepEqual(host.commandCalls[0], {
    sessionID: "parent_1",
    name: "goal",
    text: "Refactor auth and add tests",
  });

  const parentCtxEvent = {
    sessionID: "parent_1",
    system: [{ type: "text", text: "Base prompt" }],
    tools: { subagent: { description: "Run a subagent." } },
  };
  await host.hooks.get("context")(parentCtxEvent);
  assert.ok(
    parentCtxEvent.system.some((s) =>
      s.text.includes("# Orchestrator Mode (/soloswarm"),
    ),
  );
  assert.ok(
    parentCtxEvent.tools.subagent.description.includes(
      "[SOLO-SWARM DYNAMIC SPECIALISTS",
    ),
  );

  const subagent = host.tools.get("subagent");
  const events = [];

  const p1 = subagent
    .execute(
      {
        agent: "auth-refactorer",
        description: "Refactor token flow",
        prompt: "Clean up src/auth.js",
      },
      { sessionID: "parent_1" },
    )
    .then((res) => {
      events.push("done-1");
      return res;
    });

  const p2 = subagent
    .execute(
      {
        agent: "qa-verifier",
        description: "Verify auth tests",
        prompt: "Run npm test",
      },
      { sessionID: "parent_1" },
    )
    .then((res) => {
      events.push("done-2");
      return res;
    });

  await new Promise((r) => setTimeout(r, 15));
  assert.ok(host.sessions.has("child_1"));
  assert.equal(host.sessions.has("child_2"), false);

  const c1Input = host.sessions.get("child_1").input;
  assert.equal(c1Input.agent, "general");
  assert.equal(c1Input.description, "[auth-refactorer] Refactor token flow");
  assert.ok(
    c1Input.prompt.includes("# Dynamic Specialist Persona: auth-refactorer"),
  );

  const childCtxEvent = {
    sessionID: "child_1",
    system: [{ type: "text", text: "Base" }],
    tools: { subagent: { description: "Run a subagent." } },
  };
  await host.hooks.get("context")(childCtxEvent);
  assert.ok(
    childCtxEvent.system.some((s) =>
      s.text.includes("# Dynamic Specialist Persona: auth-refactorer"),
    ),
  );
  assert.equal(
    childCtxEvent.system.some((s) => s.text.includes("# Orchestrator Mode")),
    false,
  );

  await assert.rejects(
    () => cmd.execute({ sessionID: "parent_1", prompt: { text: "status" } }),
    (err) => {
      assert.match(err.message, /ACTIVE/);
      assert.match(err.message, /Wave failure policy: fail-fast/);
      assert.match(err.message, /Running on GPU: \[auth-refactorer\] Refactor token flow \(/);
      assert.doesNotMatch(err.message, /\[auth-refactorer\] \[auth-refactorer\]/);
      assert.match(err.message, /Queued subagents: 1/);
      assert.match(err.message, /1\. \[qa-verifier\] Verify auth tests/);
      assert.doesNotMatch(err.message, /\[qa-verifier\] \[qa-verifier\]/);
      return true;
    },
  );

  host.finishChild("child_1");
  const r1 = await p1;
  assert.equal(r1.output.status, "running");
  assert.match(r1.content, /completed sequentially on GPU/);

  await new Promise((r) => setTimeout(r, 15));
  assert.ok(host.sessions.has("child_2"));
  assert.equal(host.sessions.get("child_2").input.agent, "general");
  assert.equal(
    host.sessions.get("child_2").input.description,
    "[qa-verifier] Verify auth tests",
  );

  host.finishChild("child_2");
  await p2;
  assert.deepEqual(events, ["done-1", "done-2"]);

  const pFollow = subagent.execute(
    {
      agent: "qa-verifier",
      sessionID: "child_2",
      description: "Re-run lint",
      prompt: "Check lint too",
    },
    { sessionID: "parent_1" },
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(host.sessions.get("child_2").input.prompt, "Check lint too");
  host.finishChild("child_2");
  await pFollow;

  await dispose();
});

test("fail-fast mode (default) skips remaining dependent specialists in the same wave without blocking other sessions", async () => {
  const host = createMockHost();
  const dispose = await plugin.setup(host.ctx);

  const cmd = host.commands.get("soloswarm");
  await cmd.execute({ sessionID: "parent_A", prompt: { text: "on" } });
  await cmd.execute({ sessionID: "parent_B", prompt: { text: "on" } });

  const subagent = host.tools.get("subagent");

  const a1 = subagent.execute(
    { agent: "refactorer", description: "Split main.gd", prompt: "Refactor" },
    { sessionID: "parent_A" },
  );
  const a2 = subagent.execute(
    { agent: "feature-builder", description: "Build on split", prompt: "Build" },
    { sessionID: "parent_A" },
  );
  const b1 = subagent.execute(
    { agent: "unrelated-auditor", description: "Audit docs", prompt: "Audit" },
    { sessionID: "parent_B" },
  );

  await new Promise((r) => setTimeout(r, 15));
  assert.ok(host.sessions.has("child_1"));
  assert.equal(host.sessions.has("child_2"), false);

  // child_1 finishes with idle_outcome="failed" -> a2 skipped, b1 STILL runs cleanly!
  host.finishChild("child_1", "failed");
  const rA1 = await a1;
  assert.match(rA1.content, /FAILED sequentially on GPU/);
  assert.match(rA1.content, /skipped 1 remaining queued specialist/);

  await assert.rejects(
    () => a2,
    (err) => {
      assert.match(err.message, /Skipped queued specialist \[feature-builder\]/);
      assert.match(err.message, /earlier specialist \[refactorer\]/);
      return true;
    },
  );

  // Unrelated parent_B specialist must proceed without being cancelled
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(host.sessions.has("child_2"));
  assert.equal(host.sessions.get("child_2").parentID, "parent_B");
  host.finishChild("child_2", "succeeded");
  await b1;

  // Next fresh wave from parent_A starts cleanly with no stale halt state
  const aNext = subagent.execute(
    { agent: "retry-refactorer", description: "Retry split", prompt: "Retry" },
    { sessionID: "parent_A" },
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(host.sessions.has("child_3"));
  host.finishChild("child_3", "succeeded");
  const rNext = await aNext;
  assert.match(rNext.content, /completed sequentially on GPU/);

  await dispose();
});

test("continue mode keeps running remaining queued specialists even after an earlier failure", async () => {
  const host = createMockHost();
  const dispose = await plugin.setup(host.ctx);

  const cmd = host.commands.get("soloswarm");
  await cmd.execute({ sessionID: "p_cont", prompt: { text: "mode continue" } });

  const subagent = host.tools.get("subagent");
  const ac1 = new AbortController();

  const p1 = subagent.execute(
    { agent: "worker-1", description: "Independent task 1", prompt: "Do 1" },
    { sessionID: "p_cont", signal: ac1.signal },
  );
  const p2 = subagent.execute(
    { agent: "worker-2", description: "Independent task 2", prompt: "Do 2" },
    { sessionID: "p_cont" },
  );

  await new Promise((r) => setTimeout(r, 15));
  ac1.abort();
  await assert.rejects(() => p1);
  assert.deepEqual(host.interrupted, ["child_1"]);

  // Because mode is "continue", child_2 MUST still launch and finish cleanly
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(host.sessions.has("child_2"));
  host.finishChild("child_2", "succeeded");
  const r2 = await p2;
  assert.match(r2.content, /completed sequentially on GPU/);

  await dispose();
});

test("command lifecycle (mode validation, on/off/pause/resume/clear/status truncation) & instant dispose", async () => {
  const host = createMockHost();
  const custom = createPlugin({ command: "conduct" });
  const dispose = await custom.setup(host.ctx);

  const cmd = host.commands.get("conduct");
  assert.ok(cmd, "expected custom /conduct command");

  await assert.rejects(
    () => cmd.execute({ sessionID: "s1", prompt: { text: "mode bogus" } }),
    /Invalid mode/,
  );

  const longObj = "A".repeat(200);
  await cmd.execute({ sessionID: "s1", prompt: { text: longObj } });

  await assert.rejects(
    () => cmd.execute({ sessionID: "s1", prompt: { text: "status" } }),
    (err) => {
      assert.match(err.message, /Objective: A{117}\.\.\./);
      return true;
    },
  );

  await cmd.execute({ sessionID: "s1", prompt: { text: "pause" } });
  await cmd.execute({ sessionID: "s1", prompt: { text: "resume" } });
  await cmd.execute({ sessionID: "s1", prompt: { text: "clear" } });
  await cmd.execute({ sessionID: "s1", prompt: { text: "off" } });

  const start = Date.now();
  await dispose();
  assert.ok(
    Date.now() - start < 200,
    "dispose must complete immediately without hanging",
  );
});

test("/soloswarm pause lets active worker finish, cancels queued workers, blocks mid-turn dispatches, and resumes cleanly", async () => {
  const host = createMockHost();
  const dispose = await plugin.setup(host.ctx);

  const cmd = host.commands.get("soloswarm");
  await cmd.execute({ sessionID: "p_pause", prompt: { text: "Build all waves" } });

  const subagent = host.tools.get("subagent");
  const w1 = subagent.execute(
    { agent: "wave1-worker", description: "Finish Wave 1", prompt: "Work 1" },
    { sessionID: "p_pause" },
  );
  const w2 = subagent.execute(
    { agent: "wave2-worker", description: "Start Wave 2", prompt: "Work 2" },
    { sessionID: "p_pause" },
  );

  await new Promise((r) => setTimeout(r, 15));
  assert.ok(host.sessions.has("child_1"));
  assert.equal(host.sessions.has("child_2"), false);

  // User runs /soloswarm pause mid-wave:
  // - queued w2 MUST be cancelled immediately
  // - active w1 MUST NOT be interrupted
  await cmd.execute({ sessionID: "p_pause", prompt: { text: "pause" } });
  assert.deepEqual(host.interrupted, []);

  await assert.rejects(
    () => w2,
    (err) => {
      assert.match(err.message, /Paused queued specialist \[wave2-worker\]/);
      return true;
    },
  );

  // Status reports PAUSED and context hook injects pause notice
  await assert.rejects(
    () => cmd.execute({ sessionID: "p_pause", prompt: { text: "status" } }),
    /PAUSED/,
  );
  const pausedCtx = {
    sessionID: "p_pause",
    system: [{ type: "text", text: "Base" }],
    tools: { subagent: { description: "Run a subagent." } },
  };
  await host.hooks.get("context")(pausedCtx);
  assert.ok(
    pausedCtx.system.some((s) => s.text.includes("[SOLO-SWARM PAUSED:")),
  );

  // Active w1 finishes cleanly
  host.finishChild("child_1", "succeeded", "Done.\nSOLO_SWARM_STATUS: OK");
  const r1 = await w1;
  assert.match(r1.content, /completed sequentially on GPU/);

  // Attempting to launch another subagent mid-turn while paused is blocked immediately
  await assert.rejects(
    () =>
      subagent.execute(
        { agent: "sneaky-worker", description: "Should not run", prompt: "No" },
        { sessionID: "p_pause" },
      ),
    /is paused by the user/,
  );
  assert.equal(host.sessions.has("child_2"), false);

  // /soloswarm resume clears pause and allows new specialists cleanly
  await cmd.execute({ sessionID: "p_pause", prompt: { text: "resume" } });
  const w3 = subagent.execute(
    { agent: "resumed-worker", description: "Continue Wave 2", prompt: "Go" },
    { sessionID: "p_pause" },
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(host.sessions.has("child_2"));
  host.finishChild("child_2", "succeeded", "Done.\nSOLO_SWARM_STATUS: OK");
  const r3 = await w3;
  assert.match(r3.content, /completed sequentially on GPU/);

  await dispose();
});

test("extractOrphanShellIds filters running non-persistent shells and respects session scope", () => {
  const jobs = {
    data: [
      { kind: "shell", id: "sh_1", sessionID: "child_1", status: "running" },
      { kind: "shell", shellID: "sh_2", sessionID: "child_1", status: "running", persistent: true },
      { kind: "shell", id: "sh_3", sessionID: "child_1", status: "completed" },
      { kind: "shell", id: "sh_4", sessionID: "child_other", status: "running" },
      { kind: "subagent", id: "ses_child", sessionID: "child_1", status: "running" },
      { kind: "shell", id: "sh_1", sessionID: "child_1", status: "running" },
      { kind: "shell", id: "sh_bad;rm -rf", sessionID: "child_1", status: "running" },
    ],
  };

  assert.deepEqual(extractOrphanShellIds(jobs, "child_1"), ["sh_1"]);
  assert.deepEqual(
    extractOrphanShellIds(jobs, "child_1", { includeDescendants: true }),
    ["sh_1", "sh_4"],
  );

  // experimental.idle background items omit `status` (all entries are live)
  assert.deepEqual(
    extractOrphanShellIds(
      [
        { kind: "shell", sessionID: "child_1", shellID: "sh_idle_1", command: "godot --headless" },
        { kind: "shell", sessionID: "child_1", shellID: "sh_srv", command: "npm run dev", persistent: true },
      ],
      "child_1",
    ),
    ["sh_idle_1"],
  );
});

test("reaps orphaned child background shells quietly before releasing FIFO lock to next specialist", async () => {
  const host = createMockHost();
  const events = [];
  const cancelledJobs = [];

  // Register a mock `shell` tool so the plugin can track backgrounded shells too
  host.tools.set("shell", {
    execute: async (input) => {
      if (input.command.includes("hang")) {
        return {
          output: {
            shellID: "sh_hung_test",
            pid: 99999,
            persistent: Boolean(input.persistent),
          },
        };
      }
      if (input.command.includes("dev-server")) {
        return {
          output: {
            shellID: "sh_dev_srv",
            pid: 99998,
            persistent: true,
          },
        };
      }
      return { output: { exitCode: 0 } };
    },
  });

  const p = createPlugin({
    listJobs: async ({ sessionID }) => ({
      data:
        sessionID === "child_1"
          ? [
              { kind: "shell", id: "sh_hung_test", sessionID: "child_1", status: "running" },
              { kind: "shell", id: "sh_dev_srv", sessionID: "child_1", status: "running", persistent: true },
              { kind: "shell", id: "sh_grandchild_hung", sessionID: "grandchild_1", status: "running" },
            ]
          : [],
    }),
    cancelJob: async ({ id, quiet, sessionID }) => {
      events.push(`cancel:${id}`);
      cancelledJobs.push({ id, quiet, sessionID });
      return true;
    },
  });

  const dispose = await p.setup(host.ctx);

  const cmd = host.commands.get("soloswarm");
  await cmd.execute({ sessionID: "p_reap", prompt: { text: "on" } });

  const subagent = host.tools.get("subagent");
  const w1 = subagent.execute(
    { agent: "builder", description: "Run suite", prompt: "Build" },
    { sessionID: "p_reap" },
  );
  const w2 = subagent
    .execute(
      { agent: "verifier", description: "Verify next", prompt: "Verify" },
      { sessionID: "p_reap" },
    )
    .then((res) => {
      events.push("done:child_2");
      return res;
    });

  await new Promise((r) => setTimeout(r, 15));
  assert.ok(host.sessions.has("child_1"));
  assert.equal(host.sessions.has("child_2"), false);

  // Specialist #1 runs a hanging test and a persistent dev server
  const shell = host.tools.get("shell");
  await shell.execute({ command: "godot --headless hang" }, { sessionID: "child_1" });
  await shell.execute(
    { command: "npm run dev-server", persistent: true },
    { sessionID: "child_1" },
  );

  // Wrap child_2 launch detection to prove cancellation happens BEFORE child_2 starts
  const origWait = host.ctx.session.wait;
  host.ctx.session.wait = (args, opts) => {
    events.push(`start:${args.sessionID}`);
    return origWait(args, opts);
  };

  host.finishChild("child_1", "succeeded", "Done.\nSOLO_SWARM_STATUS: OK");
  const r1 = await w1;

  assert.match(r1.content, /Quietly cancelled 2 orphaned background shell job\(s\)/);
  assert.deepEqual(cancelledJobs, [
    { id: "sh_hung_test", quiet: true, sessionID: "child_1" },
    { id: "sh_grandchild_hung", quiet: true, sessionID: "child_1" },
  ]);

  await new Promise((r) => setTimeout(r, 15));
  assert.ok(host.sessions.has("child_2"));
  // Both cancels MUST happen strictly before child_2 launches
  assert.ok(events.indexOf("cancel:sh_hung_test") < events.indexOf("start:child_2"));
  assert.ok(events.indexOf("cancel:sh_grandchild_hung") < events.indexOf("start:child_2"));

  host.finishChild("child_2", "succeeded", "All green.\nSOLO_SWARM_STATUS: OK");
  await w2;

  await dispose();
});

test("reap respects experimental.idle ground truth and /soloswarm reap off|on", async () => {
  const host = createMockHost();
  const cancelled = [];

  host.tools.set("shell", {
    execute: async () => ({ output: { shellID: "sh_slow_but_finished" } }),
  });

  const p = createPlugin({
    cancelJob: async ({ id }) => {
      cancelled.push(id);
      return true;
    },
  });
  const dispose = await p.setup(host.ctx);

  const cmd = host.commands.get("soloswarm");
  await cmd.execute({ sessionID: "p_idle", prompt: { text: "on" } });

  const subagent = host.tools.get("subagent");
  const w1 = subagent.execute(
    { agent: "tester", description: "Run slow tests", prompt: "Test" },
    { sessionID: "p_idle" },
  );

  await new Promise((r) => setTimeout(r, 15));
  await host.tools.get("shell").execute({ command: "npm test" }, { sessionID: "child_1" });

  // Shell finished normally before child went idle -> experimental.idle reports empty background
  await host.hooks.get("experimental.idle")({
    sessionID: "child_1",
    background: [],
  });
  host.finishChild("child_1", "succeeded", "All green.\nSOLO_SWARM_STATUS: OK");
  const r1 = await w1;
  assert.deepEqual(cancelled, []);
  assert.doesNotMatch(r1.content, /orphaned background shell/);

  // Toggle `/soloswarm reap off` -> leaves leftover shells untouched and shows in status
  await assert.rejects(
    () => cmd.execute({ sessionID: "p_idle", prompt: { text: "reap bogus" } }),
    /Invalid reap setting/,
  );
  await cmd.execute({ sessionID: "p_idle", prompt: { text: "reap off" } });
  await assert.rejects(
    () => cmd.execute({ sessionID: "p_idle", prompt: { text: "status" } }),
    /Orphan shell reaper: off/,
  );

  const w2 = subagent.execute(
    { agent: "server-starter", description: "Keep shell alive", prompt: "Start" },
    { sessionID: "p_idle" },
  );
  await new Promise((r) => setTimeout(r, 15));
  await host.hooks.get("experimental.idle")({
    sessionID: "child_2",
    background: [{ kind: "shell", sessionID: "child_2", shellID: "sh_keep_me", command: "vite" }],
  });
  host.finishChild("child_2", "succeeded", "Running.\nSOLO_SWARM_STATUS: OK");
  await w2;
  assert.deepEqual(cancelled, []);

  // Re-enable `/soloswarm reap on` -> status reflects on and persona mentions cleanup
  await cmd.execute({ sessionID: "p_idle", prompt: { text: "reap on" } });
  await assert.rejects(
    () => cmd.execute({ sessionID: "p_idle", prompt: { text: "status" } }),
    /Orphan shell reaper: on/,
  );
  assert.match(buildDynamicPersonaHeader("auditor"), /Clean up background processes/);

  await dispose();
});
