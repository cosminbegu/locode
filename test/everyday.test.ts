import "./env.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, test } from "node:test";
import { strToU8, zipSync } from "fflate";
import { readDocument } from "../src/documents.ts";
import { find, type FindOptions, replaceIn } from "../src/find.ts";
import { usageText } from "../src/format.ts";
import { listFiles } from "../src/search.ts";
import { cleanEdit } from "../src/session.ts";
import { addUsage, monthUsage, noUsage } from "../src/usage.ts";
import { call, open, project } from "./helpers.ts";

const o = (query: string, more: Partial<FindOptions> = {}): FindOptions => ({ query, regex: false, matchCase: false, word: false, filter: "", ...more });
const zip = (files: Record<string, string>) => zipSync(Object.fromEntries(Object.entries(files).map(([n, t]) => [n, strToU8(t)])));

function pdf(text: string): Uint8Array {
  const stream = `BT /F1 12 Tf 20 100 Td (${text}) Tj ET`;
  const objects = ["<</Type/Catalog/Pages 2 0 R>>", "<</Type/Pages/Kids[3 0 R]/Count 1>>", "<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>", `<</Length ${stream.length}>>stream\n${stream}\nendstream`, "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"];
  let out = "%PDF-1.4\n";
  const at = objects.map((b, i) => {
    const here = out.length;
    out += `${i + 1} 0 obj\n${b}\nendobj\n`;
    return here;
  });
  const start = out.length;
  out += `xref\n0 6\n0000000000 65535 f \n${at.map((a) => `${String(a).padStart(10, "0")} 00000 n \n`).join("")}trailer<</Size 6/Root 1 0 R>>\nstartxref\n${start}\n%%EOF`;
  return strToU8(out);
}
const docx = zip({ "word/document.xml": "<w:document><w:body><w:p><w:r><w:t>Caf&#233; &amp; bar</w:t></w:r><w:del><w:r><w:delText>gone</w:delText></w:r></w:del></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>" });

test("reads the text of PDF and Office files", async () => {
  assert.equal(await readDocument("a.pdf", pdf("Hello invoice 42")), "Page 1:\nHello invoice 42");
  const doc = await readDocument("a.docx", docx);
  assert.match(doc, /^Café & bar\n+A \| B \|/);
  assert.ok(!doc.includes("gone"));
  const sheet = await readDocument("a.xlsx", zip({
    "xl/workbook.xml": '<workbook><sheets><sheet name="Second &amp; last" sheetId="2" r:id="rId2"/><sheet name="First" sheetId="1" r:id="rId1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Target="/xl/worksheets/sheet2.xml" Id="rId2"/></Relationships>',
    "xl/sharedStrings.xml": "<sst><si><t>Name</t></si><si><r><t>a, </t></r><r><t>b</t></r></si></sst>",
    "xl/worksheets/sheet1.xml": '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1"><v>3.5</v></c></row><row r="2"/><row r="3"><c r="B3" t="s"><v>1</v></c><c r="C3" s="1"/></row></sheetData></worksheet>',
    "xl/worksheets/sheet2.xml": '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>x</t></is></c></row></sheetData></worksheet>',
  }));
  assert.equal(sheet, 'Sheet "Second & last" as CSV:\nx\n\nSheet "First" as CSV:\nName,,3.5\n\n,"a, b",');
  const deck = await readDocument("a.pptx", zip({ "ppt/slides/slide10.xml": "<a:p><a:r><a:t>Ten</a:t></a:r></a:p>", "ppt/slides/slide2.xml": "<a:p><a:r><a:t>Two</a:t></a:r></a:p>" }));
  assert.equal(deck, "Slide 1:\nTwo\n\nSlide 2:\nTen");
  await assert.rejects(readDocument("a.pdf", strToU8("nonsense")), /a\.pdf could not be read/);
  await assert.rejects(readDocument("a.docx", strToU8("nonsense")), /could not be read/);
  await assert.rejects(readDocument("a.docx", zip({ "word/document.xml": "<w:p></w:p>" })), /contains no text/);
});

test("the model can read a document in the project but not write one", async () => {
  const root = project();
  writeFileSync(join(root, "report.docx"), docx);
  const { s, requests } = await open([call("read_file", { path: "report.docx" }), call("write_file", { path: "report.docx", content: "x" }), { content: "ok" }], {}, root);
  s.setAllowAll(true);
  await s.send("read @report.docx", null);
  assert.match(requests[0].messages.at(-1).content, /Café & bar/);
  assert.match(requests[1].messages.at(-1).content, /1\tCafé & bar/);
  assert.match(requests[2].messages.at(-1).content, /can only be read/);
  assert.deepEqual(readFileSync(join(root, "report.docx")), Buffer.from(docx));
  assert.throws(() => s.readFile("report.docx"), /cannot be edited here/);
});

