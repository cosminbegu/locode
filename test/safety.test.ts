import "./env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { suggestCheck } from "../src/check.ts";
import { Checkpoints } from "../src/checkpoints.ts";
import { Git } from "../src/git.ts";
import { sandboxAvailable } from "../src/sandbox.ts";
import { outsideScope, parseScope, targets } from "../src/scope.ts";
import { network } from "../src/services.ts";
import { runShell } from "../src/tools.ts";
import { call, open, project } from "./helpers.ts";

const sh = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd, encoding: "utf8" });
function repository() {
  const root = project();
  sh(root, "init", "-q", "-b", "main");
  sh(root, "config", "user.name", "t");
  sh(root, "config", "user.email", "t@localhost");
  writeFileSync(join(root, "a.txt"), "one\n");
  writeFileSync(join(root, "b.txt"), "two\n");
  sh(root, "add", "-A");
  sh(root, "commit", "-qm", "first");
  return root;
}

test("going back restores every byte, and can itself be reversed", async () => {
  const root = repository();
  writeFileSync(join(root, ".gitattributes"), "* text=auto eol=lf\n");
  writeFileSync(join(root, ".gitignore"), "secret.env\n");
  writeFileSync(join(root, "crlf.txt"), "a\r\nb\r\n");
  writeFileSync(join(root, "bin.dat"), Buffer.from([0, 255, 13, 10, 0]));
  writeFileSync(join(root, "odd [name] é#.txt"), "x");
  mkdirSync(join(root, "node_modules"));
  writeFileSync(join(root, "node_modules/dep.js"), "dep");
  writeFileSync(join(root, "secret.env"), "k");
  writeFileSync(join(root, "huge [1].bin"), Buffer.alloc(21_000_000));
  sh(root, "add", "a.txt");
  const before = [sh(root, "status", "--porcelain"), sh(root, "rev-parse", "HEAD"), readFileSync(join(root, ".git/index")).toString("hex")];
  const points = new Checkpoints(root, project());
  const first = await points.save("start");
  assert.equal(await points.save("nothing changed"), first);
  assert.deepEqual([sh(root, "status", "--porcelain"), sh(root, "rev-parse", "HEAD")], before.slice(0, 2));

  writeFileSync(join(root, "crlf.txt"), "changed");
  rmSync(join(root, "a.txt"));
  rmSync(join(root, "bin.dat"));
  mkdirSync(join(root, "new/deep"), { recursive: true });
  writeFileSync(join(root, "new/deep/f.txt"), "new");
  writeFileSync(join(root, "secret.env"), "k2");
  assert.deepEqual((await points.difference(first)).sort(), ["a.txt", "bin.dat", "crlf.txt", "new/deep/f.txt"]);
  await points.restore(first);
  assert.equal(readFileSync(join(root, "crlf.txt"), "utf8"), "a\r\nb\r\n");
  assert.deepEqual([...readFileSync(join(root, "bin.dat"))], [0, 255, 13, 10, 0]);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "one\n");
  assert.ok(!existsSync(join(root, "new")));
  assert.deepEqual([readFileSync(join(root, "secret.env"), "utf8"), existsSync(join(root, "node_modules/dep.js")), existsSync(join(root, "huge [1].bin"))], ["k2", true, true]);

  const [undo] = await points.list();
  assert.match(undo.label, /^Before going back to: start/);
  await points.restore(undo.id);
  assert.equal(readFileSync(join(root, "crlf.txt"), "utf8"), "changed");
  assert.ok(existsSync(join(root, "new/deep/f.txt")) && !existsSync(join(root, "a.txt")));
  await assert.rejects(points.restore("../../x"), /does not exist/);
  await assert.rejects(points.restore("123-0001"), /does not exist/);
});

test("checkpoints work without a Git repository", async () => {
  const root = project();
  writeFileSync(join(root, "a.txt"), "1");
  const points = new Checkpoints(root, project());
  const id = await points.save("x");
  writeFileSync(join(root, "a.txt"), "2");
  await points.restore(id);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "1");
  assert.ok(!existsSync(join(root, ".git")));
});

