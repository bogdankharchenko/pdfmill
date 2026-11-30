import { PDFArray, PDFDict, PDFDocument, PDFName, PDFPageLeaf, type PDFRef, PDFString } from "@cantoo/pdf-lib";
import { describe, expect, it } from "vitest";
import type { InfoResponse } from "../src/replies";
import { type Ctx, sourceTitle } from "../src/sources";
import { b64, bucket, call, json, post, samplePdf } from "./helpers";

const fromB64 = (s: string) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));

/** Base64 for a file too big to spread into one call, as helpers' b64 does. */
function bigB64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Runs create, edit or merge and returns the PDF. */
async function pdf(path: string, body: Record<string, unknown>): Promise<Uint8Array> {
  const out = await json<{ base64: string }>(post(path, { ...body, output: { store: false } }));
  return fromB64(out.base64);
}

async function info(bytes: Uint8Array): Promise<InfoResponse> {
  return json<InfoResponse>(post("/pdf/info", { source: { base64: b64(bytes) } }));
}

/** Page objects in the file that aren't pages of it: what copying a link's target used to leave behind. */
async function orphanPages(bytes: Uint8Array): Promise<number> {
  const doc = await PDFDocument.load(bytes);
  const leaves = doc.context.enumerateIndirectObjects().filter(([, obj]) => obj instanceof PDFPageLeaf).length;
  return leaves - doc.getPageCount();
}

/**
 * A 3-page PDF ("Linked 1…3") whose page 1 links to page 3 three ways: by
 * page, by a named destination, and by a GoTo action. It also links to a
 * web page, and has bookmarks: "Start" (page 1) holding "End" (page 3).
 */
async function linkedPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.load(await samplePdf(3, "Linked"));
  const ctx = doc.context;
  const [p1, , p3] = doc.getPages();
  const link = (y: number, extra: Record<string, unknown>) => ctx.register(ctx.obj({ Type: "Annot", Subtype: "Link", Rect: [10, y, 110, y + 20], P: p1.ref, ...extra }));
  p1.node.set(
    PDFName.of("Annots"),
    ctx.obj([
      link(10, { Dest: [p3.ref, PDFName.of("Fit")] }),
      link(40, { Dest: PDFString.of("end") }),
      link(70, { A: { S: "GoTo", D: [p3.ref, PDFName.of("Fit")] } }),
      link(100, { A: { S: "URI", URI: PDFString.of("https://example.com/") } }),
    ]),
  );
  doc.catalog.set(PDFName.of("Names"), ctx.obj({ Dests: { Names: [PDFString.of("end"), ctx.obj([p3.ref, PDFName.of("Fit")])] } }));
  const root = ctx.nextRef();
  const start = ctx.nextRef();
  const end = ctx.nextRef();
  ctx.assign(end, ctx.obj({ Title: PDFString.of("End"), Parent: start, Dest: [p3.ref, PDFName.of("Fit")] }));
  ctx.assign(start, ctx.obj({ Title: PDFString.of("Start"), Parent: root, First: end, Last: end, Count: 1, Dest: [p1.ref, PDFName.of("Fit")] }));
  ctx.assign(root, ctx.obj({ Type: "Outlines", First: start, Last: start, Count: 2 }));
  doc.catalog.set(PDFName.of("Outlines"), root);
  return doc.save();
}

/** Where page `n`'s links go: a 1-based page, or the URL. */
const targets = (r: InfoResponse, n: number) => r.pages[n - 1].links.map((l) => l.url ?? l.page);

