import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

test("no event handler returns false by accident, because that blocks typing", () => {
  const bad = readdirSync("gui")
    .filter((f) => f.endsWith(".ts"))
    .flatMap((f) => readFileSync(`gui/${f}`, "utf8").split("\n").map((l, i) => ({ at: `${f}:${i + 1}`, l })))
    .filter(({ l }) => /\.on[a-z]+ = (async )?\(?\w*\)? => (?!\{|void |\(\(?\w+\.preventDefault)[^\n]*&&/.test(l));
  assert.deepEqual(bad.map((b) => b.at), []);
});
