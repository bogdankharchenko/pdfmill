import { PDFDocument, PDFHexString, PDFName, PDFRef, drawObject, popGraphicsState, pushGraphicsState, scale, translate } from "@cantoo/pdf-lib";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { inventory, toPixels } from "../src/pdfImages";
import { ImagesResponse } from "../src/replies";
import { b64, bucket, call, json, post } from "./helpers";

const fixture = (name: "TEST_PHOTO" | "TEST_CMYK" | "TEST_LOGO") => Uint8Array.from(atob((env as unknown as Record<string, string>)[name]), (ch) => ch.charCodeAt(0));
const isJpeg = (bytes: Uint8Array) => bytes[0] === 0xff && bytes[1] === 0xd8;
const fromB64 = (s: string) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));

/** Draws an image XObject by ref on a page, at its own size in points. */
function drawRef(doc: PDFDocument, pageIndex: number, ref: PDFRef, w: number, h: number, x = 0, y = 0) {
  const page = doc.getPage(pageIndex);
  const name = page.node.newXObject("Img", ref);
  page.pushOperators(pushGraphicsState(), translate(x, y), scale(w, h), drawObject(name), popGraphicsState());
}

/** A 4 × 2 RGB image stored with a PNG predictor (Up filter on row 2), as many PDF writers do. */
function predictedRgb(doc: PDFDocument): PDFRef {
  const row1 = [1, 10, 20, 30, 0, 0, 0, 0, 0, 0, 0, 0, 0]; // Sub filter: each pixel adds the one before
  const row2 = [2, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5]; // Up filter: adds the row above
  const stream = doc.context.flateStream(Uint8Array.from([...row1, ...row2]), {
    Type: "XObject",
    Subtype: "Image",
    Width: 4,
    Height: 2,
    ColorSpace: "DeviceRGB",
    BitsPerComponent: 8,
    DecodeParms: { Predictor: 15, Colors: 3, Columns: 4 },
  });
  return doc.context.register(stream);
}

/** A 1-bit two-colour palette image, 8 × 1: red, green, red, … */
function indexedImage(doc: PDFDocument): PDFRef {
  const cs = doc.context.obj([PDFName.of("Indexed"), PDFName.of("DeviceRGB"), 1, PDFHexString.of("FF000000FF00")]);
  const stream = doc.context.flateStream(Uint8Array.of(0b01010101), { Type: "XObject", Subtype: "Image", Width: 8, Height: 1, ColorSpace: cs, BitsPerComponent: 1 });
  return doc.context.register(stream);
}

/** Page 1: photo + logo. Page 2: the logo again, a CMYK photo and a predicted image. Page 3: the photo inside a form XObject (an embedded page). */
async function brochure() {
  const doc = await PDFDocument.create();
  const photo = await doc.embedJpg(fixture("TEST_PHOTO"));
  const logo = await doc.embedJpg(fixture("TEST_LOGO"));
  const cmyk = await doc.embedJpg(fixture("TEST_CMYK"));
  const p1 = doc.addPage([612, 792]);
  p1.drawImage(photo, { x: 50, y: 300, width: 320, height: 240 });
  p1.drawImage(logo, { x: 50, y: 700, width: 60, height: 30 });
  const p2 = doc.addPage([612, 792]);
  p2.drawImage(logo, { x: 50, y: 700, width: 60, height: 30 });
  p2.drawImage(cmyk, { x: 50, y: 300, width: 250, height: 200 });
  drawRef(doc, 1, predictedRgb(doc), 40, 20, 400, 100);
  drawRef(doc, 1, indexedImage(doc), 40, 5, 400, 50);

  const inner = await PDFDocument.create();
  inner.addPage([300, 300]).drawImage(await inner.embedJpg(fixture("TEST_PHOTO")), { x: 0, y: 0, width: 300, height: 225 });
  const [form] = await doc.embedPdf(await inner.save());
  doc.addPage([612, 792]).drawPage(form, { x: 100, y: 100 });
  return { bytes: await doc.save(), refs: { photo: photo.ref.objectNumber, logo: logo.ref.objectNumber, cmyk: cmyk.ref.objectNumber } };
}