describe("links survive copying pages", () => {
  it("merge points each link at its page's new place, and copies no other pages", async () => {
    const bytes = await pdf("/pdf/merge", { sources: [{ base64: b64(await samplePdf(1)) }, { base64: b64(await linkedPdf()) }] });
    const r = await info(bytes);
    expect(targets(r, 2)).toEqual([4, 4, 4, "https://example.com/"]);
    expect(await orphanPages(bytes)).toBe(0);
  });

  it("drops a link whose page was left out, rather than keep a link to nowhere", async () => {
    const bytes = await pdf("/pdf/merge", { sources: [{ base64: b64(await linkedPdf()), pages: "1-2" }] });
    expect(targets(await info(bytes), 1)).toEqual(["https://example.com/"]);
    expect(await orphanPages(bytes)).toBe(0);
  });

  it("insertPdf keeps the links between the pages it inserts", async () => {
    const bytes = await pdf("/pdf/edit", { source: { base64: b64(await samplePdf(2)) }, operations: [{ op: "insertPdf", source: { base64: b64(await linkedPdf()) }, at: 2 }] });
    expect(targets(await info(bytes), 2)).toEqual([4, 4, 4, "https://example.com/"]);
    expect(await orphanPages(bytes)).toBe(0);
  });

  it("split keeps links inside a part and drops the ones to other parts", async () => {
    const out = await json<{ parts: { key: string }[] }>(post("/pdf/split", { source: { base64: b64(await linkedPdf()) }, ranges: ["1-2", "3"] }));
    const first = new Uint8Array(await (await bucket.get(out.parts[0].key))!.arrayBuffer());
    expect(targets(await info(first), 1)).toEqual(["https://example.com/"]);
    expect(await orphanPages(first)).toBe(0);
    const whole = await json<{ parts: { key: string }[] }>(post("/pdf/split", { source: { base64: b64(await linkedPdf()) }, ranges: ["1-3"] }));
    const all = new Uint8Array(await (await bucket.get(whole.parts[0].key))!.arrayBuffer());
    expect(targets(await info(all), 1)).toEqual([3, 3, 3, "https://example.com/"]);
  });

  it("selectPages moves links and bookmarks with their pages", async () => {
    const bytes = await pdf("/pdf/edit", { source: { base64: b64(await linkedPdf()) }, operations: [{ op: "selectPages", pages: "3,1" }] });
    const r = await info(bytes);
    expect(targets(r, 2)).toEqual([1, 1, 1, "https://example.com/"]);
    expect(r.bookmarks).toEqual([{ title: "Start", page: 2, children: [{ title: "End", page: 1, children: [] }] }]);
    expect(await orphanPages(bytes)).toBe(0);
  });

  it("removing a page removes links to it, and leaves its bookmark going nowhere", async () => {
    const r = await info(await pdf("/pdf/edit", { source: { base64: b64(await linkedPdf()) }, operations: [{ op: "removePages", pages: [3] }] }));
    expect(targets(r, 1)).toEqual(["https://example.com/"]);
    expect(r.bookmarks).toEqual([{ title: "Start", page: 1, children: [{ title: "End", page: null, children: [] }] }]);
  });

  it("a duplicated page links where the original does", async () => {
    const bytes = await pdf("/pdf/edit", { source: { base64: b64(await linkedPdf()) }, operations: [{ op: "duplicatePage", page: 1 }] });
    const r = await info(bytes);
    expect(targets(r, 2)).toEqual([4, 4, 4, "https://example.com/"]);
    expect(await orphanPages(bytes)).toBe(0);
  });

  it("leaves a file's own dangling links alone when no page was removed", async () => {
    // Page 1 links to a page object that isn't in the document.
    const doc = await PDFDocument.load(await samplePdf(2));
    const stray = doc.context.register(doc.context.obj({ Type: "Page" }));
    doc.getPage(0).node.set(PDFName.of("Annots"), doc.context.obj([doc.context.obj({ Type: "Annot", Subtype: "Link", Rect: [0, 0, 10, 10], Dest: [stray, PDFName.of("Fit")] })]));
    const r = await info(await pdf("/pdf/edit", { source: { base64: b64(await doc.save()) }, operations: [{ op: "rotatePages", degrees: 90 }] }));
    expect(targets(r, 1)).toEqual([null]);
  });
});