test("finds text across lines, cases and file filters", async () => {
  const root = project();
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/a.ts"), "const total = 1;\r\nuse(total, Totals);\r\n");
  writeFileSync(join(root, "b.md"), "Total $1.00\n");
  writeFileSync(join(root, "latin.txt"), Buffer.from([0x74, 0x6f, 0x74, 0x61, 0x6c, 0xe9]));
  const files = await listFiles(root);
  const all = await find(root, files, o("total"));
  assert.deepEqual([all.total, all.files.map((f) => f.path)], [4, ["b.md", "src/a.ts"]]);
  assert.deepEqual(all.files[1].matches.map((m) => [m.line, m.column, m.text]), [[1, 7, "const total = 1;"], [2, 5, "use(total, Totals);"], [2, 12, "use(total, Totals);"]]);
  const n = async (x: FindOptions) => (await find(root, files, x)).total;
  assert.deepEqual([await n(o("total", { word: true })), await n(o("total", { matchCase: true })), await n(o("total", { filter: "*.ts" })), await n(o("total", { filter: "!src/" })), await n(o("$1.00")), await n(o("^use\\(\\w+", { regex: true })), await n(o("x*", { regex: true }))], [3, 2, 3, 1, 1, 1, 0]);
  await assert.rejects(find(root, files, o("(", { regex: true })), /not a valid regular expression/);
  assert.equal(replaceIn(root, "b.md", o("$1.00"), "$& $1 \\n")!.text, "Total $& $1 \\n\n");
  assert.equal(replaceIn(root, "src/a.ts", o("(\\w+) = (\\d)", { regex: true }), "$2:$1$$$9\\n")!.text, "const 1:total$$9\n;\r\nuse(total, Totals);\r\n");
  assert.equal(replaceIn(root, "latin.txt", o("total"), "x"), null);
});

test("replacing makes a checkpoint and stays inside the listed files", async () => {
  const root = project();
  for (const f of ["a.txt", "b.txt"]) writeFileSync(join(root, f), "old old\n");
  const { s } = await open([], {}, root);
  assert.deepEqual(await s.replace(o("old"), "new", ["a.txt", "b.txt", "../x", "/etc/hosts"]), { count: 4, files: 2 });
  assert.equal(readFileSync(join(root, "b.txt"), "utf8"), "new new\n");
  await s.restoreCheckpoint((await s.checkpointList())[0].id);
  assert.equal(readFileSync(join(root, "b.txt"), "utf8"), "old old\n");
  await assert.rejects(s.replace(o("nothing"), "x", ["a.txt"]), /nothing to replace/);
});

test("cleans up what models put around an edit", () => {
  const old = "    return a";
  assert.equal(cleanEdit("```python\n    return b\n```", old), "    return b");
  assert.equal(cleanEdit("Here you go:\n```py\n    return b\n```\nDone!", old), "    return b");
  assert.equal(cleanEdit("<think>hm</think>\n<change>\n    return b\n</change>", old), "    return b");
  assert.equal(cleanEdit("return b", old), "    return b");
  assert.equal(cleanEdit("if a:\n        return b\n    return c", old), "    if a:\n        return b\n    return c");
  assert.equal(cleanEdit("x\n\n", "y"), "x");
});

test("quick edit sends the lines with their surroundings and leaves the chat alone", async () => {
  const { s, requests } = await open([{ content: "  b()" }]);
  assert.equal(await s.quickEdit({ path: "x.js", before: "f(", lines: "  a()", after: ")", request: "call b" }), "  b()");
  assert.match(requests[0].messages[1].content, /f\(\n<change>\n  a\(\)\n<\/change>\n\)/);
  assert.equal(requests[0].tools, undefined);
  assert.equal(s.conversations().length, 0);
  await assert.rejects(s.quickEdit({ path: "x", before: "", lines: "a", after: "", request: " " }), /Say what/);
});

test("counts what online models use, and only those", async () => {
  assert.equal(usageText(addUsage(noUsage(), 1_500_000, 2_000, { in: 1, out: 5 })), "1.5M tokens sent, 2.0k received · about 1.51");
  assert.equal(usageText(addUsage(noUsage(), 500, 20)), "500 tokens sent, 20 received");
  const { s, status } = await open([{ content: "a" }]);
  await s.send("hi", null);
  assert.equal((await status()).usage.requests, 0);
  // The stand-in is on this computer, so the meter is called directly for an online address.
  const { meter } = await import("../src/llm.ts");
  const online = { kind: "openai" as const, url: "https://api.example.com", model: "big", label: "big", service: "Shop", ctx: 1000 };
  s.saveProfile("Shop|big", { priceIn: "2", priceOut: "10" });
  meter.onUsage!(online, 1_000_000, 100_000);
  assert.deepEqual((await status()).usage, { in: 1_000_000, out: 100_000, requests: 1, cost: 3, unpriced: 0 });
  assert.deepEqual(monthUsage(), [{ key: "Shop|big", usage: { in: 1_000_000, out: 100_000, requests: 1, cost: 3, unpriced: 0 } }]);
  await s.send("again", null);
  const { id } = s.conversations()[0];
  s.newChat();
  assert.equal((await status()).usage.requests, 0);
  s.openConversation(id);
  assert.equal((await status()).usage.cost, 3);
  assert.throws(() => s.saveProfile("Shop|big", { priceIn: "x" }), /must be a number/);
});