async function images(body: Record<string, unknown>): Promise<ImagesResponse> {
  const res = await json<ImagesResponse>(post("/pdf/images", body));
  ImagesResponse.parse(res);
  return res;
}

describe("/pdf/images", () => {
  it("lists each picture once, with its pages, and drops stencils", async () => {
    const { bytes, refs } = await brochure();
    const res = await images({ source: { base64: b64(bytes) } });
    expect(res.pageCount).toBe(3);
    expect(res.pagesRead).toEqual([1, 2, 3]);
    const byId = new Map(res.images.map((i) => [i.id, i]));
    expect(byId.get(refs.photo)).toMatchObject({ page: 1, pages: [1], width: 640, height: 480, filter: "DCTDecode", available: true });
    expect(byId.get(refs.logo)).toMatchObject({ page: 1, pages: [1, 2], width: 120, height: 60 });
    expect(byId.get(refs.cmyk)).toMatchObject({ page: 2, colorSpace: "DeviceCMYK", components: 4, available: true });
    // The photo inside the embedded page is its own object, found through the form XObject.
    expect(res.images.filter((i) => i.page === 3 && i.width === 640)).toHaveLength(1);
    expect(res.images.find((i) => i.width === 8 && i.height === 1)).toMatchObject({ colorSpace: "Indexed", available: true });
    expect(res.images).toHaveLength(6);
    expect(res.previewsAvailable).toBe(true);
  });

  it("leaves out small pictures and caps the list, counting both", async () => {
    const { bytes, refs } = await brochure();
    const res = await images({ source: { base64: b64(bytes) }, minSide: 100, limit: 2 });
    expect(res.images.map((i) => i.id)).toEqual([refs.photo, refs.cmyk]);
    expect(res.skipped).toEqual({ small: 3, overLimit: 1 });
    expect(res.images.every((i) => i.preview === undefined)).toBe(true);
  });

  it("reads only the pages asked for, up to maxPages", async () => {
    const { bytes } = await brochure();
    const res = await images({ source: { base64: b64(bytes) }, pages: "2-3", maxPages: 1 });
    expect(res.pagesRead).toEqual([2]);
    expect(res.images.every((i) => i.page === 2)).toBe(true);
  });

  it("adds JPEG previews, long side as asked, up to previewLimit", async () => {
    const { bytes, refs } = await brochure();
    const res = await images({ source: { base64: b64(bytes) }, minSide: 100, preview: 128, previewLimit: 1 });
    const [first, second] = res.images;
    expect(first.id).toBe(refs.photo);
    expect(first.preview).toMatchObject({ mimeType: "image/jpeg", width: 128, height: 96 });
    expect(isJpeg(fromB64(first.preview!.base64))).toBe(true);
    expect(second.preview).toBeUndefined();
  });

  it("returns a stored JPEG byte for byte, and converts the rest to JPEG", async () => {
    const { bytes, refs } = await brochure();
    const all = await images({ source: { base64: b64(bytes) } });
    const predicted = all.images.find((i) => i.width === 4)!.id;
    const res = await images({ source: { base64: b64(bytes) }, ids: [refs.photo, refs.cmyk, predicted, 999999], store: false });
    const files = res.files!;
    expect(files[0]).toMatchObject({ id: refs.photo, page: 1, mimeType: "image/jpeg", converted: false, width: 640, height: 480 });
    expect(fromB64((files[0] as { base64: string }).base64)).toEqual(fixture("TEST_PHOTO"));
    expect(files[1]).toMatchObject({ id: refs.cmyk, page: 2, mimeType: "image/jpeg", converted: true });
    expect(isJpeg(fromB64((files[1] as { base64: string }).base64))).toBe(true);
    expect(files[2]).toMatchObject({ id: predicted, mimeType: "image/jpeg", converted: true });
    expect(files[3]).toEqual({ id: 999999, error: "No picture 999999 on the pages read" });
  });

  it('with format "original", gives PNG for decoded pictures and refuses a CMYK JPEG', async () => {
    const { bytes, refs } = await brochure();
    const all = await images({ source: { base64: b64(bytes) } });
    const predicted = all.images.find((i) => i.width === 4)!.id;
    const res = await images({ source: { base64: b64(bytes) }, ids: [predicted, refs.cmyk], format: "original", store: false });
    expect(res.files![0]).toMatchObject({ mimeType: "image/png", converted: true });
    const png = fromB64((res.files![0] as { base64: string }).base64);
    expect([...png.subarray(1, 4)].map((c) => String.fromCharCode(c)).join("")).toBe("PNG");
    expect(res.files![1]).toMatchObject({ id: refs.cmyk, error: expect.stringContaining("CMYK") });
  });

  it("stores files in R2 with signed links by default", async () => {
    const { bytes, refs } = await brochure();
    const res = await images({ source: { base64: b64(bytes) }, ids: [refs.photo], prefix: "test-images/" });
    const file = res.files![0] as { key: string; url: string };
    expect(file.key).toBe(`test-images/page-1-image-${refs.photo}.jpg`);
    expect(await (await bucket.get(file.key))!.arrayBuffer()).toEqual(fixture("TEST_PHOTO").buffer);
    expect(file.url).toContain("sig=");
  });

  it("undoes PNG predictors and expands palettes when decoding", async () => {
    const { bytes } = await brochure();
    const doc = await PDFDocument.load(bytes);
    const found = inventory(doc, [1]);
    const predicted = toPixels(found.images.find((i) => i.width === 4)!);
    expect(predicted.channels).toBe(3);
    expect([...predicted.pixels]).toEqual([10, 20, 30, 10, 20, 30, 10, 20, 30, 10, 20, 30, 15, 25, 35, 15, 25, 35, 15, 25, 35, 15, 25, 35]);
    const indexed = toPixels(found.images.find((i) => i.width === 8)!);
    expect([...indexed.pixels.subarray(0, 6)]).toEqual([255, 0, 0, 0, 255, 0]);
  });

  it("returns a JPEG stored under a text filter as the JPEG it is", async () => {
    // ReportLab stores photos as [/ASCII85Decode /DCTDecode]; some writers use hex.
    for (const [filter, text] of [["ASCII85Decode", ascii85], ["ASCIIHexDecode", hex]] as const) {
      const doc = await PDFDocument.create();
      doc.addPage([612, 792]);
      const photo = doc.context.register(
        doc.context.stream(text(fixture("TEST_PHOTO")), { Type: "XObject", Subtype: "Image", Width: 640, Height: 480, ColorSpace: "DeviceRGB", BitsPerComponent: 8, Filter: [filter, "DCTDecode"] }),
      );
      drawRef(doc, 0, photo, 320, 240);
      const bytes = await doc.save();
      const listed = await images({ source: { base64: b64(bytes) }, preview: 64 });
      expect(listed.images).toMatchObject([{ id: photo.objectNumber, width: 640, height: 480, filter: "DCTDecode", available: true }]);
      expect(listed.images[0].preview).toMatchObject({ mimeType: "image/jpeg", width: 64 });
      const res = await images({ source: { base64: b64(bytes) }, ids: [photo.objectNumber], store: false });
      expect(res.files![0]).toMatchObject({ id: photo.objectNumber, mimeType: "image/jpeg", converted: false });
      expect(fromB64((res.files![0] as { base64: string }).base64)).toEqual(fixture("TEST_PHOTO"));
    }
  });

  it("says why a picture can't be returned, in the list and when asked for it", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const picture = (dict: Record<string, unknown>, data: Uint8Array | string = new Uint8Array(64)) =>
      doc.context.register(doc.context.stream(data, { Type: "XObject", Subtype: "Image", Width: 640, Height: 480, ColorSpace: "DeviceRGB", BitsPerComponent: 8, ...dict }));
    const cases = [
      [picture({ Filter: "JPXDecode" }), "JPEG 2000 (JPXDecode), which this API can't decode"],
      [picture({ Filter: "CCITTFaxDecode", ColorSpace: "DeviceGray", BitsPerComponent: 1 }), "a black-and-white scan (CCITTFaxDecode), which this API can't decode"],
      [picture({ Filter: ["FlateDecode", "DCTDecode"] }), "a JPEG stored as FlateDecode + DCTDecode, which this API can't undo"],
      [picture({ Filter: "FlateDecode", BitsPerComponent: 3 }), "3 bits per colour sample, which this API can't decode"],
      [(await doc.embedJpg(fixture("TEST_CMYK"))).ref, 'a CMYK JPEG; ask with format "jpeg" to convert it'],
    ] as const;
    cases.forEach(([ref], i) => drawRef(doc, 0, ref, 64, 48, 70 * i, 0));
    const ids = cases.map(([ref]) => ref.objectNumber);
    const res = await images({ source: { base64: b64(await doc.save()) }, ids, format: "original", store: false });
    expect(res.images.map((i) => [i.id, i.available, i.reason])).toEqual(cases.map(([ref, reason]) => [ref.objectNumber, false, reason]));
    // Asked for by id, each says the same; the CMYK JPEG keeps its own message about the format.
    expect(res.files!.slice(0, 4).map((f) => (f as { error: string }).error)).toEqual(cases.slice(0, 4).map(([ref, reason]) => `Image ${ref.objectNumber} can't be returned: ${reason}`));
    expect(res.files![4]).toMatchObject({ error: expect.stringContaining('format "jpeg"') });
    // A listing for JPEG files converts the CMYK one, so only it becomes available.
    const asJpeg = await images({ source: { base64: b64(await doc.save()) } });
    expect(asJpeg.images.filter((i) => i.available).map((i) => i.id)).toEqual([ids[4]]);
    expect(asJpeg.images.every((i) => i.available === (i.reason === undefined))).toBe(true);
  });

  it("opens a PDF locked only against editing without a password", async () => {
    const { bytes, refs } = await brochure();
    const locked = await json(post("/pdf/edit", { source: { base64: b64(bytes) }, operations: [{ op: "encrypt", ownerPassword: "owner-secret", algorithm: "AES-128" }] }));
    const res = await images({ source: locked.key, ids: [refs.photo], store: false });
    expect(res.images.length).toBeGreaterThan(0);
    expect(isJpeg(fromB64((res.files![0] as { base64: string }).base64))).toBe(true);
  });

  it("asks for the password when one is needed to open the file", async () => {
    const { bytes } = await brochure();
    const locked = await json(post("/pdf/edit", { source: { base64: b64(bytes) }, operations: [{ op: "encrypt", ownerPassword: "owner-secret", userPassword: "user-secret" }] }));
    const res = await post("/pdf/images", { source: locked.key });
    expect(res.status).toBe(422);
    expect((await res.json<{ error: string }>()).error).toContain("password");
    const ok = await images({ source: { key: locked.key, password: "user-secret" } });
    expect(ok.images.length).toBeGreaterThan(0);
  });

  it("finds nothing in a PDF without pictures", async () => {
    const doc = await PDFDocument.create();
    doc.addPage().drawText("Only words");
    const res = await images({ source: { base64: b64(await doc.save()) }, ids: [1] });
    expect(res.images).toEqual([]);
    expect(res.files![0]).toMatchObject({ id: 1, error: expect.any(String) });
  });

  it("takes a raw PDF body", async () => {
    const { bytes } = await brochure();
    const res = await call(`/pdf/images?options=${encodeURIComponent(JSON.stringify({ minSide: 100 }))}`, { method: "POST", headers: { "content-type": "application/pdf" }, body: bytes });
    expect(res.status).toBe(200);
    expect((await res.json<ImagesResponse>()).images).toHaveLength(3);
  });
});