describe("bookmarks", () => {
  it("adds nested bookmarks after the document's own, in any script", async () => {
    const bytes = await pdf("/pdf/edit", {
      source: { base64: b64(await linkedPdf()) },
      operations: [{ op: "addBookmarks", bookmarks: [{ title: "Квартира 3 — план", page: -1, open: true, children: [{ title: "Détails", page: 2 }] }] }],
    });
    expect((await info(bytes)).bookmarks).toEqual([
      { title: "Start", page: 1, children: [{ title: "End", page: 3, children: [] }] },
      { title: "Квартира 3 — план", page: 3, children: [{ title: "Détails", page: 2, children: [] }] },
    ]);
  });

  it("replaces the document's own with replace: true", async () => {
    const r = await info(await pdf("/pdf/edit", { source: { base64: b64(await linkedPdf()) }, operations: [{ op: "addBookmarks", replace: true, bookmarks: [{ title: "Only", page: 2 }] }] }));
    expect(r.bookmarks).toEqual([{ title: "Only", page: 2, children: [] }]);
  });

  it("merge with bookmarks: true adds one per source, named by title or file name, holding its own", async () => {
    await bucket.put("tests/nav/Rent Roll.pdf", await samplePdf(2, "Rent"));
    const fd = new FormData();
    fd.append("options", JSON.stringify({
      bookmarks: true,
      sources: [
        { upload: "lease" },
        { key: "tests/nav/Rent Roll.pdf" },
        { base64: b64(await samplePdf(1)) },
        { base64: b64(await samplePdf(1)), title: "Floor plans" },
      ],
      output: { store: false },
    }));
    fd.append("lease", new File([await linkedPdf()], "Lease.pdf", { type: "application/pdf" }));
    const out = await json<{ base64: string }>(call("/pdf/merge", { method: "POST", body: fd }));
    expect((await info(fromB64(out.base64))).bookmarks).toEqual([
      { title: "Lease", page: 1, children: [{ title: "Start", page: 1, children: [{ title: "End", page: 3, children: [] }] }] },
      { title: "Rent Roll", page: 4, children: [] },
      { title: "Document 3", page: 6, children: [] },
      { title: "Floor plans", page: 7, children: [] },
    ]);
  });

  it("titles a URL source by its path, never its query", () => {
    const ctx = { uploads: [] } as unknown as Ctx;
    expect(sourceTitle({ url: "https://bucket.test/listings/Offering%20Memo.pdf?X-Amz-Signature=secret" }, 0, ctx)).toBe("Offering Memo");
    expect(sourceTitle({ url: "https://bucket.test/" }, 4, ctx)).toBe("Document 5");
    expect(sourceTitle({ key: "templates/Cover.PDF" }, 0, ctx)).toBe("Cover");
  });

  it("refuses a page that doesn't exist", async () => {
    const res = await post("/pdf/edit", { source: { base64: b64(await samplePdf(2)) }, operations: [{ op: "addBookmarks", bookmarks: [{ title: "X", page: 9 }] }] });
    expect(res.status).toBe(400);
  });

  it("is kept by an incremental save, after the original bytes", async () => {
    const original = await samplePdf(2);
    const bytes = await pdf("/pdf/edit", { source: { base64: b64(original) }, incremental: true, operations: [{ op: "addBookmarks", bookmarks: [{ title: "Two", page: 2 }] }] });
    expect(bytes.subarray(0, original.length)).toEqual(original);
    expect((await info(bytes)).bookmarks).toEqual([{ title: "Two", page: 2, children: [] }]);
  });
});

describe("addLink", () => {
  it("links an area to a web page or another page, where drawRectangle would draw it", async () => {
    const area = { x: 50, y: 100, width: 200, height: 30, origin: "top-left" };
    const bytes = await pdf("/pdf/edit", {
      source: { base64: b64(await samplePdf(3)) },
      operations: [
        { op: "addLink", page: 1, ...area, url: "https://spacexploration.test/tour?listing=42" },
        { op: "addLink", page: 1, ...area, y: 200, toPage: -1 },
        { op: "addLink", page: 2, x: 0, y: 0, width: 10, height: 10, url: "mailto:broker@example.com" },
      ],
    });
    const r = await info(bytes);
    // Top-left y 100 on a 792 pt page: the bottom edge is at 792 - 100 - 30.
    expect(r.pages[0].links).toEqual([
      { x: 50, y: 662, width: 200, height: 30, url: "https://spacexploration.test/tour?listing=42" },
      { x: 50, y: 562, width: 200, height: 30, page: 3 },
    ]);
    expect(targets(r, 2)).toEqual(["mailto:broker@example.com"]);
  });

  it("refuses script and file addresses, and needs exactly one target", async () => {
    const src = { base64: b64(await samplePdf(1)) };
    const link = { op: "addLink", page: 1, x: 0, y: 0, width: 10, height: 10 };
    for (const extra of [{ url: "javascript:alert(1)" }, { url: "file:///etc/passwd" }, {}, { url: "https://a.test/", toPage: 1 }]) {
      const res = await post("/pdf/edit", { source: src, operations: [{ ...link, ...extra }] });
      expect(res.status, JSON.stringify(extra)).toBe(400);
    }
  });
});