test("commits only the chosen files, and discards precisely", async () => {
  const root = repository();
  const g = new Git(root);
  writeFileSync(join(root, "a.txt"), "ONE\n");
  rmSync(join(root, "b.txt"));
  writeFileSync(join(root, "c d.txt"), "new\n");
  writeFileSync(join(root, "*.txt"), "star\n");
  sh(root, "add", "a.txt");
  let v = await g.view();
  const find = (p: string) => v.changes.find((c) => c.path === p)!;
  assert.deepEqual(v.changes.map((c) => [c.path, c.state]).sort(), [["*.txt", "new"], ["a.txt", "changed"], ["b.txt", "deleted"], ["c d.txt", "new"]]);
  assert.deepEqual(await g.versions(find("a.txt")), { before: "one\n", after: "ONE\n" });
  // The name with a star must not match the other files.
  await g.commit("add star\n\nwith a body", [find("*.txt")]);
  assert.equal(sh(root, "show", "--name-only", "--format=%s", "HEAD").trim(), "add star\n\n*.txt");
  v = await g.view();
  assert.equal(v.changes.length, 3);
  await g.commit("remove b", [find("b.txt")]);
  await g.discard([find("a.txt")]);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "one\n");
  await g.discard([find("c d.txt")]);
  assert.deepEqual((await g.view()).changes, []);
  sh(root, "mv", "a.txt", "z.txt");
  v = await g.view();
  assert.deepEqual(v.changes, [{ path: "z.txt", from: "a.txt", state: "renamed" }]);
  await g.discard(v.changes);
  assert.ok(existsSync(join(root, "a.txt")) && !existsSync(join(root, "z.txt")));
  await assert.rejects(g.commit(" ", []), /Write a message/);
  await assert.rejects(g.push(), /no remote/);
  await assert.rejects(g.switchTo("--orphan", false), /dash/);
  await g.switchTo("work", true);
  assert.equal((await g.view()).branch, "work");
  assert.equal((await new Git(project()).view()).repo, false);
});

test("pushes and pulls with a remote", async () => {
  const [remote, a] = [project(), repository()];
  sh(remote, "init", "-q", "--bare", "-b", "main");
  sh(a, "remote", "add", "origin", remote);
  const g = new Git(a);
  await g.push();
  const b = project();
  sh(b, "clone", "-q", remote, ".");
  writeFileSync(join(b, "a.txt"), "from b\n");
  sh(b, "commit", "-qam", "b");
  sh(b, "push", "-q");
  await g.pull();
  assert.equal(readFileSync(join(a, "a.txt"), "utf8"), "from b\n");
  assert.deepEqual([(await g.view()).ahead, (await g.view()).upstream], [0, "origin/main"]);
});

test("a command's damage can be undone from the session", async () => {
  const root = repository();
  const { s, entries } = await open([call("run_command", { command: "rm a.txt && echo hi > made.txt" }), { content: "oops" }], {}, root);
  s.setAllowAll(true);
  await s.send("clean up", null);
  assert.ok(!existsSync(join(root, "a.txt")));
  const points = await s.checkpointList();
  assert.equal(points[0].label, "Before: clean up");
  s.setUnsaved("b.txt", "typing");
  await assert.rejects(s.restoreCheckpoint(points[0].id), /Save your open files/);
  s.setUnsaved("b.txt", null);
  await s.restoreCheckpoint(points[0].id);
  assert.ok(existsSync(join(root, "a.txt")) && !existsSync(join(root, "made.txt")));
  assert.ok(!entries().some((e) => e.kind === "error" || /No checkpoints/.test(e.text)));
  writeFileSync(join(root, "b.txt"), "mine\n");
  await s.gitDo("discard", { changes: (await s.gitView()).changes });
  assert.equal(readFileSync(join(root, "b.txt"), "utf8"), "two\n");
  await s.restoreCheckpoint((await s.checkpointList()).find((p) => p.label === "Before discarding changes")!.id);
  assert.equal(readFileSync(join(root, "b.txt"), "utf8"), "mine\n");
  const log = readFileSync(join(root, s.activityReport()), "utf8");
  assert.match(log, /Model \(m\) \| Ran command \| `rm a\.txt && echo hi > made\.txt` \| Command succeeded\. \| Automatic/);
  assert.match(log, /You \| Discarded changes/);
});