/** Bytes as ASCII85 text, as a PDF's ASCII85Decode filter reads it. */
function ascii85(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 4) {
    const n = Math.min(4, bytes.length - i);
    let v = 0;
    for (let k = 0; k < 4; k++) v = v * 256 + (k < n ? bytes[i + k] : 0);
    if (v === 0 && n === 4) {
      out += "z";
      continue;
    }
    let group = "";
    for (let k = 0; k < 5; k++, v = Math.floor(v / 85)) group = String.fromCharCode(33 + (v % 85)) + group;
    out += group.slice(0, n + 1);
  }
  return `${out}~>`;
}

/** Bytes as hex text, as a PDF's ASCIIHexDecode filter reads it. */
function hex(bytes: Uint8Array): string {
  return `${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}>`;
}

/** A form XObject that draws each of `draws` (name → ref) `times` times. */
function form(doc: PDFDocument, ref: PDFRef, draws: Record<string, PDFRef>, times = 1) {
  const ops = Object.keys(draws)
    .map((name) => `/${name} Do\n`.repeat(times))
    .join("");
  const stream = doc.context.stream(ops, {
    Type: "XObject",
    Subtype: "Form",
    BBox: [0, 0, 1, 1],
    Resources: { XObject: draws },
  });
  doc.context.assign(ref, stream);
}

