import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
  decodePDFRawStream,
} from "@cantoo/pdf-lib";
import { HttpError } from "./errors";

// Pictures embedded in a PDF (image XObjects), found without decoding them,
// and turned into image files one at a time on request. Built for the
// photos in a property flyer or brochure: a JPEG photo comes out byte for
// byte as it was put in; anything else is decoded here and written as a PNG.

/** Pictures found in one file, after repeats are folded together. */
export const MAX_INVENTORY = 1000;
/** Nesting of form XObjects followed (a form drawing a form …). */
const MAX_FORM_DEPTH = 12;
/**
 * The most pixels decoded to make a PNG. The decoder's buffer, the samples,
 * the RGB copy and the PNG's copies peak near 27 bytes a pixel, next to the
 * PDF itself in a Worker's 128 MB: 2 MP is about 55 MB.
 */
export const MAX_DECODE_PIXELS = 2_000_000;
/** The most bytes a picture's samples may decode to (16-bit or CMYK samples take more than pixels say). */
export const MAX_DECODE_BYTES = 8 * 1024 * 1024;
/** The most bytes one page's or form's drawing instructions may decode to; past it that stream is not read. */
const MAX_CONTENT_BYTES = 8 * 1024 * 1024;
/** Drawing instructions decoded in one request, over every page and form read once each; each page read adds CONTENT_BYTES_PER_PAGE. */
const MAX_TOTAL_CONTENT_BYTES = 64 * 1024 * 1024;
const CONTENT_BYTES_PER_PAGE = 128 * 1024;
/** Different names one stream may draw (`/Name Do`); a page or form past it is not a flyer. */
const MAX_NAMES_PER_STREAM = 10_000;
/** Pictures and forms looked up by name in one request, over every page and form; each page read adds DRAWS_PER_PAGE. */
const MAX_DRAWS = 200_000;
const DRAWS_PER_PAGE = 1_000;
/** Picture ids copied from what forms reach, in one request: a form drawn by many forms is copied into each. */
const MAX_ID_COPIES = 1_000_000;
/** Different names kept in one request, over every page and form read. */
const MAX_NAMES = 20_000;
/** Names kept in one request, counting each time a stream draws one (each stream's list is kept). */
const MAX_NAME_REFS = 200_000;

/** One picture, listed once on the first page that draws it. */
export interface PdfImageEntry {
  /** The image's PDF object number: the same for the same file, every time. */
  id: number;
  page: number;
  pages: number[];
  width: number;
  height: number;
  colorSpace: string;
  components: number | null;
  bitsPerComponent: number;
  filter: string | null;
  alpha: boolean;
  /** "jpeg": stored as a browser-ready JPEG; "pixels": decoded here into a PNG; "cmyk-jpeg": a CMYK JPEG; "unsupported": none of these. */
  form: "jpeg" | "cmyk-jpeg" | "pixels" | "unsupported";
  /** When form is "unsupported": why, in words for the reply, e.g. "JPEG 2000 (JPXDecode), which this API can't decode". */
  whyUnsupported?: string;
  stream: PDFStream;
  color: ColorInfo;
}

export interface Inventory {
  pageCount: number;
  pagesRead: number[];
  images: PdfImageEntry[];
  /** Pictures past MAX_INVENTORY, not listed. */
  overflow: number;
}

/**
 * The pictures drawn on the given pages (0-based), in page order.
 *
 * The PDF is untrusted, so the walk is bounded. Drawing instructions are
 * scanned for `/Name Do` without being parsed into a list (a 17 KB file can
 * hold millions of them). Each stream is read once per request, however
 * many pages draw it, and what a form draws is remembered, so a background
 * repeated on every page costs one read. A stream decodes to at most
 * MAX_CONTENT_BYTES, and decoding counts toward the request's total even
 * when it fails. Past that total, MAX_NAMES_PER_STREAM, MAX_NAMES,
 * MAX_NAME_REFS, the draws or MAX_ID_COPIES the request answers 422; the
 * total and the draws grow with the pages read.
 */