describe("setPageLabels", () => {
  it("labels front matter in roman numerals, then numbers with a prefix", async () => {
    const r = await info(
      await pdf("/pdf/edit", {
        source: { base64: b64(await samplePdf(6)) },
        operations: [{ op: "setPageLabels", ranges: [{ from: 1, style: "lowerRoman" }, { from: 3, prefix: "A-" }, { from: 5, style: "upperLetters", start: 26 }] }],
      }),
    );
    expect(r.pages.map((p) => p.label)).toEqual(["i", "ii", "A-1", "A-2", "Z", "AA"]);
  });

  it("numbers the pages before the first range 1, 2, …", async () => {
    const r = await info(await pdf("/pdf/edit", { source: { base64: b64(await samplePdf(4)) }, operations: [{ op: "setPageLabels", ranges: [{ from: 3, style: "none", prefix: "Back cover" }] }] }));
    expect(r.pages.map((p) => p.label)).toEqual(["1", "2", "Back cover", "Back cover"]);
  });

  it("refuses ranges out of order or past the last page", async () => {
    const src = { base64: b64(await samplePdf(3)) };
    for (const ranges of [[{ from: 2 }, { from: 2 }], [{ from: 4 }]]) {
      const res = await post("/pdf/edit", { source: src, operations: [{ op: "setPageLabels", ranges }] });
      expect(res.status).toBe(400);
    }
  });

  it("are null when a document sets none", async () => {
    expect((await info(await samplePdf(2))).pages.map((p) => p.label)).toEqual([null, null]);
  });
});

describe("/pdf/info lists annotations", () => {
  it("lists comments and highlights, not form fields or links", async () => {
    const doc = await PDFDocument.load(await samplePdf(1));
    const ctx = doc.context;
    const page = doc.getPage(0);
    page.node.set(
      PDFName.of("Annots"),
      ctx.obj([
        ctx.obj({ Type: "Annot", Subtype: "Text", Rect: [100, 100, 120, 120], Contents: PDFString.of("Check the roof") }),
        ctx.obj({ Type: "Annot", Subtype: "Highlight", Rect: [10, 10, 90, 20] }),
        ctx.obj({ Type: "Annot", Subtype: "Widget", Rect: [0, 0, 5, 5] }),
      ]),
    );
    expect((await info(await doc.save())).pages[0].annotations).toEqual([
      { type: "Text", x: 100, y: 100, width: 20, height: 20, contents: "Check the roof" },
      { type: "Highlight", x: 10, y: 10, width: 80, height: 10, contents: null },
    ]);
  });
});