test("finds the systems a command names", () => {
  assert.deepEqual(targets("curl -s https://user:pw@Evil.example.com:8443/x.py && nmap -sV 10.1.2.3/24 host.test.org"), ["evil.example.com", "10.1.2.3", "host.test.org"]);
  assert.deepEqual(targets("ssh root@box.corp.net 'ls'"), ["box.corp.net"]);
  assert.deepEqual(targets("python3 src/stats.py --out result.json && cat README.md ./a.b/c.sh package-lock.json v1.2.3"), []);
  assert.deepEqual(targets("curl http://[2001:db8::1]/"), ["2001:db8::1"]);
  const scope = parseScope("*.example.com\n10.1.0.0/16\nhttps://shop.test/path\nOnly at night\n# x");
  assert.deepEqual(scope.rules, ["*.example.com", "10.1.0.0/16", "shop.test"]);
  assert.match(scope.notes, /Only at night/);
  assert.deepEqual(outsideScope("curl a.example.com 10.1.9.9 shop.test 127.0.0.1:80 http://localhost", scope), []);
  assert.deepEqual(outsideScope("curl example.com notexample.com 10.2.0.1 a.example.com.evil.io", scope), ["example.com", "notexample.com", "10.2.0.1", "a.example.com.evil.io"]);
  assert.deepEqual(outsideScope("curl evil.io", parseScope("only a note")), []);
});

test("leaving the scope asks, or is refused when nobody is there, and pages open by themselves otherwise", async () => {
  const { s, events, requests } = await open([call("run_command", { command: "echo curl https://evil.io" }), { content: "ok" }], { browserAuto: "open" }, project(), (e, s) => {
    if (e.type === "approval") setTimeout(() => s.decide(e.id, false, false, "not that one"));
  });
  const ask = (r: object) => (s as any).approve(r) as Promise<{ ok: boolean; reason?: string }>;
  const page = { kind: "browser", action: "Open", origin: "https://evil.io", opens: true };
  assert.equal((await ask(page)).ok, true);
  assert.equal((await ask({ ...page, opens: false })).ok, false);
  await s.changeSettings({ browserAuto: "all" });
  assert.equal((await ask({ ...page, opens: false })).ok, true);
  await assert.rejects(s.changeSettings({ browserAuto: "x" }), /not available/);
  s.changeProject({ scope: "good.io\nAsk first" });
  assert.equal((await ask(page)).ok, false);
  await s.send("go", null);
  assert.deepEqual(events.filter((e) => e.type === "approval").at(-1)!.outside, ["evil.io"]);
  assert.match(requests[0].messages[0].content, /authorized to test and connect to these systems: good\.io/);
  assert.match(requests[1].messages.at(-1).content, /not that one/);
  await s.changeSettings({ browserAuto: "open" });
  s.setAllowAll(true);
  const asked = events.filter((e) => e.type === "approval").length;
  assert.match((await ask(page)).reason!, /evil\.io is not in the scope/);
  assert.equal((await ask({ ...page, origin: "https://good.io", code: "fetch('https://evil.io/x')" })).ok, false);
  assert.equal(events.filter((e) => e.type === "approval").length, asked);
});

test("a failing check goes back to the model until it is fixed", async () => {
  const root = project();
  writeFileSync(join(root, "ok.sh"), "test ! -f bad.txt || { echo 'bad.txt is wrong'; exit 1; }\n");
  const approvals: any[] = [];
  const { s, requests, entries } = await open(
    [call("write_file", { path: "bad.txt", content: "x" }), { content: "finished" }, call("run_command", { command: "rm bad.txt" }), call("write_file", { path: "good.txt", content: "x" }), { content: "fixed" }],
    {},
    root,
    (e, s) => e.type === "approval" && (approvals.push(e.request), setTimeout(() => s.decide(e.id, true, false))),
  );
  (s as any).choices.check = "sh ok.sh";
  await s.send("write", null);
  assert.equal(requests.length, 5);
  assert.match(requests[2].messages.at(-1).content, /bad\.txt is wrong/);
  assert.deepEqual(entries().filter((e) => e.text.startsWith("Check:")).map((e) => e.state), ["failed", "ok"]);
  // Permission for the check is asked once.
  assert.equal(approvals.filter((a) => a.why).length, 1);
  assert.equal(suggestCheck(project()), "");
});