export function inventory(doc: PDFDocument, pageIndices: number[]): Inventory {
  const pages = doc.getPages();
  const byId = new Map<number, PdfImageEntry>();
  /** Image objects that are not photos (stencil masks, no size), or past MAX_INVENTORY. */
  const ignored = new Set<number>();
  const overflowIds = new Set<number>();
  let contentBytes = 0;
  let draws = 0;
  let idCopies = 0;
  const maxContentBytes = MAX_TOTAL_CONTENT_BYTES + CONTENT_BYTES_PER_PAGE * pageIndices.length;
  const maxDraws = MAX_DRAWS + DRAWS_PER_PAGE * pageIndices.length;
  const copied = (count: number) => {
    idCopies += count;
    if (idCopies > MAX_ID_COPIES) throw new HttpError(422, "The PDF's forms draw too many pictures to read; ask for fewer pages");
  };
  const resourceIds = new Map<PDFDict, number>();
  const resourceId = (dict: PDFDict | undefined): number => {
    if (!dict) return 0;
    let id = resourceIds.get(dict);
    if (id === undefined) {
      id = resourceIds.size + 1;
      resourceIds.set(dict, id);
    }
    return id;
  };
  /** What each stream draws, scanned once a request; undefined when it can't be read or is too large to. */
  const scanned = new Map<PDFStream, StreamScan | undefined>();
  /** Every name kept, once: the same name in many streams is one string. */
  const pool = new Map<string, string>();
  let nameRefs = 0;
  const keep = (name: string): string => {
    const kept = pool.get(name);
    if (kept !== undefined) return kept;
    if (pool.size >= MAX_NAMES) throw tooManyNamesInAll();
    pool.set(name, name);
    return name;
  };
  const scanOf = (stream: PDFStream): StreamScan | undefined => {
    if (scanned.has(stream)) return scanned.get(stream);
    let scan: StreamScan | undefined;
    let spent = 0;
    try {
      scan = scanDraws(
        streamBytes(stream, MAX_CONTENT_BYTES, (bytes) => {
          spent = bytes;
        }),
      );
    } catch (e) {
      if (e instanceof HttpError) throw e;
      scan = undefined;
    }
    // A stream that failed partway still cost its decoding, so it counts too.
    contentBytes += spent;
    if (contentBytes > maxContentBytes) throw new HttpError(422, "The PDF's pages hold too many drawing instructions to read; ask for fewer pages");
    if (scan) {
      nameRefs += scan.names.length + 1;
      if (nameRefs > MAX_NAME_REFS) throw tooManyNamesInAll();
      scan.names = scan.names.map(keep);
      if (scan.endName !== undefined) scan.endName = keep(scan.endName);
    }
    scanned.set(stream, scan);
    return scan;
  };
  /**
   * The names a run of streams draws, read as one (a page's content may be
   * split anywhere between tokens, so a name can end one stream and its Do
   * start the next); undefined when none can be read.
   */
  const namesIn = (streams: PDFStream[]): string[] | undefined => {
    const scans = streams.map(scanOf).filter((scan): scan is StreamScan => scan !== undefined);
    if (scans.length === 0) return undefined;
    if (scans.length === 1) return scans[0].names;
    const names = new Set<string>();
    let carried: string | undefined;
    for (const scan of scans) {
      if (scan.startsWithDo && carried !== undefined) names.add(carried);
      for (const name of scan.names) names.add(name);
      if (scan.empty) continue;
      carried = scan.endName;
    }
    if (names.size > MAX_NAMES_PER_STREAM) throw tooManyNames();
    return [...names];
  };
  /** Each XObject dictionary's entries by name, read once. */
  const xobjectMaps = new Map<PDFDict, Map<string, unknown>>();
  const xobjectsOf = (resources: PDFDict | undefined): Map<string, unknown> | undefined => {
    const dict = resources?.lookup(PDFName.of("XObject"));
    if (!(dict instanceof PDFDict)) return undefined;
    let map = xobjectMaps.get(dict);
    if (!map) {
      map = new Map(dict.entries().map(([key, value]) => [key.decodeText(), value]));
      xobjectMaps.set(dict, map);
    }
    return map;
  };
  /** Image ids each form reaches (with the resources it reads names against), once known in full. */
  const reached = new Map<string, number[]>();
  /** Forms walked on the current page. One whose walk was cut short (by a loop or the depth limit) is not remembered, so each page walks it once at most. */
  let walked = new Set<string>();

  /** The image ids the names reach; `whole` is false when a loop or the depth limit cut the walk short. */
  const reach = (names: string[], resources: PDFDict | undefined, depth: number, page: number): { ids: Set<number>; whole: boolean } => {
    const ids = new Set<number>();
    let whole = true;
    // Names from the content are looked up in a map, never made into
    // PDFNames: pdf-lib keeps every PDFName for good, request after request.
    const xobjects = xobjectsOf(resources);
    if (!xobjects) return { ids, whole };
    for (const name of names) {
      if (++draws > maxDraws) throw new HttpError(422, `The PDF draws more than ${maxDraws} pictures and forms; too many to read, ask for fewer pages`);
      const raw = xobjects.get(name);
      const ref = raw instanceof PDFRef ? raw : undefined;
      const obj = ref ? doc.context.lookup(ref) : raw;
      if (!(obj instanceof PDFStream)) continue;
      const subtype = obj.dict.lookup(PDFName.of("Subtype"));
      if (subtype === PDFName.of("Image")) {
        if (!ref) continue; // Image XObjects are always indirect; one that isn't has no stable id.
        const id = ref.objectNumber;
        if (byId.has(id)) {
          ids.add(id);
          continue;
        }
        if (ignored.has(id)) continue;
        const entry = describe(id, page, obj);
        if (!entry) {
          ignored.add(id);
        } else if (byId.size >= MAX_INVENTORY) {
          ignored.add(id);
          overflowIds.add(id);
        } else {
          byId.set(id, entry);
          ids.add(id);
        }
      } else if (subtype === PDFName.of("Form")) {
        if (depth >= MAX_FORM_DEPTH) {
          whole = false; // Not marked walked: a shallower path on this page may still reach it.
          continue;
        }
        const own = obj.dict.lookup(PDFName.of("Resources"));
        const formResources = own instanceof PDFDict ? own : resources;
        const key = `${ref ? ref.toString() : `direct${resourceId(obj.dict)}`}@${resourceId(formResources)}`;
        const known = reached.get(key);
        if (known) {
          copied(known.length);
          for (const id of known) ids.add(id);
          continue;
        }
        if (walked.has(key)) {
          // Drawn again on this page, or drawing itself: what it reaches is
          // already gathered (or being gathered further up) for this page.
          whole = false;
          continue;
        }
        walked.add(key);
        const inner = namesIn([obj]);
        if (!inner) continue;
        const found = reach(inner, formResources, depth + 1, page);
        copied(found.ids.size * (found.whole ? 2 : 1));
        if (found.whole) reached.set(key, [...found.ids]);
        else whole = false;
        for (const id of found.ids) ids.add(id);
      }
    }
    return { ids, whole };
  };

  for (const index of pageIndices) {
    const node = pages[index].node;
    node.normalize();
    const { Contents, Resources } = node.normalizedEntries();
    if (!Contents) continue;
    const streams: PDFStream[] = [];
    for (let i = 0; i < Contents.size(); i++) {
      const s = Contents.lookup(i);
      if (s instanceof PDFStream) streams.push(s);
    }
    // pdf-lib wraps a loaded page's content as [q, content, Q]; each part is
    // scanned once a request, so pages sharing their content read it once.
    const names = namesIn(streams);
    if (!names) continue; // A page whose content can't be read draws nothing we can find.
    walked = new Set<string>();
    for (const id of reach(names, Resources, 0, index + 1).ids) {
      const entry = byId.get(id) as PdfImageEntry;
      if (!entry.pages.includes(index + 1)) entry.pages.push(index + 1);
    }
  }
  return { pageCount: pages.length, pagesRead: pageIndices.map((i) => i + 1), images: [...byId.values()], overflow: overflowIds.size };
}