describe("hostile navigation", () => {
  it("reads a looping outline and a self-referencing name tree without hanging", async () => {
    const doc = await PDFDocument.load(await samplePdf(1));
    const ctx = doc.context;
    const root = ctx.nextRef();
    const a = ctx.nextRef();
    const b = ctx.nextRef();
    ctx.assign(a, ctx.obj({ Title: PDFString.of("A"), Parent: root, Next: b, First: a, Dest: PDFString.of("loop") }));
    ctx.assign(b, ctx.obj({ Title: PDFString.of("B"), Parent: root, Next: a }));
    ctx.assign(root, ctx.obj({ Type: "Outlines", First: a, Last: b }));
    doc.catalog.set(PDFName.of("Outlines"), root);
    const tree = ctx.nextRef();
    ctx.assign(tree, ctx.obj({ Kids: [tree] }));
    doc.catalog.set(PDFName.of("Names"), ctx.obj({ Dests: tree }));
    const r = await info(await doc.save());
    expect(r.bookmarks).toEqual([
      { title: "A", page: null, children: [] },
      { title: "B", page: null, children: [] },
    ]);
  });

  it("lists at most 20,000 annotations and counts the rest", async () => {
    const doc = await PDFDocument.load(await samplePdf(1));
    const ctx = doc.context;
    const note = ctx.register(ctx.obj({ Type: "Annot", Subtype: "Square", Rect: [0, 0, 1, 1] }));
    doc.getPage(0).node.set(PDFName.of("Annots"), ctx.obj(Array.from({ length: 20_005 }, () => note)));
    const r = await info(await doc.save());
    expect(r.pages[0].annotations).toHaveLength(20_000);
    expect(r.annotationsOmitted).toBe(5);
  });

  it("still reports a file whose annotations aren't an array of dictionaries", async () => {
    const doc = await PDFDocument.load(await samplePdf(1));
    doc.getPage(0).node.set(PDFName.of("Annots"), doc.context.obj([1, PDFName.of("x"), doc.context.obj({ Subtype: "Link" })]));
    const r = await info(await doc.save());
    expect(r.pages[0].links).toEqual([]);
    expect(r.pageCount).toBe(1);
  });
});

