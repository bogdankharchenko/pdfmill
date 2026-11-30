import { PDFDocument, PDFName } from "@cantoo/pdf-lib";
import { build } from "esbuild";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import { beforeAll, describe, expect, it } from "vitest";

/**
 * The heap the listing gets: pdf-lib, the parsed PDF and everything it
 * builds. A Worker has 128 MB in all; past this the listing process crashes.
 */
const HEAP_MB = 64;
/** What one listing may leave behind once it's done. */
const MAX_RETAINED = 1024 * 1024;

let dir;
let bundle;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "pdfmill-memory-"));
  const out = join(dir, "entry.mjs");
  await build({ entryPoints: [fileURLToPath(new URL("./entry.ts", import.meta.url))], bundle: true, platform: "node", format: "esm", outfile: out, logLevel: "warning" });
  bundle = pathToFileURL(out).href;
});

/** A PDF with a page for each entry, holding those content streams, and an XObject dictionary to look names up in. */
async function pdf(pages) {
  const doc = await PDFDocument.create();
  const blank = doc.context.register(doc.context.stream("", { Type: "XObject", Subtype: "Form", BBox: [0, 0, 1, 1] }));
  for (const streams of pages) {
    const page = doc.addPage([612, 792]);
    page.node.newXObject("Blank", blank);
    const refs = streams.map((text) => doc.context.register(doc.context.stream(deflateSync(Buffer.from(text, "latin1")), { Filter: "FlateDecode" })));
    page.node.set(PDFName.of("Contents"), doc.context.obj(refs));
  }
  return doc.save();
}

/** Lists the PDF in a process with a capped heap: what happened, and what it left behind. */
function list(bytes) {
  const file = join(dir, `${Math.random().toString(36).slice(2)}.pdf`);
  writeFileSync(file, bytes);
  const script = fileURLToPath(new URL("./list.mjs", import.meta.url));
  return new Promise((resolve) => {
    execFile(process.execPath, [`--max-old-space-size=${HEAP_MB}`, "--expose-gc", script, bundle, file], (error, stdout) => {
      resolve(error ? { outcome: `crashed: ${error.message.split("\n")[0]}`, retained: 0 } : JSON.parse(stdout));
    });
  });
}

/** Lists it within the heap, finished or refused, leaving nothing behind. */
async function expectSmall(bytes) {
  const { outcome, retained } = await list(bytes);
  expect(["listed", "refused"]).toContain(outcome);
  expect(retained).toBeLessThan(MAX_RETAINED);
}

describe("listing the pictures of a hostile PDF", () => {
  it("stays small for millions of drawing instructions in a 9 KB file", async () => {
    // 8 MB of "q Q" (save, restore): parsed into a list it took about 390 MB.
    await expectSmall(await pdf([["q Q\n".repeat(2_097_000)]]));
  });

  it("stays small for 16 MB of drawing instructions in a 17 KB file", async () => {
    // The reported case: parsed into a list it took 751 MB. Past the 8 MB a stream may decode to, so refused early.
    const bytes = await pdf([["q Q ".repeat(4 * 1024 * 1024)]]);
    expect(bytes.length).toBeLessThan(20_000);
    await expectSmall(bytes);
  });

  it("stays small, and keeps nothing, for thousands of made-up names", async () => {
    // 9,999 different 100-character names on each of 7 pages: kept for good in
    // pdf-lib's name pool they took about 300 MB, 205 MB of it never freed.
    const name = (p, i) => `/r${p}n${i}`.padEnd(101, "_");
    await expectSmall(await pdf(Array.from({ length: 7 }, (_, p) => [Array.from({ length: 9_999 }, (_, i) => `${name(p, i)} Do\n`).join("")])));
  });

  it("stays small for one name 8 MB long", async () => {
    await expectSmall(await pdf([[`/${"x".repeat(8_000_000)} Do\n`]]));
  });

  it("stays small when stream after stream draws the same long names", async () => {
    // 48 streams of the same 10,000 127-character names: keeping each stream's list took about 160 MB.
    const names = Array.from({ length: 10_000 }, (_, i) => `/${String(i).padStart(127, "n")} Do\n`).join("");
    await expectSmall(await pdf([Array.from({ length: 48 }, () => names)]));
  });
});