/** What one stream draws, and how it joins the streams around it. */
export interface StreamScan {
  /** Names drawn with Do inside the stream, each once. */
  names: string[];
  /** The first token is Do, drawing the name the stream before ended with. */
  startsWithDo: boolean;
  /** The last token is a name (a Do may open the next stream). */
  endName: string | undefined;
  /** No tokens at all. */
  empty: boolean;
}

/** The longest name the PDF spec allows; a longer one names nothing a reader would draw. */
const MAX_NAME_BYTES = 127;

const WHITE = new Uint8Array(256);
for (const b of [0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]) WHITE[b] = 1;
const DELIM = new Uint8Array(256);
for (const ch of "()<>[]{}/%") DELIM[ch.charCodeAt(0)] = 1;
const isRegular = (b: number) => !WHITE[b] && !DELIM[b];

const tooManyNamesInAll = () => new HttpError(422, "The PDF draws too many different pictures and forms to read");
const tooManyNames = () => new HttpError(422, `The PDF draws more than ${MAX_NAMES_PER_STREAM} different pictures and forms on one page or form; too many to read`);

/**
 * The names a stretch of drawing instructions draws with `Do`, read in one
 * pass that keeps nothing else: a name is made into a string only when a
 * Do follows it. Strings, comments and inline image data are skipped so
 * their bytes aren't taken for instructions.
 */
