import { z } from "zod";
import { Layer } from "./schemas";

// Response bodies. Tests parse real responses with these and compare, so a
// field the API returns but this file doesn't document fails a test.

const Box = z
  .object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })
  .meta({ id: "Box", description: "A page box in points: lower-left corner (x, y), width and height." });

const storedFile = {
  key: z.string().describe("R2 key of the saved file."),
  url: z.string().describe("Signed download link; works without the API key until expiresAt."),
  expiresAt: z.string().describe("When the link stops working (ISO 8601)."),
};
const inlineFile = { base64: z.string().describe("The file's bytes, base64-encoded.") };

/** An object plus either storedFile or inlineFile fields, as a union of the two. */
function withFile<T extends z.ZodRawShape>(shape: T) {
  return z.union([z.object({ ...shape, ...storedFile }), z.object({ ...shape, ...inlineFile })]);
}

const pdfFacts = {
  size: z.number().int().describe("File size in bytes."),
  pageCount: z.number().int(),
};
export const StoredPdf = z.object({ ...storedFile, ...pdfFacts }).meta({ id: "StoredPdf", description: "The PDF was saved to R2." });
export const InlinePdf = z.object({ ...inlineFile, ...pdfFacts }).meta({ id: "InlinePdf", description: 'The PDF itself, for output.store: false.' });
export const UploadedPdf = z.object(pdfFacts).meta({ id: "UploadedPdf", description: "The PDF was uploaded to output.put.url." });
// UploadedPdf's fields are a subset of the others', so it goes last or it would match every result.
export const PdfResult = z.union([StoredPdf, InlinePdf, UploadedPdf]).meta({ id: "PdfResult", description: "Result of create, edit or merge as JSON (the default; see the Accept header)." });

const PageInfo = z
  .object({
    page: z.number().int().describe("1-based page number."),
    width: z.number().describe("Width in points."),
    height: z.number().describe("Height in points."),
    rotation: z.number().int().describe("Clockwise rotation: 0, 90, 180 or 270."),
    boxes: z
      .object({ mediaBox: Box, cropBox: Box, bleedBox: Box, trimBox: Box, artBox: Box })
      .meta({ id: "PageBoxes", description: "Media = paper size; crop = visible area; bleed, trim and art are for print production." }),
  })
  .meta({ id: "PageInfo" });

const Area = {
  x: z.number(),
  y: z.number().describe("Bottom edge, in the page's own coordinates (bottom-left origin)."),
  width: z.number(),
  height: z.number(),
};

const DocumentPage = PageInfo.extend({
  label: z.string().nullable().describe('The page number viewers show, e.g. "iii" or "A-2"; null when the document sets no page labels.'),
  links: z.array(
    z
      .object({
        ...Area,
        url: z.string().optional().describe("Where a web link goes."),
        page: z.number().int().nullable().optional().describe("Where a link inside the document goes: a 1-based page, or null when that page isn't in the document."),
      })
      .meta({ id: "PageLink", description: "A clickable area: it has either url or page." }),
  ),
  annotations: z.array(
    z
      .object({
        type: z.string().describe('The annotation\'s kind, e.g. "Text" (a comment), "Highlight", "FreeText", "Stamp".'),
        ...Area,
        contents: z.string().nullable().describe("Its text, if any."),
      })
      .meta({ id: "PageAnnotation", description: "A comment, highlight, stamp or other markup. Links and form fields are listed elsewhere." }),
  ),
}).meta({ id: "DocumentPage" });

type BookmarkInfo = { title: string; page: number | null; children: BookmarkInfo[] };
const BookmarkInfo: z.ZodType<BookmarkInfo> = z
  .object({
    title: z.string(),
    page: z.number().int().nullable().describe("1-based page it opens, or null when it opens none in this document."),
    get children() {
      return z.array(BookmarkInfo);
    },
  })
  .meta({ id: "BookmarkInfo", description: "A bookmark in the outline panel." });

