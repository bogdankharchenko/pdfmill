import { PDFDocument, PDFName } from "@cantoo/pdf-lib";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { expectSmall, setUpHarness } from "./harness.mjs";

setUpHarness();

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

/**
 * A zlib stream holding one fixed-Huffman block that inflates to `size`
 * zero bytes: a literal, then matches of 258 bytes one back. zlib itself
 * would split it into blocks of a few MB.
 */
function oneBlock(size) {
  const bytes = [0x78, 0x01];
  let bit = 0;
  let acc = 0;
  const put = (value, count) => {
    // Huffman codes go in most significant bit first, everything else least significant first.
    for (let i = 0; i < count; i++) {
      acc |= ((value >> i) & 1) << bit;
      if (++bit === 8) {
        bytes.push(acc);
        acc = 0;
        bit = 0;
      }
    }
  };
  const code = (value, count) => put(Number.parseInt(value.toString(2).padStart(count, "0").split("").reverse().join(""), 2), count);
  put(1, 1); // last block
  put(1, 2); // fixed Huffman codes
  code(0x30, 8); // literal 0
  for (let n = 1; n + 258 <= size; n += 258) {
    code(0b11000101, 8); // length 258
    code(0, 5); // distance 1
  }
  code(0, 7); // end of block
  if (bit) bytes.push(acc);
  return Buffer.concat([Buffer.from(bytes), Buffer.alloc(4)]);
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

  it("stays small for a stream compressed twice whose first block inflates to 100 MB", async () => {
    // Building the second decoder reads the first one's whole first block, before any limit is on.
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    page.node.set(PDFName.of("Contents"), doc.context.register(doc.context.stream(oneBlock(100 * 1024 * 1024), { Filter: ["FlateDecode", "FlateDecode"] })));
    await expectSmall(await doc.save());
  });

  it("stays small when thousands of forms each draw one form of a thousand pictures", async () => {
    // Each form remembered its own copy of the thousand ids: about 10 million numbers.
    const doc = await PDFDocument.create();
    const pictures = {};
    for (let i = 0; i < 1_000; i++) {
      pictures[`I${i}`] = doc.context.register(doc.context.stream(new Uint8Array(4), { Type: "XObject", Subtype: "Image", Width: 2, Height: 2, ColorSpace: "DeviceGray", BitsPerComponent: 8 }));
    }
    const formOf = (ops, xobjects) => doc.context.register(doc.context.stream(ops, { Type: "XObject", Subtype: "Form", BBox: [0, 0, 1, 1], ...(xobjects ? { Resources: { XObject: xobjects } } : {}) }));
    const shared = formOf(Object.keys(pictures).map((name) => `/${name} Do`).join("\n"), pictures);
    const page = doc.addPage([612, 792]);
    // The forms have no resources of their own, so they find F in the page's.
    const xobjects = { F: shared };
    for (let g = 0; g < 9_999; g++) xobjects[`G${g}`] = formOf("/F Do");
    page.node.set(PDFName.of("Resources"), doc.context.obj({ XObject: xobjects }));
    const draws = Array.from({ length: 9_999 }, (_, g) => `/G${g} Do`).join("\n");
    page.node.set(PDFName.of("Contents"), doc.context.register(doc.context.stream(deflateSync(Buffer.from(draws)), { Filter: "FlateDecode" })));
    await expectSmall(await doc.save());
  });

  it("stays small when stream after stream draws the same long names", async () => {
    // 48 streams of the same 10,000 127-character names: keeping each stream's list took about 160 MB.
    const names = Array.from({ length: 10_000 }, (_, i) => `/${String(i).padStart(127, "n")} Do\n`).join("");
    await expectSmall(await pdf([Array.from({ length: 48 }, () => names)]));
  });
});