export function scanDraws(bytes: Uint8Array): StreamScan {
  const n = bytes.length;
  const names = new Set<string>();
  let startsWithDo = false;
  let empty = true;
  // The name just before the current token, by its offsets: -1 when the token before was not a name.
  let nameStart = -1;
  let nameEnd = -1;
  let i = 0;
  while (i < n) {
    const b = bytes[i];
    if (WHITE[b]) {
      i++;
      continue;
    }
    if (b === 0x25) {
      // % comment, to the end of the line
      while (i < n && bytes[i] !== 0x0a && bytes[i] !== 0x0d) i++;
      continue;
    }
    const first = empty;
    empty = false;
    if (b === 0x2f) {
      // /Name
      let j = i + 1;
      while (j < n && isRegular(bytes[j])) j++;
      nameStart = i + 1;
      nameEnd = j;
      i = j;
      continue;
    }
    const start = nameStart;
    const end = nameEnd;
    nameStart = nameEnd = -1;
    if (b === 0x28) {
      // (literal string), with nesting and backslash escapes
      let depth = 1;
      i++;
      while (i < n && depth > 0) {
        const c = bytes[i++];
        if (c === 0x5c) i++;
        else if (c === 0x28) depth++;
        else if (c === 0x29) depth--;
      }
      continue;
    }
    if (b === 0x3c) {
      if (bytes[i + 1] === 0x3c) i += 2; // << dictionary
      else {
        while (i < n && bytes[i] !== 0x3e) i++; // <hex string>
        i++;
      }
      continue;
    }
    if (DELIM[b]) {
      i++; // > ] [ { } ) on their own
      continue;
    }
    let j = i;
    while (j < n && isRegular(bytes[j])) j++;
    const len = j - i;
    if (len === 2 && b === 0x44 && bytes[i + 1] === 0x6f) {
      // Do: the name before it is what's drawn
      if (first) startsWithDo = true;
      else if (start >= 0) {
        const name = nameText(bytes, start, end);
        if (name !== undefined && !names.has(name)) {
          if (names.size >= MAX_NAMES_PER_STREAM) throw tooManyNames();
          names.add(name);
        }
      }
    } else if (len === 2 && b === 0x49 && bytes[i + 1] === 0x44) {
      // ID: inline image data runs to "EI" between whitespace (or the end).
      // Hex-encoded data may end in ">" right before it.
      j++;
      while (j < n && !(bytes[j] === 0x45 && bytes[j + 1] === 0x49 && (WHITE[bytes[j - 1]] || bytes[j - 1] === 0x3e) && (j + 2 >= n || WHITE[bytes[j + 2]] || DELIM[bytes[j + 2]]))) j++;
      j += 2;
    }
    i = j;
  }
  return { names: [...names], startsWithDo, endName: nameStart >= 0 ? nameText(bytes, nameStart, nameEnd) : undefined, empty };
}

/** A name's text with #xx escapes undone, as pdf-lib reads names in dictionaries; undefined past MAX_NAME_BYTES. */
function nameText(bytes: Uint8Array, start: number, end: number): string | undefined {
  if (end - start > MAX_NAME_BYTES) return undefined;
  // Collect the codes and make one string: adding a character at a time
  // leaves a chain of small strings behind for every name.
  const codes: number[] = [];
  for (let k = start; k < end; k++) {
    const c = bytes[k];
    if (c === 0x23 && k + 2 < end && isHex(bytes[k + 1]) && isHex(bytes[k + 2])) {
      codes.push(parseInt(String.fromCharCode(bytes[k + 1], bytes[k + 2]), 16));
      k += 2;
    } else codes.push(c);
  }
  return String.fromCharCode(...codes);
}

const isHex = (c: number) => (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);

export interface ColorInfo {
  name: string;
  components: number | null;
  /** For Indexed: the palette, already in its base space, and that space's components. */
  palette?: { base: number; table: Uint8Array; hival: number };
}

