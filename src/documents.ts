import { unzipSync } from "fflate";

const KINDS = /\.(pdf|docx|xlsx|pptx)$/i;
export const isDocument = (name: string) => KINDS.test(name);
const MAX_UNPACKED = 200_000_000;

const plain = (xml: string) =>
  xml
    .replace(/<[^>]+>/g, "")
    .replace(/&#(x?)([0-9a-f]+);/gi, (_, hex, n) => {
      const code = parseInt(n, hex ? 16 : 10);
      return code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

/** Opens only the text parts, and refuses archives that would unpack to something huge. */
function parts(bytes: Uint8Array, wanted: RegExp): Map<string, string> {
  let size = 0;
  const files = unzipSync(bytes, {
    filter: (f) => {
      if (!wanted.test(f.name)) return false;
      if ((size += f.originalSize) > MAX_UNPACKED) throw new Error("This document is too large to read.");
      return true;
    },
  });
  return new Map(Object.entries(files).map(([name, data]) => [name, new TextDecoder().decode(data)]));
}
const numbered = (names: Iterable<string>) => [...names].sort((a, b) => Number(a.match(/(\d+)\.xml$/)?.[1] ?? 0) - Number(b.match(/(\d+)\.xml$/)?.[1] ?? 0));

function word(bytes: Uint8Array): string {
  const files = parts(bytes, /^word\/(document|footnotes)\.xml$/);
  const read = (xml = "") =>
    plain(
      xml
        .replace(/<w:(del|moveFrom)\b[^>]*>[\s\S]*?<\/w:\1>/g, "")
        .replace(/<w:instrText[\s\S]*?<\/w:instrText>/g, "")
        // Paragraphs inside a table cell stay on the line of their row.
        .replace(/<w:tc[ >][\s\S]*?<\/w:tc>/g, (cell) => `${cell.replace(/<\/w:p>(?=[\s\S]*<\/w:p>)/g, " ").replace(/<\/w:p>/g, "")} | `)
        .replace(/<w:tab\/>/g, "\t")
        .replace(/<w:br\b[^>]*\/>|<\/w:p>|<\/w:tr>/g, "\n"),
    ).replace(/\n{3,}/g, "\n\n").trim();
  const notes = read(files.get("word/footnotes.xml"));
  return read(files.get("word/document.xml")) + (notes ? `\n\nFootnotes:\n${notes}` : "");
}

function sheets(bytes: Uint8Array): string {
  const files = parts(bytes, /^xl\/(sharedStrings|workbook|_rels\/workbook\.xml|worksheets\/sheet\d+)\.(xml|rels)$/);
  const text = (xml: string) => plain([...xml.replace(/<rPh[\s\S]*?<\/rPh>/g, "").matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(""));
  const shared = [...(files.get("xl/sharedStrings.xml") ?? "").matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((m) => text(m[1]));
  const targets = new Map([...(files.get("xl/_rels/workbook.xml.rels") ?? "").matchAll(/<Relationship\b[^>]*>/g)].map((m) => [m[0].match(/\bId="([^"]+)"/)?.[1] ?? "", (m[0].match(/\bTarget="([^"]+)"/)?.[1] ?? "").replace(/^\/?(xl\/)?/, "xl/")]));
  const listed = [...(files.get("xl/workbook.xml") ?? "").matchAll(/<sheet\b[^>]*>/g)].map((m) => ({ name: plain(m[0].match(/\bname="([^"]*)"/)?.[1] ?? ""), file: targets.get(m[0].match(/\br:id="([^"]+)"/)?.[1] ?? "") ?? "" }));
  const order = listed.some((s) => files.has(s.file)) ? listed : numbered([...files.keys()].filter((n) => n.includes("worksheets/"))).map((file, i) => ({ name: `Sheet ${i + 1}`, file }));
  const cell = (s: string) => (/[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s);
  return order
    .filter((s) => files.has(s.file))
    .map(({ name, file }) => {
      const rows = [...files.get(file)!.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)].map((row) => {
        const cells: string[] = [];
        for (const c of (row[1] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
          const letters = c[1].match(/\br="([A-Z]+)/)?.[1];
          const at = letters ? [...letters].reduce((n, l) => n * 26 + l.charCodeAt(0) - 64, 0) - 1 : cells.length;
          const type = c[1].match(/\bt="(\w+)"/)?.[1];
          const value = c[2]?.match(/<v\b[^>]*>([\s\S]*?)<\/v>/)?.[1] ?? "";
          if (at < 1000) cells[at] = cell(type === "s" ? (shared[Number(value)] ?? "") : type === "inlineStr" ? text(c[2] ?? "") : plain(value));
        }
        return Array.from(cells, (v) => v ?? "").join(",");
      });
      return `Sheet "${name}" as CSV:\n${rows.join("\n")}`;
    })
    .join("\n\n");
}

function slides(bytes: Uint8Array): string {
  const files = parts(bytes, /^ppt\/slides\/slide\d+\.xml$/);
  return numbered(files.keys())
    .map((name, i) => `Slide ${i + 1}:\n${plain(files.get(name)!.replace(/<a:br\b[^>]*\/>|<\/a:p>/g, "\n")).replace(/\n{2,}/g, "\n").trim()}`)
    .join("\n\n");
}

async function pdf(bytes: Uint8Array): Promise<string> {
  const { extractText, getDocumentProxy } = await import("unpdf");
  // The reader takes ownership of what it is given, so it gets a copy.
  const { text } = await extractText(await getDocumentProxy(new Uint8Array(bytes)), { mergePages: false });
  return text.some((t) => t.trim()) ? text.map((t, i) => `Page ${i + 1}:\n${t.trim()}`).join("\n\n") : "";
}

/** The text of a PDF, Word, Excel or PowerPoint file. */
export async function readDocument(name: string, bytes: Uint8Array): Promise<string> {
  const kind = name.match(KINDS)?.[1].toLowerCase();
  let text: string;
  try {
    text = kind === "pdf" ? await pdf(bytes) : kind === "docx" ? word(bytes) : kind === "xlsx" ? sheets(bytes) : slides(bytes);
  } catch (e) {
    const why = (e as Error).message;
    throw new Error(/password/i.test(why) ? `${name} is protected with a password.` : /too large/.test(why) ? `${name} is too large to read.` : `${name} could not be read. It may be damaged or protected.`);
  }
  if (!text.trim()) throw new Error(`${name} contains no text. It may be a scan, which only a model that reads images can use.`);
  return text;
}