describe("found in review", () => {
  it("writes a link's address so it can't become PDF syntax", async () => {
    const url = "https://a.test/a)/JS(app.alert(1))/S/JavaScript/X(\\";
    const bytes = await pdf("/pdf/edit", { source: { base64: b64(await samplePdf(1)) }, operations: [{ op: "addLink", page: 1, x: 0, y: 0, width: 50, height: 50, url }] });
    const doc = await PDFDocument.load(bytes);
    const action = doc.getPage(0).node.lookup(PDFName.of("Annots"), PDFArray).lookup(0, PDFDict).lookup(PDFName.of("A"), PDFDict);
    expect(action.lookup(PDFName.of("S"))).toBe(PDFName.of("URI"));
    expect(action.has(PDFName.of("JS"))).toBe(false);
    expect(targets(await info(bytes), 1)).toEqual([url]);
  });

  it("gives each copy of a page taken twice its own links, each going where it should", async () => {
    // Page 1 links to pages 3 (three ways) and to a web page.
    const bytes = await pdf("/pdf/merge", { sources: [{ base64: b64(await linkedPdf()), pages: [1, 1, 3] }] });
    const r = await info(bytes);
    expect(targets(r, 1)).toEqual([3, 3, 3, "https://example.com/"]);
    expect(targets(r, 2)).toEqual([3, 3, 3, "https://example.com/"]);
    expect(await orphanPages(bytes)).toBe(0);
    // A link added to one copy stays on that copy.
    const selected = await pdf("/pdf/edit", { source: { base64: b64(await linkedPdf()) }, operations: [{ op: "selectPages", pages: [1, 1] }, { op: "addLink", page: 1, x: 0, y: 0, width: 5, height: 5, toPage: 2 }] });
    const s = await info(selected);
    expect(s.pages[0].links).toHaveLength(2);
    expect(s.pages[1].links).toHaveLength(1);
  });

  it("an incremental save writes only what changed, not the links it copied from", async () => {
    const original = await linkedPdf();
    // Without object streams, every object the update writes appears as "n 0 obj".
    const out = await json<{ base64: string }>(post("/pdf/edit", { source: { base64: b64(original) }, incremental: true, operations: [{ op: "duplicatePage", page: 1 }], output: { store: false, useObjectStreams: false } }));
    const bytes = fromB64(out.base64);
    const before = await PDFDocument.load(original);
    const linkNumbers = before.getPage(0).node.lookup(PDFName.of("Annots"), PDFArray).asArray().map((ref) => (ref as PDFRef).objectNumber);
    const appended = new TextDecoder("latin1").decode(bytes.subarray(original.length));
    const written = new Set([...appended.matchAll(/(\d+) 0 obj/g)].map((m) => Number(m[1])));
    expect(written.size).toBeGreaterThan(0);
    expect(linkNumbers.filter((n) => written.has(n))).toEqual([]);
    expect((await info(bytes)).pageCount).toBe(4);
  });

  it("caps text a file repeats into a huge reply", async () => {
    const doc = await PDFDocument.load(await samplePdf(50));
    const ctx = doc.context;
    const note = ctx.register(ctx.obj({ Type: "Annot", Subtype: "Square", Rect: [0, 0, 1, 1], Contents: PDFString.of("x".repeat(5_000)) }));
    doc.getPage(0).node.set(PDFName.of("Annots"), ctx.obj(Array.from({ length: 20_000 }, () => note)));
    doc.catalog.set(PDFName.of("PageLabels"), ctx.obj({ Nums: [0, ctx.obj({ S: PDFName.of("A"), St: 20_000_000, P: PDFString.of("p".repeat(5_000)) })] }));
    const res = await post("/pdf/info", { source: { base64: bigB64(await doc.save()) } });
    const body = await res.text();
    expect(body.length).toBeLessThan(4_000_000);
    const r = JSON.parse(body) as InfoResponse;
    expect(r.pages[0].annotations[0].contents).toHaveLength(1_000);
    expect(r.annotationsOmitted).toBeGreaterThan(0);
    expect(r.pages.every((p) => (p.label ?? "").length <= 64)).toBe(true);
  });

  it("writes a letter label past 64 letters as digits", async () => {
    const r = await info(await pdf("/pdf/edit", { source: { base64: b64(await samplePdf(2)) }, operations: [{ op: "setPageLabels", ranges: [{ from: 1, style: "upperLetters", start: 1_000_000 }] }] }));
    expect(r.pages.map((p) => p.label)).toEqual(["1000000", "1000001"]);
  });

  it("points an open action written as a GoTo dictionary at the page's new place", async () => {
    const doc = await PDFDocument.load(await samplePdf(3));
    doc.catalog.set(PDFName.of("OpenAction"), doc.context.obj({ S: "GoTo", D: [doc.getPage(2).ref, PDFName.of("Fit")] }));
    const bytes = await pdf("/pdf/edit", { source: { base64: b64(await doc.save()) }, operations: [{ op: "selectPages", pages: [3, 1] }] });
    const out = await PDFDocument.load(bytes);
    const open = out.catalog.lookup(PDFName.of("OpenAction"));
    expect(open instanceof PDFArray && open.get(0)).toBe(out.getPage(0).ref);
    const removed = await PDFDocument.load(await pdf("/pdf/edit", { source: { base64: b64(await doc.save()) }, operations: [{ op: "removePages", pages: [3] }] }));
    expect(removed.catalog.has(PDFName.of("OpenAction"))).toBe(false);
  });

  it("refuses bookmarks nested deeper than they can be read back", async () => {
    const nest = (depth: number): Record<string, unknown> => ({ title: `L${depth}`, page: 1, ...(depth > 1 ? { children: [nest(depth - 1)] } : {}) });
    const ok = await post("/pdf/edit", { source: { base64: b64(await samplePdf(1)) }, operations: [{ op: "addBookmarks", bookmarks: [nest(32)] }] });
    expect(ok.status).toBe(200);
    for (const depth of [33, 3000]) {
      const res = await post("/pdf/edit", { source: { base64: b64(await samplePdf(1)) }, operations: [{ op: "addBookmarks", bookmarks: [nest(depth)] }] });
      expect(res.status, `depth ${depth}`).toBe(400);
    }
  });

  it("merge with bookmarks skips a source whose pages take none", async () => {
    const bytes = await pdf("/pdf/merge", { bookmarks: true, sources: [{ base64: b64(await samplePdf(1)), title: "One" }, { base64: b64(await samplePdf(1)), pages: "even", title: "None" }] });
    expect((await info(bytes)).bookmarks).toEqual([{ title: "One", page: 1, children: [] }]);
  });

  it("appends after an outline whose /Last is missing", async () => {
    const doc = await PDFDocument.load(await linkedPdf());
    doc.catalog.lookup(PDFName.of("Outlines"), PDFDict).delete(PDFName.of("Last"));
    const bytes = await pdf("/pdf/edit", { source: { base64: b64(await doc.save()) }, operations: [{ op: "addBookmarks", bookmarks: [{ title: "New", page: 2 }] }] });
    expect((await info(bytes)).bookmarks.map((b) => b.title)).toEqual(["Start", "New"]);
  });
});