function describe(id: number, page: number, stream: PDFStream): PdfImageEntry | undefined {
  const dict = stream.dict;
  // A stencil mask paints a colour through a 1-bit shape: never a photo.
  if (dict.lookup(PDFName.of("ImageMask")) === PDFBool.True) return undefined;
  const width = num(dict.lookup(PDFName.of("Width")));
  const height = num(dict.lookup(PDFName.of("Height")));
  if (!width || !height || width < 1 || height < 1) return undefined;
  const bits = num(dict.lookup(PDFName.of("BitsPerComponent"))) ?? 8;
  const filters = filterNames(dict);
  const color = colorInfo(dict.lookup(PDFName.of("ColorSpace")));
  const alpha = dict.lookup(PDFName.of("SMask")) instanceof PDFStream || dict.lookup(PDFName.of("Mask")) !== undefined;
  const entry: PdfImageEntry = {
    id,
    page,
    pages: [page],
    width: Math.round(width),
    height: Math.round(height),
    colorSpace: color.name,
    components: color.components,
    bitsPerComponent: bits,
    filter: filters.length ? filters[filters.length - 1] : null,
    alpha,
    form: "unsupported",
    stream,
    color,
  };
  const decodeArray = dict.lookup(PDFName.of("Decode"));
  // A JPEG, alone or under one text layer: ReportLab writes [/ASCII85Decode /DCTDecode].
  const jpeg = filters[filters.length - 1] === "DCTDecode" && (filters.length === 1 || (filters.length === 2 && ["ASCII85Decode", "ASCIIHexDecode"].includes(filters[0])));
  if (jpeg) {
    // A gray or RGB JPEG whose own colours are what the page shows. A Decode
    // array (inverted colours) or a palette means the bytes alone would be
    // wrong. A CMYK JPEG usually carries [1 0 …] only because PDF reads its
    // samples inverted, which a JPEG decoder already undoes from the file.
    if (color.palette) entry.whyUnsupported = "a JPEG with a colour palette, which this API can't apply";
    else if (color.components === 4) entry.form = "cmyk-jpeg";
    else if (decodeArray instanceof PDFArray) entry.whyUnsupported = "a JPEG with inverted colours (a Decode array), which this API can't apply";
    else entry.form = "jpeg";
    return entry;
  }
  const unknown = filters.find((f) => !PIXEL_FILTERS.includes(f));
  if (unknown) entry.whyUnsupported = filterReason(unknown, filters);
  else if (!(color.palette ? [1, 2, 4, 8] : [1, 2, 4, 8, 16]).includes(bits)) entry.whyUnsupported = `${bits} bits per colour sample, which this API can't decode`;
  else if (!color.palette && color.components === null) entry.whyUnsupported = `the ${color.name} colour space, which this API can't decode`;
  else if (!(stream instanceof PDFRawStream)) entry.whyUnsupported = "stored in a form this API can't decode";
  else entry.form = "pixels";
  return entry;
}

/** Filters this API decodes into pixels. */
const PIXEL_FILTERS = ["FlateDecode", "LZWDecode", "RunLengthDecode", "ASCIIHexDecode", "ASCII85Decode"];

/** Why a picture stored with `unknown` (one of its `filters`) can't be returned. */
function filterReason(unknown: string, filters: string[]): string {
  if (unknown === "JPXDecode") return "JPEG 2000 (JPXDecode), which this API can't decode";
  if (unknown === "JBIG2Decode" || unknown === "CCITTFaxDecode") return `a black-and-white scan (${unknown}), which this API can't decode`;
  if (unknown === "DCTDecode") return `a JPEG stored as ${filters.join(" + ")}, which this API can't undo`;
  return `stored with ${unknown}, which this API can't decode`;
}

function colorInfo(cs: unknown, depth = 0): ColorInfo {
  if (cs instanceof PDFName) {
    const name = cs.decodeText();
    const components = name === "DeviceGray" || name === "CalGray" || name === "G" ? 1 : name === "DeviceRGB" || name === "CalRGB" || name === "RGB" ? 3 : name === "DeviceCMYK" || name === "CMYK" ? 4 : null;
    return { name, components };
  }
  if (cs instanceof PDFArray && cs.size() > 0) {
    const family = cs.lookup(0);
    const name = family instanceof PDFName ? family.decodeText() : "Unknown";
    if (name === "CalGray") return { name, components: 1 };
    if (name === "CalRGB") return { name, components: 3 };
    if (name === "ICCBased") {
      const profile = cs.lookup(1);
      const n = profile instanceof PDFStream ? num(profile.dict.lookup(PDFName.of("N"))) : undefined;
      if (n === 1 || n === 3 || n === 4) return { name, components: n };
      const alternate = profile instanceof PDFStream ? profile.dict.lookup(PDFName.of("Alternate")) : undefined;
      return { name, components: depth < 4 && alternate ? colorInfo(alternate, depth + 1).components : null };
    }
    if ((name === "Indexed" || name === "I") && cs.size() >= 4 && depth < 4) {
      const base = colorInfo(cs.lookup(1), depth + 1);
      const hival = num(cs.lookup(2));
      const lookup = cs.lookup(3);
      const table = lookup instanceof PDFString || lookup instanceof PDFHexString ? lookup.asBytes() : lookup instanceof PDFStream ? safeStreamBytes(lookup, 4 * 256) : undefined;
      if (base.components && !base.palette && hival !== undefined && hival >= 0 && hival <= 255 && table) {
        return { name: "Indexed", components: 1, palette: { base: base.components, table, hival } };
      }
      return { name: "Indexed", components: null };
    }
    return { name, components: null };
  }
  return { name: "Unknown", components: null };
}