describe("/pdf/images with hostile PDFs", () => {
  it("reads each form once, so forms drawing each other many times stay cheap", async () => {
    const doc = await PDFDocument.create();
    const photo = await doc.embedJpg(fixture("TEST_PHOTO"));
    doc.addPage([612, 792]);
    // Eight forms, each drawing the next under ten names: 10^8 draws if followed one by one.
    const refs = Array.from({ length: 8 }, () => doc.context.nextRef());
    const tenNames = (ref: PDFRef) => Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`N${n}`, ref]));
    refs.forEach((ref, i) => form(doc, ref, i + 1 < refs.length ? tenNames(refs[i + 1]) : { P: photo.ref }));
    // And one that draws itself.
    const loop = doc.context.nextRef();
    form(doc, loop, { L: loop });
    drawRef(doc, 0, refs[0], 100, 100);
    drawRef(doc, 0, loop, 10, 10);
    const res = await images({ source: { base64: b64(await doc.save()) } });
    expect(res.images.map((i) => i.id)).toEqual([photo.ref.objectNumber]);
  });

  it("reads a 17 KB file holding millions of drawing instructions without parsing them into a list", async () => {
    // 16 MB of "q Q" (save and restore, nothing drawn) compresses to about
    // 17 KB. Parsed into a list of instructions it took about 750 MB.
    const doc = await PDFDocument.create();
    const photo = await doc.embedJpg(fixture("TEST_PHOTO"));
    const bomb = doc.addPage([612, 792]);
    bomb.node.set(PDFName.of("Contents"), doc.context.register(doc.context.flateStream("q Q\n".repeat(4_194_000))));
    // Under the 8 MB a stream may decode to: read to the end, so the picture after 7 MB of "q Q" is found.
    const page = doc.addPage([612, 792]);
    const name = page.node.newXObject("Img", photo.ref);
    page.node.set(PDFName.of("Contents"), doc.context.register(doc.context.flateStream(`${"q Q\n".repeat(1_800_000)}${name} Do\n`)));
    const bytes = await doc.save();
    expect(bytes.length).toBeLessThan(40_000);
    const res = await images({ source: { base64: b64(bytes) } });
    expect(res.images.map((i) => [i.id, i.pages])).toEqual([[photo.ref.objectNumber, [2]]]);
  });

  it("lists a picture drawn 200,001 times on a page once", async () => {
    const doc = await PDFDocument.create();
    const photo = await doc.embedJpg(fixture("TEST_PHOTO"));
    const page = doc.addPage([612, 792]);
    const name = page.node.newXObject("Img", photo.ref);
    page.node.addContentStream(doc.context.register(doc.context.flateStream(`${name} Do\n`.repeat(200_001))));
    const res = await images({ source: { base64: b64(await doc.save()) } });
    expect(res.images.map((i) => i.id)).toEqual([photo.ref.objectNumber]);
  });

  it("gives up on a page that draws too many different pictures", async () => {
    const doc = await PDFDocument.create();
    const photo = await doc.embedJpg(fixture("TEST_PHOTO"));
    const page = doc.addPage([612, 792]);
    const ops = Array.from({ length: 10_001 }, (_, i) => `/N${i} Do\n`).join("");
    page.node.addContentStream(doc.context.register(doc.context.flateStream(ops)));
    page.node.newXObject("Img", photo.ref);
    const res = await post("/pdf/images", { source: { base64: b64(await doc.save()) } });
    expect(res.status).toBe(422);
    expect((await res.json<{ error: string }>()).error).toContain("too many");
  });

  it("gives up when stream after stream draws the same names", async () => {
    // 21 streams of the same 10,000 names: under each stream's limit, but every list is kept.
    const doc = await PDFDocument.create();
    const photo = await doc.embedJpg(fixture("TEST_PHOTO"));
    const page = doc.addPage([612, 792]);
    page.node.newXObject("Img", photo.ref);
    const deflated = doc.context.flateStream(Array.from({ length: 10_000 }, (_, i) => `/N${i} Do\n`).join("")).getContents();
    for (let s = 0; s < 21; s++) page.node.addContentStream(doc.context.register(doc.context.stream(deflated, { Filter: "FlateDecode" })));
    const res = await call("/pdf/images", { method: "POST", headers: { "content-type": "application/pdf" }, body: await doc.save() });
    expect(res.status).toBe(422);
    expect((await res.json<{ error: string }>()).error).toContain("too many");
  });

  it("counts drawing instructions that decode past the limit toward the request's total", async () => {
    // Each stream inflates 9 MB of spaces before it's refused: ten of them cost 80 MB of work.
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const deflated = doc.context.flateStream(" ".repeat(9 * 1024 * 1024)).getContents();
    for (let s = 0; s < 10; s++) page.node.addContentStream(doc.context.register(doc.context.stream(deflated, { Filter: "FlateDecode" })));
    const res = await post("/pdf/images", { source: { base64: b64(await doc.save()) } });
    expect(res.status).toBe(422);
    expect((await res.json<{ error: string }>()).error).toContain("too many drawing instructions");
  });

  it("does not read drawing instructions behind two text filters", async () => {
    // Each hex layer may triple a stream's size; stacked, they'd multiply what one stream can decode to.
    const hex = (text: string) => `${[...new TextEncoder().encode(text)].map((b) => b.toString(16).padStart(2, "0")).join(" ")}>`;
    const listed = async (filters: string[], data: string) => {
      const doc = await PDFDocument.create();
      const photo = await doc.embedJpg(fixture("TEST_PHOTO"));
      const page = doc.addPage([612, 792]);
      const name = page.node.newXObject("Img", photo.ref);
      const ops = data.replace("NAME", name.toString());
      page.node.addContentStream(doc.context.register(doc.context.stream(filters.length === 2 ? hex(hex(ops)) : hex(ops), { Filter: filters })));
      return (await images({ source: { base64: b64(await doc.save()) } })).images.length;
    };
    expect(await listed(["ASCIIHexDecode"], "NAME Do")).toBe(1);
    expect(await listed(["ASCIIHexDecode", "ASCIIHexDecode"], "NAME Do")).toBe(0);
  });

  it("does not read drawing instructions compressed twice", async () => {
    // Building the second decoder inflates the first one's whole first block before any limit is on.
    const listed = async (filters: string[]) => {
      const doc = await PDFDocument.create();
      const photo = await doc.embedJpg(fixture("TEST_PHOTO"));
      const page = doc.addPage([612, 792]);
      const name = page.node.newXObject("Img", photo.ref);
      let data = new TextEncoder().encode(`${name} Do`);
      for (const _ of filters) data = doc.context.flateStream(data).getContents();
      page.node.addContentStream(doc.context.register(doc.context.stream(data, { Filter: filters })));
      return (await images({ source: { base64: b64(await doc.save()) } })).images.length;
    };
    expect(await listed(["FlateDecode"])).toBe(1);
    expect(await listed(["FlateDecode", "FlateDecode"])).toBe(0);
  });

  it("gives up when thousands of forms each draw a form full of pictures", async () => {
    // Each form remembers what it reaches: copied into 1,100 forms, 1,000 ids make 1.1 million.
    const doc = await PDFDocument.create();
    const pictures: Record<string, PDFRef> = {};
    for (let i = 0; i < 1_000; i++) {
      pictures[`I${i}`] = doc.context.register(doc.context.stream(new Uint8Array(4), { Type: "XObject", Subtype: "Image", Width: 2, Height: 2, ColorSpace: "DeviceGray", BitsPerComponent: 8 }));
    }
    const page = doc.addPage([612, 792]);
    const shared = doc.context.nextRef();
    form(doc, shared, pictures);
    // The forms have no resources of their own, so they find F in the page's.
    const xobjects: Record<string, PDFRef> = { F: shared };
    for (let g = 0; g < 1_100; g++) xobjects[`G${g}`] = doc.context.register(doc.context.stream("/F Do", { Type: "XObject", Subtype: "Form", BBox: [0, 0, 1, 1] }));
    page.node.set(PDFName.of("Resources"), doc.context.obj({ XObject: xobjects }));
    page.node.addContentStream(doc.context.register(doc.context.flateStream(Array.from({ length: 1_100 }, (_, g) => `/G${g} Do`).join("\n"))));
    const res = await call("/pdf/images", { method: "POST", headers: { "content-type": "application/pdf" }, body: await doc.save() });
    expect(res.status).toBe(422);
    expect((await res.json<{ error: string }>()).error).toContain("too many");
  });

  it("lets a long document draw more, page by page", async () => {
    // 250 pages each drawing 1,000 names: 250,000 draws, past the 200,000 a single page may make.
    const doc = await PDFDocument.create();
    const photo = await doc.embedJpg(fixture("TEST_PHOTO"));
    const content = doc.context.register(doc.context.flateStream(`${Array.from({ length: 999 }, (_, i) => `/N${i} Do`).join("\n")}\n/Img Do`));
    for (let p = 0; p < 250; p++) {
      const page = doc.addPage([612, 792]);
      page.node.set(PDFName.of("Resources"), doc.context.obj({ XObject: { Img: photo.ref } }));
      page.node.set(PDFName.of("Contents"), content);
    }
    const res = await images({ source: { base64: b64(await doc.save()) }, maxPages: 250 });
    expect(res.images.map((i) => [i.id, i.pages.length])).toEqual([[photo.ref.objectNumber, 250]]);
  });

  it("reads a background drawn on every page of a 40-page memo once", async () => {
    // A 2 MB background on 40 pages: 80 MB if read once a page, past the 64 MB a request reads.
    const doc = await PDFDocument.create();
    const photo = await doc.embedJpg(fixture("TEST_PHOTO"));
    const background = doc.context.nextRef();
    doc.context.assign(
      background,
      doc.context.flateStream(`${"q Q\n".repeat(500_000)}/P Do\n`, { Type: "XObject", Subtype: "Form", BBox: [0, 0, 612, 792], Resources: { XObject: { P: photo.ref } } }),
    );
    for (let p = 0; p < 40; p++) {
      doc.addPage([612, 792]);
      drawRef(doc, p, background, 612, 792);
    }
    const res = await images({ source: { base64: b64(await doc.save()) }, maxPages: 40 });
    expect(res.images.map((i) => [i.id, i.pages])).toEqual([[photo.ref.objectNumber, Array.from({ length: 40 }, (_, p) => p + 1)]]);
  });

  it("does not take a name in a string or inside an inline image for a drawn picture", async () => {
    const doc = await PDFDocument.create();
    const photo = await doc.embedJpg(fixture("TEST_PHOTO"));
    const logo = await doc.embedJpg(fixture("TEST_LOGO"));
    const page = doc.addPage([612, 792]);
    const p = page.node.newXObject("Img", photo.ref);
    const l = page.node.newXObject("Img", logo.ref);
    const ops = `BT (${p} Do \\) (${p} Do\\))) Tj ET <${p}> Tj % ${p} Do\nBI /W 8 /H 1 /CS /G /BPC 8 ID ${p} Do\nEI\n${l} Do\n`;
    page.node.addContentStream(doc.context.register(doc.context.flateStream(ops)));
    const res = await images({ source: { base64: b64(await doc.save()) } });
    expect(res.images.map((i) => i.id)).toEqual([logo.ref.objectNumber]);
  });

  it("finds a picture whose name and Do sit in two of a page's content streams", async () => {
    const doc = await PDFDocument.create();
    const photo = await doc.embedJpg(fixture("TEST_PHOTO"));
    const page = doc.addPage([612, 792]);
    const name = page.node.newXObject("Img", photo.ref);
    page.node.addContentStream(doc.context.register(doc.context.flateStream(`q 100 0 0 100 0 0 cm ${name}`)));
    page.node.addContentStream(doc.context.register(doc.context.flateStream("Do Q")));
    const res = await images({ source: { base64: b64(await doc.save()) } });
    expect(res.images.map((i) => i.id)).toEqual([photo.ref.objectNumber]);
  });

  it("steps over a stray `)`, `]`, `>` or `}`, where pdf-lib's parser stopped moving and filled memory", async () => {
    const doc = await PDFDocument.create();
    const photo = await doc.embedJpg(fixture("TEST_PHOTO"));
    const page = doc.addPage([612, 792]);
    const name = page.node.newXObject("Img", photo.ref);
    page.node.addContentStream(doc.context.register(doc.context.flateStream(`q ) ] > } Q\nq 100 0 0 100 0 0 cm ${name} Do Q`)));
    const res = await images({ source: { base64: b64(await doc.save()) } });
    expect(res.images.map((i) => i.id)).toEqual([photo.ref.objectNumber]);
  });

  it("reads past an inline image whose dictionary holds an array, where pdf-lib's parser looped for good", async () => {
    const doc = await PDFDocument.create();
    const photo = await doc.embedJpg(fixture("TEST_PHOTO"));
    const page = doc.addPage([612, 792]);
    const name = page.node.newXObject("Img", photo.ref);
    page.node.addContentStream(doc.context.register(doc.context.flateStream(`q BI /W 1 /H 1 /CS /G /BPC 8 /D [1 0] ID \x7f EI Q\nq 100 0 0 100 0 0 cm ${name} Do Q`)));
    const res = await images({ source: { base64: b64(await doc.save()) } });
    expect(res.images.map((i) => i.id)).toEqual([photo.ref.objectNumber]);
  });

  it("refuses a picture whose data inflates past its size", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    // 100 × 100 RGB is 30,000 bytes; this inflates to 8 MB.
    const bomb = doc.context.register(
      doc.context.flateStream(new Uint8Array(8_000_000), { Type: "XObject", Subtype: "Image", Width: 100, Height: 100, ColorSpace: "DeviceRGB", BitsPerComponent: 8 }),
    );
    drawRef(doc, 0, bomb, 100, 100);
    const res = await images({ source: { base64: b64(await doc.save()) }, ids: [bomb.objectNumber], format: "original", store: false });
    expect(res.files![0]).toMatchObject({ id: bomb.objectNumber, error: expect.stringContaining("decodes to more than") });
  });

  it("lists a picture too large to decode as unavailable, and says so when asked for it", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const huge = doc.context.register(
      doc.context.flateStream(new Uint8Array(16), { Type: "XObject", Subtype: "Image", Width: 4000, Height: 2500, ColorSpace: "DeviceRGB", BitsPerComponent: 8 }),
    );
    drawRef(doc, 0, huge, 400, 250);
    const res = await images({ source: { base64: b64(await doc.save()) }, ids: [huge.objectNumber], format: "original", store: false });
    const reason = "4000 × 2500 pixels, more than the 2000000 this API decodes";
    expect(res.images[0]).toMatchObject({ id: huge.objectNumber, width: 4000, height: 2500, available: false, reason });
    expect(res.files![0]).toMatchObject({ id: huge.objectNumber, error: `Image ${huge.objectNumber} can't be returned: ${reason}` });
  });

  it("lists a 4-megapixel picture stored as raw pixels as unavailable", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const big = doc.context.register(
      doc.context.flateStream(new Uint8Array(16), { Type: "XObject", Subtype: "Image", Width: 2000, Height: 2000, ColorSpace: "DeviceRGB", BitsPerComponent: 8 }),
    );
    drawRef(doc, 0, big, 200, 200);
    const res = await images({ source: { base64: b64(await doc.save()) } });
    expect(res.images[0]).toMatchObject({ id: big.objectNumber, available: false });
  });

  it("refuses a picture whose data is shorter than its size says", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const short = doc.context.register(
      doc.context.flateStream(new Uint8Array(10), { Type: "XObject", Subtype: "Image", Width: 100, Height: 100, ColorSpace: "DeviceGray", BitsPerComponent: 8 }),
    );
    drawRef(doc, 0, short, 100, 100);
    const res = await images({ source: { base64: b64(await doc.save()) }, ids: [short.objectNumber], format: "original", store: false });
    expect(res.files![0]).toMatchObject({ id: short.objectNumber, error: expect.stringContaining("shorter than its size says") });
  });
});
