import { PDFArray, PDFDocument, PDFRawStream, StandardFonts, decodePDFRawStream, parseContentStream } from "@cantoo/pdf-lib";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { scanDraws } from "../src/pdfImages";

const latin1 = (s: string) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

/** The names pdf-lib's own parser finds drawn, each once: what the scan must find in a well-formed stream. */
function parsed(bytes: Uint8Array): string[] {
  const names = parseContentStream(bytes)
    .filter((op) => op.name === "Do")
    .flatMap((op) => {
      const arg = op.args[0] as { type?: string; value?: string } | undefined;
      return arg && typeof arg === "object" && arg.type === "name" ? [arg.value as string] : [];
    });
  return [...new Set(names)];
}

/** The decoded content streams of a page pdf-lib wrote: text, a picture, shapes and an embedded page. */
async function writtenByPdfLib(): Promise<Uint8Array[]> {
  const photo = Uint8Array.from(atob((env as unknown as { TEST_PHOTO: string }).TEST_PHOTO), (ch) => ch.charCodeAt(0));
  const doc = await PDFDocument.create();
  const inner = await PDFDocument.create();
  inner.addPage([200, 200]).drawText("inner (Do) page", { x: 10, y: 10, font: await inner.embedFont(StandardFonts.Courier) });
  const [form] = await doc.embedPdf(await inner.save());
  const page = doc.addPage([612, 792]);
  page.drawText("Do (not) draw \\ this", { x: 50, y: 700, font: await doc.embedFont(StandardFonts.Helvetica) });
  page.drawImage(await doc.embedJpg(photo), { x: 50, y: 300, width: 320, height: 240 });
  page.drawRectangle({ x: 10, y: 10, width: 50, height: 50, borderWidth: 2 });
  page.drawPage(form, { x: 400, y: 400 });
  page.drawSvgPath("M 0 0 L 10 10 Z", { x: 100, y: 100 });
  const loaded = await PDFDocument.load(await doc.save());
  const contents = loaded.getPage(0).node.Contents();
  const streams = contents instanceof PDFArray ? contents.asArray().map((ref) => loaded.context.lookup(ref)) : [contents];
  return streams.filter((s): s is PDFRawStream => s instanceof PDFRawStream).map((s) => decodePDFRawStream(s).decode());
}

describe("scanDraws", () => {
  it("finds the names pdf-lib's parser finds drawn, in well-formed streams", async () => {
    const streams = [
      ...(await writtenByPdfLib()),
      latin1("BT /F1 12 Tf (Do this \\) and (that) Do) Tj [(A) -120 (Do) 3.5] TJ ET /Im1 Do"),
      latin1("/OC /Layer#201 BDC /Im#202 Do EMC /P << /MCID 0 /Alt (/X Do) /K [1 2] >> BDC /Fm1 Do EMC"),
      latin1("% /Hidden Do\n/Shown Do\r% /Hidden Do\r/AlsoShown Do"),
      latin1("q BI /W 2 /H 1 /CS /RGB /BPC 8 /F /AHx ID 00FF00 Do 0000FF EI Q /After Do"),
      latin1("<414243> Tj 1 0 0 1 0 0 cm /A Do (x) ' 1 2 (y) \" /B Do /A Do"),
      latin1("/A#42 Do /#2F#20x Do /Bad#zz Do"),
    ];
    const found = streams.map((s) => scanDraws(s).names.sort());
    expect(found).toEqual(streams.map((s) => parsed(s).sort()));
    // Only worth comparing if both find something: the page's picture and embedded page, and each hand-written draw.
    expect(found.flat().filter((n) => /^(Image|EmbeddedPdfPage)/.test(n))).toHaveLength(2);
    expect(found.flat()).toEqual(expect.arrayContaining(["Im1", "Im 2", "Fm1", "Shown", "AlsoShown", "After", "A", "B", "AB", "/ x", "Bad#zz"]));
  });
});