/** A picture as an image file: the stored JPEG, or a PNG of its decoded pixels. */
export async function imageFile(entry: PdfImageEntry): Promise<{ bytes: Uint8Array; mimeType: "image/jpeg" | "image/png" }> {
  if (entry.form === "jpeg" || entry.form === "cmyk-jpeg") {
    let bytes: Uint8Array;
    try {
      bytes = jpegBytes(entry.stream);
    } catch {
      throw new HttpError(422, `Image ${entry.id} is not a readable JPEG`);
    }
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new HttpError(422, `Image ${entry.id} is not a readable JPEG`);
    return { bytes, mimeType: "image/jpeg" };
  }
  const refusal = entry.form === "pixels" ? decodeLimit(entry) : (entry.whyUnsupported ?? "stored in a form this API can't decode");
  if (refusal) throw new HttpError(422, `Image ${entry.id} can't be returned: ${refusal}`);
  const { channels, pixels } = toPixels(entry);
  return { bytes: await encodePng(pixels, entry.width, entry.height, channels), mimeType: "image/png" };
}

/** Whether a picture can be decoded into a PNG here, within this API's limits. */
export function decodable(entry: PdfImageEntry): boolean {
  return entry.form === "pixels" && decodeLimit(entry) === undefined;
}

/** Why a picture's pixels are past what this API decodes, or undefined when they aren't. */
export function decodeLimit(entry: PdfImageEntry): string | undefined {
  if (entry.width * entry.height > MAX_DECODE_PIXELS) return `${entry.width} × ${entry.height} pixels, more than the ${MAX_DECODE_PIXELS} this API decodes`;
  if (sampleBytes(entry) > MAX_DECODE_BYTES) return `samples that decode to more than the ${MAX_DECODE_BYTES} bytes this API decodes`;
  return undefined;
}

/** The bytes a picture's samples take once decoded. */
function sampleBytes(entry: PdfImageEntry): number {
  const comps = entry.color.palette ? 1 : (entry.color.components ?? 4);
  return Math.ceil((entry.width * comps * entry.bitsPerComponent) / 8) * entry.height;
}

/** Decodes the samples into 8-bit gray or RGB. */
export function toPixels(entry: PdfImageEntry): { channels: 1 | 3; pixels: Uint8Array } {
  const dict = entry.stream.dict;
  const color = entry.color;
  const comps = color.palette ? 1 : (color.components as number);
  const bits = entry.bitsPerComponent;
  const { width, height } = entry;
  const rowBytes = Math.ceil((width * comps * bits) / 8);
  let data: Uint8Array;
  try {
    // A PNG predictor adds a byte to each row; a little slack covers padding.
    // A stream that inflates past that is not the picture its size says.
    data = unpredict(streamBytes(entry.stream, (rowBytes + 1) * height + 4096), dict, rowBytes, comps, bits);
  } catch (e) {
    throw new HttpError(422, `Image ${entry.id} could not be decoded: ${(e as Error).message}`);
  }
  if (data.length < rowBytes * height) throw new HttpError(422, `Image ${entry.id} is damaged: its data is shorter than its size says`);

  const decode = dict.lookup(PDFName.of("Decode"));
  const invert: boolean[] = [];
  if (decode instanceof PDFArray) {
    for (let c = 0; c < comps; c++) invert.push((num(decode.lookup(c * 2)) ?? 0) > (num(decode.lookup(c * 2 + 1)) ?? 1));
  }
  const max = (1 << Math.min(bits, 8)) - 1;
  const sample = (row: number, i: number): number => {
    const base = row * rowBytes;
    if (bits === 8) return data[base + i];
    if (bits === 16) return data[base + i * 2];
    const bitPos = i * bits;
    const byte = data[base + (bitPos >> 3)];
    return (byte >> (8 - bits - (bitPos & 7))) & max;
  };
  const outChannels: 1 | 3 = color.palette ? (color.palette.base === 1 ? 1 : 3) : comps === 1 ? 1 : 3;
  const out = new Uint8Array(width * height * outChannels);
  const scale = (v: number) => (bits >= 8 ? v : Math.round((v * 255) / max));
  let o = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (color.palette) {
        const { base, table, hival } = color.palette;
        let idx = sample(y, x);
        if (invert[0]) idx = max - idx;
        const p = Math.min(idx, hival) * base;
        if (base === 1) out[o++] = table[p] ?? 0;
        else if (base === 3) {
          out[o++] = table[p] ?? 0;
          out[o++] = table[p + 1] ?? 0;
          out[o++] = table[p + 2] ?? 0;
        } else o = cmyk(out, o, table[p] ?? 0, table[p + 1] ?? 0, table[p + 2] ?? 0, table[p + 3] ?? 0);
        continue;
      }
      const v: number[] = [];
      for (let c = 0; c < comps; c++) {
        const s = scale(sample(y, x * comps + c));
        v.push(invert[c] ? 255 - s : s);
      }
      if (comps === 1) out[o++] = v[0];
      else if (comps === 3) {
        out[o++] = v[0];
        out[o++] = v[1];
        out[o++] = v[2];
      } else o = cmyk(out, o, v[0], v[1], v[2], v[3]);
    }
  }
  return { channels: outChannels, pixels: out };
}