export const FieldSettings = z
  .object({
    readOnly: z.boolean(),
    required: z.boolean(),
    exported: z.boolean(),
    multiline: z.boolean().optional(),
    maxLength: z.number().int().nullable().optional(),
    alignment: z.enum(["left", "center", "right"]).optional(),
    password: z.boolean().optional(),
    comb: z.boolean().optional(),
    multiselect: z.boolean().optional(),
    sort: z.boolean().optional(),
    editable: z.boolean().optional(),
    offToggle: z.boolean().optional(),
    mutuallyExclusive: z.boolean().optional(),
    checked: z.boolean().optional(),
  })
  .meta({ id: "FieldSettings", description: "A field's settings; which ones appear depends on the field type." });

const FormField = z
  .object({
    name: z.string(),
    type: z.enum(["text", "checkbox", "dropdown", "optionList", "radio", "button", "signature", "unknown"]),
    value: z
      .union([z.string(), z.boolean(), z.array(z.string()), z.null()])
      .describe("text: string or null; checkbox: boolean; dropdown/optionList: selected options; radio: selected option or null; others: null."),
    options: z.array(z.string()).optional().describe("Choices, for dropdowns, option lists and radio groups."),
    settings: FieldSettings,
  })
  .meta({ id: "FormField" });

const ViewerPreferences = z
  .object({
    pageMode: z.string().nullable(),
    pageLayout: z.string().nullable(),
    hideToolbar: z.boolean().optional(),
    hideMenubar: z.boolean().optional(),
    hideWindowUI: z.boolean().optional(),
    fitWindow: z.boolean().optional(),
    centerWindow: z.boolean().optional(),
    displayDocTitle: z.boolean().optional(),
    nonFullScreenPageMode: z.string().optional(),
    readingDirection: z.string().optional(),
    printScaling: z.string().optional(),
    duplex: z.string().nullable().optional(),
    pickTrayByPDFSize: z.boolean().nullable().optional(),
    printPageRange: z
      .array(z.object({ start: z.number().int(), end: z.number().int() }).meta({ id: "PageRange", description: "1-based, inclusive." }))
      .optional(),
    numCopies: z.number().int().optional(),
  })
  .meta({ id: "ViewerPreferences", description: "pageMode and pageLayout are always present; the rest only when the PDF sets viewer preferences." });

export const InfoResponse = z
  .object({
    pageCount: z.number().int(),
    encrypted: z.boolean(),
    pdfA: z.string().nullable().describe('PDF/A part and level, e.g. "3B", or null.'),
    metadata: z
      .object({
      title: z.string().nullable(),
      author: z.string().nullable(),
      subject: z.string().nullable(),
      keywords: z.string().nullable(),
      creator: z.string().nullable(),
      producer: z.string().nullable(),
      language: z.string().nullable(),
      creationDate: z.string().nullable(),
      modificationDate: z.string().nullable(),
      copyright: z.string().nullable(),
      copyrightUrl: z.string().nullable(),
      custom: z.record(z.string(), z.string()).describe("Custom fields set with setMetadata (or by other tools)."),
      })
      .meta({ id: "DocumentMetadata" }),
    pages: z.array(DocumentPage),
    bookmarks: z.array(BookmarkInfo).describe("The outline panel's bookmarks, nested."),
    bookmarksTruncated: z.boolean().describe("Whether the document has more bookmarks than are listed (10,000)."),
    annotationsOmitted: z.number().int().describe("Links and annotations past the 20,000 listed per request."),
    form: z
      .object({
        hasXFA: z.boolean(),
        fields: z.array(FormField),
        signatureFields: z.array(z.object({ name: z.string(), source: z.enum(["acroform", "xfa"]) }).meta({ id: "SignatureField" })),
      })
      .meta({ id: "FormInfo" }),
    layers: z.array(Layer),
    viewerPreferences: ViewerPreferences,
    attachments: z.array(
      z
        .object({
          name: z.string(),
          size: z.number().int(),
          mimeType: z.string().nullable(),
          description: z.string().nullable(),
          relationship: z.string().nullable(),
        })
        .meta({ id: "AttachmentInfo" }),
    ),
    hasJavaScript: z.boolean().describe("Whether the PDF has document-level JavaScript; see /pdf/scripts."),
  })
  .meta({ id: "InfoResponse" });

