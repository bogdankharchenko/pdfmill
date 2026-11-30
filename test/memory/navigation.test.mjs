import { PDFDocument, PDFName, PDFString } from "@cantoo/pdf-lib";
import { describe, it } from "vitest";
import { expectSmall, setUpHarness } from "./harness.mjs";

setUpHarness();

/** Lists it with /pdf/info's reader, and copies it as merge does, each within the heap. */
async function expectSmallToReadAndCopy(bytes) {
  await expectSmall(bytes, "info");
  await expectSmall(bytes, "copy");
}

describe("reading the bookmarks and links of a hostile PDF", () => {
  // Sizes are past what the readers keep (10,000 bookmarks, 50,000 names)
  // but small enough for pdf-lib to load the file itself in the capped heap.
  it("stays small for 30,000 chained bookmarks that loop back to the first", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage();
    const ctx = doc.context;
    const root = ctx.nextRef();
    const refs = Array.from({ length: 30_000 }, () => ctx.nextRef());
    refs.forEach((ref, i) => ctx.assign(ref, ctx.obj({ Title: PDFString.of(`Bookmark ${i}`), Parent: root, Next: refs[(i + 1) % refs.length], First: refs[0], Dest: [page.ref, PDFName.of("Fit")] })));
    ctx.assign(root, ctx.obj({ Type: "Outlines", First: refs[0], Last: refs[refs.length - 1] }));
    doc.catalog.set(PDFName.of("Outlines"), root);
    await expectSmallToReadAndCopy(await doc.save());
  });

  it("stays small for 60,000 named destinations used by a link on every page", async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const pages = Array.from({ length: 50 }, () => doc.addPage());
    const names = [];
    for (let i = 0; i < 60_000; i++) names.push(PDFString.of(`dest${String(i).padStart(7, "0")}`), ctx.obj([pages[i % pages.length].ref, PDFName.of("Fit")]));
    doc.catalog.set(PDFName.of("Names"), ctx.obj({ Dests: { Names: names } }));
    pages.forEach((p, i) => p.node.set(PDFName.of("Annots"), ctx.obj([ctx.obj({ Type: "Annot", Subtype: "Link", Rect: [0, 0, 10, 10], Dest: PDFString.of(`dest${String(59_999 - i).padStart(7, "0")}`) })])));
    await expectSmallToReadAndCopy(await doc.save());
  });

  it("stays small for a page with a million links", async () => {
    const doc = await PDFDocument.create();
    const ctx = doc.context;
    const [first, second] = [doc.addPage(), doc.addPage()];
    const link = ctx.register(ctx.obj({ Type: "Annot", Subtype: "Link", Rect: [0, 0, 10, 10], Dest: [second.ref, PDFName.of("Fit")] }));
    first.node.set(PDFName.of("Annots"), ctx.obj(Array.from({ length: 1_000_000 }, () => link)));
    await expectSmallToReadAndCopy(await doc.save());
  });
});