/** A plain CMYK to RGB conversion: no colour profile, close enough for a photo preview or listing. */
function cmyk(out: Uint8Array, o: number, c: number, m: number, y: number, k: number): number {
  const w = 255 - k;
  out[o] = ((255 - c) * w) / 255;
  out[o + 1] = ((255 - m) * w) / 255;
  out[o + 2] = ((255 - y) * w) / 255;
  return o + 3;
}

/** Undoes a TIFF (2) or PNG (10-15) predictor from /DecodeParms, which the library's decoder leaves in place. */
function unpredict(data: Uint8Array, dict: PDFDict, rowBytes: number, comps: number, bits: number): Uint8Array {
  let parms = dict.lookup(PDFName.of("DecodeParms"));
  if (parms instanceof PDFArray) parms = parms.lookup(parms.size() - 1);
  if (!(parms instanceof PDFDict)) return data;
  const predictor = num(parms.lookup(PDFName.of("Predictor"))) ?? 1;
  if (predictor <= 1) return data;
  const bpp = Math.max(1, Math.ceil((comps * bits) / 8));
  if (predictor === 2) {
    if (bits !== 8) throw new Error("TIFF predictor with other than 8 bits per sample");
    const out = data.slice();
    for (let r = 0; r + rowBytes <= out.length; r += rowBytes) {
      for (let i = bpp; i < rowBytes; i++) out[r + i] = (out[r + i] + out[r + i - bpp]) & 0xff;
    }
    return out;
  }
  if (predictor < 10) throw new Error(`unknown predictor ${predictor}`);
  const rows = Math.floor(data.length / (rowBytes + 1));
  const out = new Uint8Array(rows * rowBytes);
  for (let r = 0; r < rows; r++) {
    const type = data[r * (rowBytes + 1)];
    const src = r * (rowBytes + 1) + 1;
    const dst = r * rowBytes;
    const prev = dst - rowBytes;
    for (let i = 0; i < rowBytes; i++) {
      const raw = data[src + i];
      const left = i >= bpp ? out[dst + i - bpp] : 0;
      const up = r > 0 ? out[prev + i] : 0;
      const upLeft = r > 0 && i >= bpp ? out[prev + i - bpp] : 0;
      let v: number;
      switch (type) {
        case 0:
          v = raw;
          break;
        case 1:
          v = raw + left;
          break;
        case 2:
          v = raw + up;
          break;
        case 3:
          v = raw + ((left + up) >> 1);
          break;
        case 4: {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - up);
          const pc = Math.abs(p - upLeft);
          v = raw + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
          break;
        }
        default:
          throw new Error(`bad PNG row filter ${type}`);
      }
      out[dst + i] = v & 0xff;
    }
  }
  return out;
}

