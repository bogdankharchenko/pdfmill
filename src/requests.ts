import { z } from "zod";
import { Font, Operations } from "./operations";
import { LinkTtl, MergeSource, Output, PageSize, PageSpec, PdfSource } from "./schemas";

// Request bodies, one per endpoint. With multipart or a raw PDF body, the same
// object goes in the "options" field or ?options= query parameter.

const prefix = z.string().max(900).optional();

export const InfoRequest = z
  .object({ source: PdfSource })
  .meta({ id: "InfoRequest", description: "A locked PDF sent without its password returns a LockedInfoResponse." });

export const TextRequest = z
  .object({
    source: PdfSource,
    pages: PageSpec.optional(),
    items: z.boolean().default(false).describe("Also return each text run with its position, size and font."),
  })
  .meta({ id: "TextRequest" });

export const ExtractRequest = z
  .object({
    source: PdfSource,
    pages: PageSpec.optional(),
    include: z
      .array(z.enum(["images", "graphics", "text", "attachments"]))
      .min(1)
      .default(["images", "attachments"])
      .describe('What to extract. Each choice adds that field to the response ("attachments" at the top level, the rest per page).'),
    store: z.boolean().default(true).describe("Save images and attachments to R2 and return signed links; false returns them as base64."),
    prefix: prefix.describe('R2 key prefix for stored files. Default: "extracted/<uuid>/", which the recommended expiry rule deletes after 7 days.'),
    linkTtl: LinkTtl.optional(),
  })
  .meta({ id: "ExtractRequest" });

export const ImagesRequest = z
  .object({
    source: PdfSource,
    pages: PageSpec.optional().describe("Pages to look at. Default: every page, up to maxPages."),
    maxPages: z.number().int().min(1).max(1000).default(50).describe("Read at most this many of the chosen pages; the reply's pagesRead says which."),
    minSide: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe("Leave out pictures whose shorter side is under this many pixels (logos, icons, headshots). They are counted in skipped.small, and can still be fetched by id."),
    limit: z.number().int().min(1).max(1000).default(100).describe("List at most this many pictures; the rest are counted in skipped.overLimit."),
    preview: z
      .number()
      .int()
      .min(32)
      .max(1024)
      .optional()
      .describe("Add a small JPEG preview to each listed picture, its long side this many pixels. Needs the IMAGES binding (see the README); without it previews are left out and previewsAvailable is false."),
    previewLimit: z.number().int().min(1).max(100).default(20).describe("Previews in one reply, for the first pictures listed. A picture that can't be previewed is skipped, and pictures stored as raw pixels get previews only up to a fixed decoding budget."),
    ids: z
      .array(z.number().int().nonnegative())
      .max(20)
      .optional()
      .describe("Picture ids (from an earlier reply) to return in full, as files."),
    format: z
      .enum(["jpeg", "original"])
      .default("jpeg")
      .describe('"jpeg": every file a JPEG; a picture not stored as a plain JPEG is converted, which needs the IMAGES binding. "original": a stored JPEG as it is, anything else as a PNG.'),
    quality: z.number().int().min(1).max(100).default(90).describe("JPEG quality for converted pictures."),
    store: z.boolean().default(true).describe("Save the files to R2 and return signed links; false returns them as base64, up to 12 MB in one reply (a file past that gets an error asking for it alone or stored)."),
    prefix: prefix.describe('R2 key prefix for stored files. Default: "extracted/<uuid>/", which the recommended expiry rule deletes after 7 days.'),
    linkTtl: LinkTtl.optional(),
  })
  .meta({
    id: "ImagesRequest",
    description:
      "Lists the pictures embedded in a PDF without decoding them, and returns chosen ones as image files. A picture drawn on several pages is listed once. An encrypted PDF that opens without a password (one locked only against editing) is read without one.",
  });

export const ScriptsRequest = z.object({ source: PdfSource }).meta({ id: "ScriptsRequest" });

export const MeasureRequest = z
  .object({
    text: z.string().describe('Text to measure. "\\n" always starts a new line.'),
    font: Font.default("Helvetica"),
    size: z.number().positive().default(12).describe("Font size in points."),
    maxWidth: z.number().positive().optional().describe("Wrap at this width, in points, and return the lines."),
    wordBreaks: z.array(z.string()).default([" "]).describe("Characters after which a line may wrap."),
    lineHeight: z.number().positive().optional().describe("Distance between baselines. Default: 1.2 × size."),
    fitHeight: z.number().positive().optional().describe("Also return the font size whose text height equals this."),
  })
  .meta({ id: "MeasureRequest", description: "Measures text before you lay it out. No PDF needed." });

export const CreateRequest = z
  .object({
    size: PageSize.default("A4"),
    pageCount: z.number().int().min(0).max(1000).default(1).describe("Blank pages to start with. With 0, add pages with addPage."),
    operations: Operations.default([]),
    output: Output,
  })
  .meta({ id: "CreateRequest" });

export const EditRequest = z
  .object({
    source: PdfSource,
    operations: Operations.min(1),
    incremental: z
      .boolean()
      .default(false)
      .describe("Keep the original bytes and append the changes, so existing digital signatures stay valid."),
    output: Output,
  })
  .meta({ id: "EditRequest" });

export const MergeRequest = z
  .object({
    sources: z
      .array(MergeSource)
      .min(1)
      .max(200)
      .describe("PDFs and images, in order. In a multipart request it may be left out: every uploaded PDF and image is merged in the order sent, except files the operations use."),
    bookmarks: z
      .boolean()
      .default(false)
      .describe("Add a bookmark for each source, opening its first page, with the source's own bookmarks nested under it. Titled by the source's title, else its file name, else \"Document n\"."),
    operations: Operations.default([]).describe("Steps to run on the merged document."),
    output: Output,
  })
  .meta({ id: "MergeRequest" });

export const SplitRequest = z
  .object({
    source: PdfSource,
    ranges: z.array(PageSpec).min(1).max(1000).optional().describe('One part per entry, e.g. ["1-3", "4-last"].'),
    every: z.number().int().positive().default(1).describe("Pages per part, when ranges is not given."),
    prefix: prefix.describe('R2 key prefix for the parts. Default: "outputs/<uuid>/".'),
    linkTtl: LinkTtl.optional(),
  })
  .meta({ id: "SplitRequest", description: "Splits a PDF into parts saved in R2." });
