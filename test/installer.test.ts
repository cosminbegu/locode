import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { crc32 } from "node:zlib";

const { default: fix, checksum } = createRequire(import.meta.url)("../build/fix-uninstaller.cjs");

test("the Windows uninstaller gets a correct checksum, and other programs stay as they are", async () => {
  const data = Buffer.alloc(200, 7);
  const header = Buffer.alloc(28);
  Buffer.from("efbeadde4e756c6c736f6674496e7374", "hex").copy(header, 4);
  header.writeUInt32LE(28 + data.length + 4, 24);
  const broken = Buffer.concat([Buffer.alloc(1024, 1), header, data, Buffer.from("bad!")]);
  const dir = mkdtempSync(join(tmpdir(), "locode-"));
  for (const name of ["x.__uninstaller.exe", "locode.exe"]) {
    writeFileSync(join(dir, name), broken);
    await fix({ path: join(dir, name) });
  }
  const fixed = readFileSync(join(dir, "x.__uninstaller.exe"));
  assert.equal(fixed.readUInt32LE(fixed.length - 4), crc32(fixed.subarray(512, -4)));
  assert.deepEqual(fixed.subarray(0, -4), broken.subarray(0, -4));
  assert.equal(checksum(fixed).stored, checksum(fixed).right);
  assert.deepEqual(readFileSync(join(dir, "locode.exe")), broken);
});