test("the same problem twice does not loop, and refusing the check turns it off", async () => {
  const root = project();
  const { s, requests } = await open([call("write_file", { path: "a.txt", content: "1" }), { content: "x" }, call("write_file", { path: "a.txt", content: "2" }), { content: "gave up" }], {}, root);
  s.setAllowAll(true);
  (s as any).choices.check = "echo always; exit 1";
  await s.send("go", null);
  assert.equal(requests.length, 4);
  const other = await open([call("write_file", { path: "a.txt", content: "1" })], {}, project(), (e, s) => e.type === "approval" && setTimeout(() => s.decide(e.id, !(e.request as any).why, false)));
  (other.s as any).choices.check = "touch ran.txt";
  await other.s.send("go", null);
  assert.ok(!existsSync(join(other.root, "ran.txt")));
  assert.equal(other.s.settings().project.checkOn, false);
});

test("a plan is shown first, can be changed, and nothing happens before approval", async () => {
  const root = project();
  const plans: string[] = [];
  const answers = [[false, "use b.txt"], [true, "Plan:\n1. write b.txt twice"]] as const;
  const { s, requests } = await open(
    [call("write_file", { path: "early.txt", content: "x" }), { content: "Plan:\n1. write a.txt" }, { content: "**Plan:**\n1. write b.txt" }, call("write_file", { path: "b.txt", content: "x" }), { content: "done" }, { content: "It is a folder." }],
    {},
    root,
    (e, s) => {
      if (e.type === "approval" && e.request.kind !== "plan") setTimeout(() => s.decide(e.id, true, false));
      if (e.type !== "approval" || e.request.kind !== "plan") return;
      const [ok, why] = answers[plans.push(e.request.text) - 1];
      setTimeout(() => s.decide(e.id, ok, false, why));
    },
  );
  s.setPlanFirst(true);
  await s.send("write a file", null);
  assert.ok(!existsSync(join(root, "early.txt")) && existsSync(join(root, "b.txt")));
  assert.equal(plans.length, 2);
  assert.ok(!requests[0].tools.some((t: any) => t.function.name === "write_file"));
  assert.ok(requests[3].tools.some((t: any) => t.function.name === "write_file"));
  assert.match(requests[3].messages.at(-1).content, /write b\.txt twice/);
  await s.send("what is this?", null);
  assert.equal(plans.length, 2);
});

test("offline blocks online models, pages and MCP servers, but not local ones", async () => {
  const online = { name: "Shop", url: "https://api.example.com/v1", key: "k", models: [{ id: "big" }], context: 9000 };
  const { s, entries, status } = await open([{ content: "local answer" }], { services: [online] });
  try {
    s.setOffline(true);
    assert.equal((await status()).offline, true);
    await s.send("hi", null);
    assert.ok(entries().some((e) => e.text === "local answer"));
    await s.useModel("api:Shop|big");
    await s.send("hi", null);
    assert.ok(entries().some((e) => e.kind === "error" && /Offline is on, so api\.example\.com/.test(e.text)));
    const page = await (s as any).approve({ kind: "browser", action: "Open", origin: "https://example.com", opens: true });
    assert.deepEqual([page.ok, /Offline/.test(page.reason)], [false, true]);
    assert.throws(() => s.findPlugins("a/b"), /Offline/);
    await assert.rejects(s.gitDo("push"), /Offline/);
    assert.equal((s as any).sandbox.mode, "local");
  } finally {
    s.setOffline(false);
  }
  assert.equal(network.offline, false);
});

test("the sandbox keeps commands inside the project", { skip: !sandboxAvailable }, async () => {
  const root = repository();
  const secret = join(project(), "key.txt");
  writeFileSync(secret, "hidden");
  const outside = join(homedir(), `.locode-sandbox-test-${process.pid}`);
  const run = (command: string, mode: "files" | "local" = "files") => runShell(command, root, { timeout: 15_000, sandbox: { mode, secrets: [secret] } });
  assert.equal((await run("echo hi > in.txt && cat in.txt")).output, "hi\n");
  assert.notEqual((await run(`touch ${outside}`)).code, 0);
  assert.ok(!existsSync(outside));
  assert.notEqual((await run(`cat ${secret}`)).code, 0);
  assert.notEqual((await run("echo x > .git/hooks/pre-commit")).code, 0);
  assert.notEqual((await run("mkdir -p .locode && echo x > .locode/scope.txt")).code, 0);
  assert.equal((await run("git add in.txt && git commit -qm x && git status --porcelain")).code, 0);
  assert.notEqual((await run("curl -sS -m 5 http://1.1.1.1", "local")).code, 0);
});
