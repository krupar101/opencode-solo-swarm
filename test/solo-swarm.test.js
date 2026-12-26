import test from "node:test";
import assert from "node:assert/strict";
import plugin, { createFifoQueue, createPlugin } from "../src/index.js";

function createMockHost() {
  const storage = new Map();
  const sessions = new Map();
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
      command: async (payload) => {
        commandCalls.push(payload);
      },
      interrupt: async ({ sessionID }) => {
        interrupted.push(sessionID);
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
    finishChild: (childID) => {
      const r = waitResolvers.get(childID);
      assert.ok(r, `expected child ${childID} to be waiting`);
      waitResolvers.delete(childID);
      r.resolve();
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

  // Parent context hook injects Orchestrator guidance & queue note
  const parentCtxEvent = {
    sessionID: "parent_1",
    system: [{ type: "text", text: "Base prompt" }],
    tools: { subagent: { description: "Run a subagent." } },
  };
  await host.hooks.get("context")(parentCtxEvent);
  assert.ok(
    parentCtxEvent.system.some((s) => s.text.includes("# Orchestrator Mode (/soloswarm")),
  );
  assert.ok(
    parentCtxEvent.tools.subagent.description.includes("[SOLO-SWARM DYNAMIC SPECIALISTS"),
  );

  // Dispatch 2 invented specialists simultaneously -> must run strictly sequentially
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

  // Give microtasks a tick: child_1 should be running, child_2 must NOT be spawned yet
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(host.sessions.has("child_1"));
  assert.equal(host.sessions.has("child_2"), false);

  const c1Input = host.sessions.get("child_1").input;
  assert.equal(c1Input.agent, "general");
  assert.equal(c1Input.description, "[auth-refactorer] Refactor token flow");
  assert.ok(c1Input.prompt.includes("# Dynamic Specialist Persona: auth-refactorer"));

  // Child context hook keeps persona anchored WITHOUT injecting Orchestrator prompt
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

  // Status shows child_1 running and 1 queued
  await assert.rejects(
    () => cmd.execute({ sessionID: "parent_1", prompt: { text: "status" } }),
    (err) => {
      assert.match(err.message, /ACTIVE/);
      assert.match(err.message, /Running on GPU: \[auth-refactorer\]/);
      assert.match(err.message, /Queued subagents: 1/);
      return true;
    },
  );

  // Complete child_1 -> child_2 starts next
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

  // Follow-up to existing sessionID does NOT duplicate persona header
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

test("aborting an active specialist interrupts the child and cleanly releases the FIFO lock", async () => {
  const host = createMockHost();
  const dispose = await plugin.setup(host.ctx);

  await host.commands
    .get("soloswarm")
    .execute({ sessionID: "p_abort", prompt: { text: "on" } });

  const subagent = host.tools.get("subagent");
  const ac1 = new AbortController();

  const p1 = subagent.execute(
    { agent: "slow-worker", description: "Long task", prompt: "Do work" },
    { sessionID: "p_abort", signal: ac1.signal },
  );
  const p2 = subagent.execute(
    { agent: "next-worker", description: "Next task", prompt: "Do next" },
    { sessionID: "p_abort" },
  );

  await new Promise((r) => setTimeout(r, 15));
  ac1.abort();
  await assert.rejects(() => p1);
  assert.deepEqual(host.interrupted, ["child_1"]);

  // Queue MUST NOT deadlock -> child_2 starts cleanly
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(host.sessions.has("child_2"));
  host.finishChild("child_2");
  await p2;

  await dispose();
});

test("command lifecycle (on/off/pause/resume/clear/status truncation) & instant dispose", async () => {
  const host = createMockHost();
  const custom = createPlugin({ command: "conduct" });
  const dispose = await custom.setup(host.ctx);

  const cmd = host.commands.get("conduct");
  assert.ok(cmd, "expected custom /conduct command");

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
  assert.ok(Date.now() - start < 200, "dispose must complete immediately without hanging");
});
