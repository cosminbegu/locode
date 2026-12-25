import "./env.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkWhen, lastTime, nextTime, type Run, type Schedule, Scheduler } from "../src/schedules.ts";
import { project } from "./helpers.ts";

const at = (d: number, h: number, m = 0) => new Date(2026, 5, d, h, m).getTime(); // 1 June 2026 is a Monday
const plan = (when: Schedule["when"], since = 0): Schedule => ({ id: "x", root: "/", kind: "task", what: "w", when, on: true, since });

test("times are found on the right days", () => {
  const work = plan({ time: "08:00", days: [1, 2, 3, 4, 5] });
  assert.equal(lastTime(work, at(1, 7, 59)), at(1, 8) - 3 * 86_400_000);
  assert.equal(lastTime(work, at(1, 8)), at(1, 8));
  assert.equal(nextTime(work, at(1, 8)), at(2, 8));
  assert.equal(nextTime(work, at(5, 9)), at(8, 8));
  assert.equal(nextTime(plan({ time: "08:00", days: [1] }), at(1, 9)), at(8, 8));
  const often = plan({ every: 30 }, at(1, 8));
  assert.equal(lastTime(often, at(1, 9, 10)), at(1, 9));
  assert.equal(nextTime(often, at(1, 9, 10)), at(1, 9, 30));
  assert.throws(() => checkWhen({ time: "25:00", days: [1] }), /time/);
  assert.throws(() => checkWhen({ time: "08:00", days: [] }), /day/);
  assert.throws(() => checkWhen({ every: 1 }), /minutes/);
});

test("a missed time is made up for once, and tasks run one after another", async () => {
  const root = project();
  const ends: ((r: { ok: boolean; output: string }) => void)[] = [];
  const started: string[] = [];
  const finished: Run[] = [];
  const s = new Scheduler((job) => (started.push(job.what), { stop: () => ends.shift()!({ ok: false, output: "ended" }), done: new Promise((r) => ends.push(r)) }), () => {}, (r) => finished.push(r));
  const tick = () => new Promise((r) => setTimeout(r, 5));
  s.put({ root, kind: "task", what: "one", when: { every: 60 } });
  s.put({ root, kind: "web", what: "two", when: { every: 60 } });
  const now = Date.now();
  s.look(now);
  assert.deepEqual(started, []);
  s.look(now + 5.5 * 3600_000);
  s.look(now + 5.6 * 3600_000);
  assert.deepEqual(started, ["one"]);
  ends.shift()!({ ok: true, output: "fine" });
  await tick();
  assert.deepEqual(started, ["one", "two"]);
  s.stop();
  await tick();
  assert.deepEqual(finished.map((r) => [r.what, r.state, r.output]), [["one", "ok", "fine"], ["two", "stopped", "ended"]]);
  // Both lists are kept for the next start.
  const again = new Scheduler(() => assert.fail(), () => {}, () => {});
  assert.deepEqual(again.view().runs.map((r) => r.what), ["two", "one"]);
  const [one] = again.view().schedules;
  again.switch(one.id, false);
  assert.equal(again.view().schedules.find((x) => x.id === one.id)!.next, 0);
  again.remove(one.id);
  assert.equal(again.view().schedules.length, 1);
});
