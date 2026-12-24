import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import { dispatch, type Job, type Orchestrator, type WorkResult } from "../src/index.ts";
import { Bench, isCode, LEASE_MS, PASS, PRINCIPALS, stateOf, write } from "./support.ts";

let b: Bench;
let o: Orchestrator;
beforeEach(async () => {
  b = new Bench();
  o = await b.open();
});
afterEach(() => {
  o.close();
  b.close();
});

/** Heartbeats that fire only when a test says so. */
function manualHeartbeat() {
  const callbacks = new Set<() => void>();
  return {
    beat: () => {
      callbacks.forEach((callback) => {
        callback();
      });
    },
    every: (_: number, callback: () => void) => {
      callbacks.add(callback);
      return () => {
        callbacks.delete(callback);
      };
    },
    active: () => callbacks.size,
  };
}
const until = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => {
      resolve();
    });
  });

describe("dispatch", () => {
  it("runs separate scopes together and overlapping scopes in turn", async () => {
    await o.addTasks([
      b.task("one", { fileScopes: ["src/a.txt"] }),
      b.task("two", { fileScopes: ["src/b.txt"] }),
      b.task("three", { fileScopes: ["src/"] }),
    ]);
    const active = new Set<string>();
    const together: string[] = [];
    let arrived = 0;
    let open = () => {};
    const both = new Promise<void>((resolve) => {
      open = resolve;
    });
    const coder = async ({ task, worktree }: Job): Promise<WorkResult> => {
      active.add(task.id);
      if (task.id !== "tsk_three") {
        // Only finishes if the other separate-scope task is running at the same time.
        if (++arrived === 2) open();
        await both;
      }
      together.push([...active].sort().join("+"));
      write(worktree, { [task.id === "tsk_two" ? "src/b.txt" : "src/a.txt"]: `${task.id}\n` });
      active.delete(task.id);
      return PASS;
    };
    const { every, active: beating } = manualHeartbeat();
    const { ended } = await dispatch(o, {
      principals: PRINCIPALS,
      workers: { coder },
      heartbeatMs: 1000,
      every,
    });
    assert.equal(ended.length, 3);
    assert.equal(together[0], "tsk_one+tsk_two");
    assert.equal(together[2], "tsk_three");
    assert.deepEqual(new Set(o.status().map((t) => t.state)), new Set(["in_review"]));
    assert.equal(beating(), 0);
  });

  it("routes by profile and leaves work without a worker pending", async () => {
    await o.addTasks([b.reader("one"), b.task("two")]);
    const seen: string[] = [];
    await dispatch(o, {
      principals: PRINCIPALS,
      workers: {
        analyst: ({ task, worktree }) => {
          seen.push(task.id, readFileSync(join(worktree, "src/a.txt"), "utf8"));
          return Promise.resolve(PASS);
        },
      },
      heartbeatMs: 1000,
    });
    assert.deepEqual(seen, ["tsk_one", "a\n"]);
    assert.equal(stateOf(o, "tsk_two"), "pending");
  });

  it("leaves what policy refuses pending, names it and runs the rest", async () => {
    o.close();
    o = await b.open({
      authorize: ({ task }) => ({ allow: task?.id !== "tsk_one", reason: "denied" }),
    });
    await o.addTasks([b.reader("one"), b.reader("two")]);
    const analyst = () => Promise.resolve(PASS);
    const report = await dispatch(o, {
      principals: PRINCIPALS,
      workers: { analyst },
      heartbeatMs: 1000,
      every: manualHeartbeat().every,
    });
    assert.deepEqual(report, {
      ended: [{ taskId: "tsk_two", outcome: "pass" }],
      denied: ["tsk_one"],
    });
    assert.equal(stateOf(o, "tsk_one"), "pending");
  });

  for (const refused of ["renewal", "result"]) {
    it(`does not repeat work whose ${refused} policy refuses`, async () => {
      o.close();
      o = await b.open({
        authorize: ({ action, leaseEpoch }) => ({
          allow: leaseEpoch === null || (action === "task.lease") !== (refused === "renewal"),
          reason: "halted",
        }),
      });
      await o.addTasks([b.task("one")]);
      const heartbeat = manualHeartbeat();
      let runs = 0;
      const report = await dispatch(o, {
        principals: PRINCIPALS,
        workers: {
          coder: ({ worktree, signal }) => {
            if (++runs > 1) throw new Error("repeated");
            write(worktree, { "src/a.txt": "x\n" });
            heartbeat.beat();
            assert.equal(signal.aborted, refused === "renewal");
            return Promise.resolve(PASS);
          },
        },
        heartbeatMs: 1000,
        every: heartbeat.every,
      });
      assert.equal(runs, 1);
      assert.deepEqual(report.denied, ["tsk_one"]);
      assert.equal(stateOf(o, "tsk_one"), "pending");
    });
  }

  it("starts nothing on a branch that somebody else moved", async () => {
    await o.addTasks([b.reader("one")]);
    b.land({ "src/planted.txt": "x\n" });
    const analyst = () => Promise.resolve(PASS);
    await assert.rejects(
      dispatch(o, { principals: PRINCIPALS, workers: { analyst }, heartbeatMs: 1000 }),
      isCode("branch_moved"),
    );
  });

  it("keeps a slow worker's lease alive with heartbeats", async () => {
    await o.addTasks([b.reader("one")]);
    const { every, beat } = manualHeartbeat();
    const { ended } = await dispatch(o, {
      principals: PRINCIPALS,
      workers: {
        analyst: ({ signal }) => {
          for (let i = 0; i < 4; i++) {
            b.now += LEASE_MS - 1;
            beat();
          }
          assert.equal(signal.aborted, false);
          return Promise.resolve(PASS);
        },
      },
      heartbeatMs: 1000,
      every,
    });
    assert.deepEqual(ended, [{ taskId: "tsk_one", outcome: "pass" }]);
  });

  it("aborts a worker whose lease expired and retries the task", async () => {
    await o.addTasks([b.reader("one")]);
    const { every, beat } = manualHeartbeat();
    const { ended } = await dispatch(o, {
      principals: PRINCIPALS,
      workers: {
        analyst: ({ attempt }) => {
          if (attempt > 1) return Promise.resolve(PASS);
          b.now += LEASE_MS;
          queueMicrotask(beat);
          return new Promise(() => undefined); // Never returns and ignores the signal.
        },
      },
      heartbeatMs: 1000,
      every,
    });
    assert.deepEqual(
      ended.map((e) => e.outcome),
      ["lease_not_live", "pass"],
    );
    const receipts = o.exportRecords().filter((r) => r.schema === "Receipt");
    assert.deepEqual(
      receipts.map((r) => r.outcome),
      ["timeout", "pass"],
    );
  });

  it("tells a worker its task was cancelled", async () => {
    await o.addTasks([b.task("one")]);
    const { every, beat } = manualHeartbeat();
    let aborted = false;
    await dispatch(o, {
      principals: PRINCIPALS,
      workers: {
        coder: async ({ worktree, signal }) => {
          write(worktree, { "src/a.txt": "half" });
          await o.cancel("tsk_one");
          const stopped = until(signal);
          beat();
          await stopped;
          aborted = true;
          return PASS;
        },
      },
      heartbeatMs: 1000,
      every,
    });
    assert.equal(aborted, true);
    assert.equal(stateOf(o, "tsk_one"), "cancelled");
    assert.equal(o.submission("tsk_one"), null);
  });

  it("returns work uncharged when the session stops", async () => {
    await o.addTasks([b.task("one"), b.reader("two", { dependsOn: ["tsk_one"] })]);
    const session = new AbortController();
    const { ended } = await dispatch(o, {
      principals: PRINCIPALS,
      workers: {
        coder: async ({ signal }) => {
          session.abort();
          await until(signal).catch(() => undefined);
          return PASS;
        },
      },
      heartbeatMs: 1000,
      signal: session.signal,
    });
    assert.deepEqual(ended, [{ taskId: "tsk_one", outcome: "cancelled" }]);
    assert.deepEqual([o.status()[0]?.state, o.status()[0]?.failures], ["pending", 0]);
  });

  it("turns a crash into a failed attempt without exposing its message", async () => {
    await o.addTasks([b.reader("one")]);
    const { ended } = await dispatch(o, {
      principals: PRINCIPALS,
      workers: { analyst: () => Promise.reject(new Error("private detail")) },
      heartbeatMs: 1000,
    });
    assert.deepEqual(
      ended.map((e) => e.outcome),
      ["fail", "fail"],
    );
    assert.equal(stateOf(o, "tsk_one"), "failed");
    assert.doesNotMatch(JSON.stringify(o.exportRecords()), /private detail/);
  });

  it("takes over from a lease that a crash left behind", async () => {
    await o.addTasks([b.task("one"), b.task("two")]);
    await o.acquire("tsk_one", "writer-1");
    b.now += LEASE_MS;
    const { ended } = await dispatch(o, {
      principals: PRINCIPALS,
      workers: {
        coder: ({ worktree }) => {
          write(worktree, { "src/a.txt": "x\n" });
          return Promise.resolve(PASS);
        },
      },
      heartbeatMs: 1000,
    });
    assert.equal(ended.length, 2);
  });

  it("does not mistake an empty result for a stopped session", async () => {
    await o.addTasks([b.reader("one")]);
    let calls = 0;
    const { ended } = await dispatch(o, {
      principals: PRINCIPALS,
      workers: {
        analyst: () => {
          assert.ok(++calls < 10);
          return Promise.resolve((calls === 1 ? null : undefined) as never);
        },
      },
      heartbeatMs: 1000,
    });
    assert.deepEqual(
      ended.map((e) => e.outcome),
      ["fail", "fail"],
    );
    assert.equal(stateOf(o, "tsk_one"), "failed");
  });

  it("ends only the offending task when a worker leaves its scope", async () => {
    await o.addTasks([b.task("one"), b.reader("two")]);
    const { ended } = await dispatch(o, {
      principals: PRINCIPALS,
      workers: {
        coder: ({ worktree }) => {
          write(worktree, { "docs/c.txt": "x" });
          return Promise.resolve(PASS);
        },
        analyst: () => Promise.resolve(PASS),
      },
      heartbeatMs: 1000,
    });
    assert.deepEqual(
      new Map(ended.map((e) => [e.taskId, e.outcome])),
      new Map([
        ["tsk_one", "out_of_scope"],
        ["tsk_two", "pass"],
      ]),
    );
  });
});