export const LockedInfoResponse = z
  .object({
    pageCount: z.number().int(),
    encrypted: z.literal(true),
    needsPassword: z.literal(true),
    pages: z.array(PageInfo),
  })
  .meta({ id: "LockedInfoResponse", description: "An encrypted PDF sent without its password: only its structure is readable." });

const TextItem = z.object({ text: z.string(), x: z.number(), y: z.number(), fontSize: z.number(), fontFamily: z.string() }).meta({ id: "TextItem" });

export const TextResponse = z
  .object({
    pages: z.array(
      z
        .object({
          page: z.number().int(),
          text: z.string().describe("Text in drawing order, with a new line where the baseline moves. Scanned pages have none (no OCR)."),
          items: z.array(TextItem).optional().describe('Only with "items": true.'),
        })
        .meta({ id: "PageText" }),
    ),
  })
  .meta({ id: "TextResponse" });

const ExtractedImage = withFile({
  mimeType: z.enum(["image/png", "image/jpeg"]),
  width: z.number().int().describe("Pixels."),
  height: z.number().int().describe("Pixels."),
  x: z.number(),
  y: z.number(),
  drawWidth: z.number().describe("Size drawn on the page, in points."),
  drawHeight: z.number(),
}).meta({ id: "ExtractedImage" });

const ExtractedAttachment = withFile({
  name: z.string(),
  mimeType: z.string().nullable(),
  description: z.string().nullable(),
  size: z.number().int(),
}).meta({ id: "ExtractedAttachment" });

export const ExtractResponse = z
  .object({
    pages: z.array(
      z
        .object({
          page: z.number().int(),
          text: z.string().optional().describe('With include "text".'),
          images: z.array(ExtractedImage).optional().describe('With include "images".'),
          graphics: z
            .array(
              z
                .object({ x: z.number(), y: z.number(), width: z.number(), height: z.number(), svg: z.string().describe("Vector graphics, approximated as SVG.") })
                .meta({ id: "ExtractedGraphic" }),
            )
            .optional()
            .describe('With include "graphics".'),
        })
        .meta({ id: "ExtractedPage" }),
    ),
    attachments: z.array(ExtractedAttachment).optional().describe('With include "attachments".'),
  })
  .meta({ id: "ExtractResponse" });

const ImagePreview = z
  .object({
    mimeType: z.literal("image/jpeg"),
    width: z.number().int(),
    height: z.number().int(),
    base64: z.string(),
  })
  .meta({ id: "ImagePreview" });

const PdfImageInfo = z
  .object({
    id: z.number().int().describe("The picture's PDF object number: the same for the same file every time. Pass it in ids to get the picture."),
    page: z.number().int().describe("First page it is drawn on."),
    pages: z.array(z.number().int()).describe("Every page read that draws it."),
    width: z.number().int().describe("Pixels."),
    height: z.number().int().describe("Pixels."),
    colorSpace: z.string().describe('e.g. "DeviceRGB", "DeviceCMYK", "ICCBased", "Indexed".'),
    components: z.number().int().nullable(),
    bitsPerComponent: z.number().int(),
    filter: z.string().nullable().describe('How it is stored, e.g. "DCTDecode" (JPEG) or "FlateDecode".'),
    alpha: z.boolean().describe("Whether it has a transparency mask. Files leave the mask out."),
    available: z.boolean().describe("Whether ids can return it in the requested format."),
    reason: z
      .string()
      .optional()
      .describe('When available is false, why: e.g. "JPEG 2000 (JPXDecode), which this API can\'t decode" or "4000 × 2500 pixels, more than the 2000000 this API decodes".'),
    preview: ImagePreview.optional(),
  })
  .meta({ id: "PdfImageInfo" });

