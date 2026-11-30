import { PDFDocument, PDFName } from "@cantoo/pdf-lib";
import { describe, expect, it } from "vitest";
import { inventory } from "../../src/pdfImages";

/** The most the process's peak memory may grow while one PDF is listed. A Worker has 128 MB in all. */
const BUDGET = 64 * 1024 * 1024;

/**
 * A PDF whose pages each draw what `content(page)` says, with an XObject
 * dictionary to look names up in. Compressed with CompressionStream, not pdf-lib, so building
 * it doesn't raise the peak the test then measures.
 */
async function pdf(pages: number, content: (page: number) => string): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  const blank = doc.context.register(doc.context.stream("", { Type: "XObject", Subtype: "Form", BBox: [0, 0, 1, 1] }));
  for (let p = 0; p < pages; p++) {
    const page = doc.addPage([612, 792]);
    page.node.newXObject("Blank", blank);
    const deflated = await deflate(new TextEncoder().encode(content(p)));
    page.node.set(PDFName.of("Contents"), doc.context.register(doc.context.stream(deflated, { Filter: "FlateDecode" })));
  }
  return PDFDocument.load(await doc.save());
}

/** The zlib form a FlateDecode stream holds. */
async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** How far the process's peak memory rose while listing the pictures. */
function peakGrowth(doc: PDFDocument): number {
  const before = process.resourceUsage().maxRSS * 1024;
  inventory(
    doc,
    doc.getPages().map((_, i) => i),
  );
  return process.resourceUsage().maxRSS * 1024 - before;
}

describe("listing the pictures of a hostile PDF", () => {
  it("stays small for millions of drawing instructions in a 9 KB file", async () => {
    // 8 MB of "q Q" (save, restore): parsed into a list it took about 390 MB.
    const doc = await pdf(1, () => "q Q\n".repeat(2_097_000));
    expect(peakGrowth(doc)).toBeLessThan(BUDGET);
  });

  it("stays small, and keeps nothing, for thousands of made-up names", async () => {
    // 9,999 different 100-character names on each of 7 pages: kept for good in
    // pdf-lib's name pool they took about 300 MB, 205 MB of it never freed.
    const name = (p: number, i: number) => `/r${p}n${i}`.padEnd(101, "_");
    const doc = await pdf(7, (p) => Array.from({ length: 9_999 }, (_, i) => `${name(p, i)} Do\n`).join(""));
    expect(peakGrowth(doc)).toBeLessThan(BUDGET);
    expect(peakGrowth(doc)).toBeLessThan(BUDGET);
  });

  it("stays small for one name 8 MB long", async () => {
    const doc = await pdf(1, () => `/${"x".repeat(8_000_000)} Do\n`);
    expect(peakGrowth(doc)).toBeLessThan(BUDGET);
  });
});