describe("found in second review", () => {
  it("keeps an attachment added in the same incremental save that copies a page", async () => {
    // /Names as an indirect object: the copy writes the attachment into it.
    const doc = await PDFDocument.load(await samplePdf(2));
    doc.catalog.set(PDFName.of("Names"), doc.context.register(doc.context.obj({})));
    const source = { base64: b64(await doc.save()) };
    for (const step of [{ op: "duplicatePage", page: 1 }, { op: "selectPages", pages: [2, 1] }]) {
      const bytes = await pdf("/pdf/edit", { source, incremental: true, operations: [{ op: "attachFile", name: "rent-roll.csv", file: { base64: btoa("unit,rent\n1,900\n") } }, step] });
      expect((await info(bytes)).attachments.map((a) => a.name), step.op).toEqual(["rent-roll.csv"]);
    }
  });

  it("gives each copy of a page its own note, popup and reply thread", async () => {
    const doc = await PDFDocument.load(await samplePdf(2));
    const ctx = doc.context;
    const note = ctx.nextRef();
    const popup = ctx.nextRef();
    const reply = ctx.nextRef();
    ctx.assign(note, ctx.obj({ Type: "Annot", Subtype: "Text", Rect: [10, 10, 30, 30], Contents: PDFString.of("Roof?"), Popup: popup }));
    ctx.assign(popup, ctx.obj({ Type: "Annot", Subtype: "Popup", Rect: [40, 10, 140, 60], Parent: note }));
    ctx.assign(reply, ctx.obj({ Type: "Annot", Subtype: "Text", Rect: [10, 40, 30, 60], Contents: PDFString.of("Replaced 2024"), IRT: note }));
    doc.getPage(0).node.set(PDFName.of("Annots"), ctx.obj([note, popup, reply]));
    const out = await PDFDocument.load(await pdf("/pdf/merge", { sources: [{ base64: b64(await doc.save()), pages: [1, 1] }] }));
    for (const page of out.getPages()) {
      const [n, p, r] = page.node.lookup(PDFName.of("Annots"), PDFArray).asArray() as PDFRef[];
      const dict = (ref: PDFRef) => out.context.lookup(ref, PDFDict);
      expect(dict(n).get(PDFName.of("Popup"))).toBe(p);
      expect(dict(p).get(PDFName.of("Parent"))).toBe(n);
      expect(dict(r).get(PDFName.of("IRT"))).toBe(n);
    }
    const [first, second] = out.getPages().map((p) => p.node.lookup(PDFName.of("Annots"), PDFArray).get(0));
    expect(first).not.toBe(second);
  });

  it("stops reading bookmarks once their titles reach a million characters", async () => {
    const doc = await PDFDocument.load(await samplePdf(1));
    const ctx = doc.context;
    const title = PDFString.of("t".repeat(1_000));
    const root = ctx.nextRef();
    const refs = Array.from({ length: 5_000 }, () => ctx.nextRef());
    refs.forEach((ref, i) => ctx.assign(ref, ctx.obj({ Title: title, Parent: root, ...(i + 1 < refs.length ? { Next: refs[i + 1] } : {}) })));
    ctx.assign(root, ctx.obj({ Type: "Outlines", First: refs[0], Last: refs[refs.length - 1] }));
    doc.catalog.set(PDFName.of("Outlines"), root);
    const r = await info(await doc.save());
    expect(r.bookmarks.length).toBeLessThanOrEqual(1_001);
    expect(r.bookmarksTruncated).toBe(true);
  });

  it("takes a flat request body of a million numbers", async () => {
    const res = await post("/pdf/info", { source: { base64: b64(await samplePdf(1)) }, extra: new Array(1_000_000).fill(0) });
    expect(res.status).toBe(200);
  });
});