const imageFileShape = {
  id: z.number().int(),
  page: z.number().int().describe("First page it is drawn on."),
  mimeType: z.enum(["image/jpeg", "image/png"]),
  width: z.number().int(),
  height: z.number().int(),
  size: z.number().int().describe("Bytes."),
  converted: z.boolean().describe("Whether it was re-encoded, rather than taken out as stored."),
};
// One named union, so clients get one type: a stored file, an inline file, or why the picture could not be returned.
const ImageFile = z
  .union([
    z.object({ ...imageFileShape, ...storedFile }),
    z.object({ ...imageFileShape, ...inlineFile }),
    z.object({ id: z.number().int(), error: z.string().describe("Why this picture could not be returned.") }),
  ])
  .meta({ id: "ImageFile", description: "A picture asked for in ids, or (with error) why it could not be returned." });

export const ImagesResponse = z
  .object({
    pageCount: z.number().int(),
    pagesRead: z.array(z.number().int()).describe("The pages looked at, 1-based."),
    images: z.array(PdfImageInfo),
    skipped: z
      .object({
        small: z.number().int().describe("Left out by minSide."),
        overLimit: z.number().int().describe("Left out by limit, or past the 1000 pictures read from one file."),
      })
      .meta({ id: "ImagesSkipped" }),
    previewsAvailable: z.boolean().describe("Whether this deployment can make previews and convert to JPEG (the IMAGES binding)."),
    files: z
      .array(ImageFile)
      .optional()
      .describe("With ids: each picture asked for, in the order asked, or why it could not be returned."),
  })
  .meta({ id: "ImagesResponse" });

const Script = z.object({ event: z.string(), script: z.string() });
export const ScriptsResponse = z
  .object({
    document: z.array(z.object({ name: z.string(), script: z.string() }).meta({ id: "DocumentScript" })),
    fields: z.array(Script.extend({ field: z.string() }).meta({ id: "FieldScript" })),
    pages: z.array(Script.extend({ page: z.number().int() }).meta({ id: "PageScript" })),
    xfa: z.array(Script.extend({ field: z.string() }).meta({ id: "XfaScript" })),
  })
  .meta({ id: "ScriptsResponse" });

export const MeasureResponse = z
  .object({
    width: z.number().describe("Width of the widest line, in points."),
    height: z.number().describe("Height of one line of text, including descenders."),
    ascent: z.number().describe("Height above the baseline."),
    lines: z.array(z.object({ text: z.string(), width: z.number() }).meta({ id: "MeasuredLine" })),
    blockHeight: z.number().describe("Height of all lines, using lineHeight between baselines."),
    sizeForHeight: z.number().optional().describe("With fitHeight: the font size whose text height equals it."),
  })
  .meta({ id: "MeasureResponse" });

export const SplitResponse = z
  .object({
    parts: z.array(
      z
        .object({
          ...storedFile,
          pages: z.array(z.number().int()).describe("1-based source pages in this part."),
          size: z.number().int(),
        })
        .meta({ id: "SplitPart" }),
    ),
  })
  .meta({ id: "SplitResponse" });

export const ErrorResponse = z
  .object({
    error: z.string().describe("What went wrong. Names the failing input, e.g. sources[1] or operations[2] (removePages)."),
    details: z
      .union([z.array(z.object({ path: z.string(), message: z.string() }).meta({ id: "FieldError" })), z.string()])
      .optional()
      .describe("For 400 validation errors: each invalid field."),
  })
  .meta({ id: "ErrorResponse" });

export type InfoResponse = z.infer<typeof InfoResponse>;
export type LockedInfoResponse = z.infer<typeof LockedInfoResponse>;
export type TextResponse = z.infer<typeof TextResponse>;
export type ExtractResponse = z.infer<typeof ExtractResponse>;
export type ScriptsResponse = z.infer<typeof ScriptsResponse>;
export type MeasureResponse = z.infer<typeof MeasureResponse>;
export type SplitResponse = z.infer<typeof SplitResponse>;
export type PdfResult = z.infer<typeof PdfResult>;
export type FieldSettings = z.infer<typeof FieldSettings>;
export type ImagesResponse = z.infer<typeof ImagesResponse>;