/** An 8-bit gray or RGB PNG, rows unfiltered, deflated by the runtime. */
async function encodePng(pixels: Uint8Array, width: number, height: number, channels: 1 | 3): Promise<Uint8Array> {
  const stride = width * channels;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) raw.set(pixels.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  const idat = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = channels === 1 ? 0 : 2;
  return concat([Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", new Uint8Array(0))]);
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * A stored JPEG's own bytes: decrypted where the file is encrypted (the
 * library keeps a decrypting transform with them), and taken out of the text
 * layer it may sit under.
 */
function jpegBytes(stream: PDFStream): Uint8Array {
  if (!(stream instanceof PDFRawStream)) return stream.getContents();
  const [layer] = filterNames(stream.dict).slice(0, -1);
  if (!layer && !stream.transform) return stream.contents;
  const dict = PDFDict.withContext(stream.dict.context);
  if (layer) dict.set(PDFName.of("Filter"), PDFName.of(layer));
  // Decryption and text filters only ever shrink what they read, so the stored size caps them.
  return streamBytes(PDFRawStream.of(dict, stream.contents, stream.transform), stream.contents.length);
}

/** A decoder in the library's chain of filters (a port of pdf.js's DecodeStream). */
interface Decoder {
  ensureBuffer?: (requested: number) => Uint8Array;
  stream?: unknown;
  decode(): Uint8Array;
}

/**
 * A stream's decoded bytes, refusing to decode past `cap` bytes: a small
 * compressed stream can inflate to gigabytes. Every decoder grows its buffer
 * through ensureBuffer before writing, so a limit there stops it at once,
 * whatever the filters. The whole chain shares one budget of 4 × cap (hex
 * and ASCII85 take more bytes than they give), so stacking filters can't
 * multiply it. Limits go on after pdf-lib builds the chain, and building a
 * Flate decoder reads from the one under it, so at most one filter in a
 * chain may decompress. `spent` hears what was asked for in all, whether the
 * decode worked or not.
 */
function streamBytes(stream: PDFStream, cap: number, spent?: (bytes: number) => void): Uint8Array {
  if (!(stream instanceof PDFRawStream)) {
    const bytes = stream.getContents();
    spent?.(bytes.length);
    if (bytes.length > cap) throw new Error(`decodes to more than ${cap} bytes`);
    return bytes;
  }
  // Two text filters in a row only make a stream bigger, and a decompressing
  // filter under another one would inflate unbounded while the chain is built.
  const filters = filterNames(stream.dict);
  if (filters.filter((f) => ASCII_FILTERS.has(f)).length > 1) throw new Error("stacks text filters");
  if (filters.filter((f) => !ASCII_FILTERS.has(f)).length > 1) throw new Error("stacks decompressing filters");
  const top = decodePDFRawStream(stream) as unknown as Decoder;
  // What every decoder in the chain has asked for so far: the one we read
  // gives at most `cap`, and the whole chain at most 4 × cap.
  const sizes = new Map<Decoder, number>();
  let total = 0;
  let link: unknown = top;
  try {
    for (let depth = 0; depth < 8 && link && typeof link === "object"; depth++) {
      const decoder = link as Decoder;
      if (typeof decoder.ensureBuffer !== "function") break;
      const grow = decoder.ensureBuffer.bind(decoder);
      const isTop = depth === 0;
      decoder.ensureBuffer = (requested: number) => {
        // Past the cap the stream counts as a full one: inflating that far cost as much.
        if (isTop && requested > cap) requested = cap + 1;
        total += requested - (sizes.get(decoder) ?? 0);
        sizes.set(decoder, requested);
        if (requested > cap && isTop) throw new Error(`decodes to more than ${cap} bytes`);
        if (total > 4 * cap) throw new Error(`decodes to more than ${cap} bytes`);
        return grow(requested);
      };
      link = decoder.stream;
    }
    const bytes = top.decode();
    if (bytes.length > cap) throw new Error(`decodes to more than ${cap} bytes`);
    return bytes;
  } finally {
    spent?.(total);
  }
}

const ASCII_FILTERS = new Set(["ASCIIHexDecode", "AHx", "ASCII85Decode", "A85"]);

function safeStreamBytes(stream: PDFStream, cap: number): Uint8Array | undefined {
  try {
    return streamBytes(stream, cap);
  } catch {
    return undefined;
  }
}

function filterNames(dict: PDFDict): string[] {
  const f = dict.lookup(PDFName.of("Filter"));
  if (f instanceof PDFName) return [f.decodeText()];
  if (f instanceof PDFArray) {
    const out: string[] = [];
    for (let i = 0; i < f.size(); i++) {
      const n = f.lookup(i);
      out.push(n instanceof PDFName ? n.decodeText() : "Unknown");
    }
    return out;
  }
  return [];
}

function num(v: unknown): number | undefined {
  return v instanceof PDFNumber ? v.asNumber() : undefined;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
