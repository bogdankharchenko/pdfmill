import { PDFArray, PDFDict, type PDFDocument, PDFHexString, PDFName, PDFNumber, type PDFObject, type PDFPage, PDFRef, PDFString } from "@cantoo/pdf-lib";

// Bookmarks (the outline), links and page labels: what a viewer uses to move
// around a document. pdf-lib has no API for them, so they are read and
// written here from the PDF's own objects. Everything read comes from an
// untrusted file, so every walk is bounded and guarded against loops.

/** Most bookmarks read from, or written to, one document. */
export const MAX_BOOKMARKS = 10_000;
/** Deepest bookmark nesting followed, or written. */
export const MAX_BOOKMARK_DEPTH = 32;
/** Most named destinations read from one document. */
const MAX_NAMED_DESTS = 50_000;
/** Deepest name or number tree followed. */
const MAX_TREE_DEPTH = 32;
/** Most annotations looked at on one page. */
const MAX_PAGE_ANNOTS = 5_000;
/** Most page label ranges read from one document. */
const MAX_LABEL_RANGES = 10_000;
/** Longest text kept from the file for a reply: a title, a comment, a label. Longer is cut, with "…". */
const MAX_TEXT = 1_000;
/** Bookmark title characters read from one document. */
const MAX_TITLE_CHARS = 1_000_000;
/** Longest address kept from a link. */
const MAX_URL = 2_000;
/** Longest page label written out; letter labels past it ("AAAA…") become digits. */
const MAX_LABEL = 64;

const name = (s: string) => PDFName.of(s);

/** A page a destination goes to, and how to show it ("/XYZ left top zoom", "/Fit", …). */
export interface Target {
  ref: PDFRef;
  view: PDFObject[];
}

/** Text from a PDF string, either encoding, cut to `max` characters. */
export function text(obj: PDFObject | undefined, max = MAX_TEXT): string | undefined {
  if (!(obj instanceof PDFString || obj instanceof PDFHexString)) return undefined;
  const value = obj.decodeText();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** ASCII text as a hex string: nothing in it can end the string early and become PDF syntax, as "(" and ")" can in a literal one. */
function asciiHex(value: string): PDFHexString {
  let hex = "";
  for (let i = 0; i < value.length; i++) hex += value.charCodeAt(i).toString(16).padStart(2, "0");
  return PDFHexString.of(hex);
}

/**
 * Resolves the destinations of one document: explicit ones (a page and a
 * view), and named ones, looked up in the catalog's name tree (PDF 1.2+) or
 * its /Dests dictionary (PDF 1.1). The names are read once, on first use.
 */
export class Destinations {
  private named: Map<string, PDFObject> | undefined;

  constructor(private readonly doc: PDFDocument) {}

  /** Where `dest` goes: an explicit destination, or the name of one. */
  resolve(dest: PDFObject | undefined): Target | undefined {
    if (dest instanceof PDFName) dest = this.lookupName(dest.decodeText());
    else if (dest instanceof PDFString || dest instanceof PDFHexString) dest = this.lookupName(dest.decodeText());
    return explicit(this.doc, dest);
  }

  /** Where an annotation or bookmark goes: its /Dest, or a GoTo action's /D. Remote and other actions go nowhere here. */
  of(dict: PDFDict): Target | undefined {
    return this.resolve(localDest(dict)?.dest);
  }

  private lookupName(key: string): PDFObject | undefined {
    if (!this.named) {
      this.named = new Map();
      const names = this.doc.catalog.lookup(name("Names"));
      const tree = names instanceof PDFDict ? names.lookup(name("Dests")) : undefined;
      if (tree instanceof PDFDict) readNameTree(tree, this.named, new Set(), 0);
      const old = this.doc.catalog.lookup(name("Dests"));
      if (old instanceof PDFDict) {
        for (const [k, v] of old.entries()) {
          if (this.named.size >= MAX_NAMED_DESTS) break;
          if (!this.named.has(k.decodeText())) this.named.set(k.decodeText(), v);
        }
      }
    }
    return this.named.get(key);
  }
}

function readNameTree(node: PDFDict, into: Map<string, PDFObject>, seen: Set<PDFDict>, depth: number) {
  if (seen.has(node) || depth > MAX_TREE_DEPTH) return;
  seen.add(node);
  const names = node.lookup(name("Names"));
  if (names instanceof PDFArray) {
    for (let i = 0; i + 1 < names.size() && into.size < MAX_NAMED_DESTS; i += 2) {
      const key = text(names.lookup(i), Infinity);
      if (key !== undefined && !into.has(key)) into.set(key, names.get(i + 1));
    }
  }
  const kids = node.lookup(name("Kids"));
  if (!(kids instanceof PDFArray)) return;
  for (let i = 0; i < kids.size() && into.size < MAX_NAMED_DESTS; i++) {
    const kid = kids.lookup(i);
    if (kid instanceof PDFDict) readNameTree(kid, into, seen, depth + 1);
  }
}

/** An explicit destination: [page view…], or a dictionary holding one in /D. */
function explicit(doc: PDFDocument, dest: PDFObject | undefined): Target | undefined {
  let value = dest instanceof PDFRef ? doc.context.lookup(dest) : dest;
  if (value instanceof PDFDict) value = value.lookup(name("D"));
  if (!(value instanceof PDFArray) || value.size() < 1) return undefined;
  const page = value.get(0);
  if (!(page instanceof PDFRef)) return undefined;
  return { ref: page, view: value.asArray().slice(1) };
}

/** An annotation's or bookmark's destination in this document, and the key it sits under; undefined for URI, remote and other actions. */
function localDest(dict: PDFDict): { key: "Dest" | "A"; dest: PDFObject | undefined } | undefined {
  if (dict.has(name("Dest"))) return { key: "Dest", dest: dict.get(name("Dest")) };
  const action = dict.lookup(name("A"));
  if (action instanceof PDFDict && action.lookup(name("S")) === name("GoTo")) return { key: "A", dest: action.get(name("D")) };
  return undefined;
}

/** A page's annotations, at most MAX_PAGE_ANNOTS, with their places in its /Annots. */
function annotations(page: PDFPage): { list: PDFArray; dicts: (PDFDict | undefined)[] } | undefined {
  const list = page.node.lookup(name("Annots"));
  if (!(list instanceof PDFArray)) return undefined;
  const dicts: (PDFDict | undefined)[] = [];
  for (let k = 0; k < Math.min(list.size(), MAX_PAGE_ANNOTS); k++) {
    const a = list.lookup(k);
    dicts.push(a instanceof PDFDict ? a : undefined);
  }
  return { list, dicts };
}

/**
 * Copies pages as doc.copyPages does, keeping their links working. A link
 * to a page of `src` goes to that page's (first) copy, or, when it wasn't
 * copied, to `fallback(index)` (the original, for a copy within one
 * document); with neither, the link is dropped. Plain copying followed each
 * link's target and copied that page too, so the copy pointed at a page
 * outside the document, which then sat in the file unseen.
 */
export async function copyPagesKeepingLinks(dest: PDFDocument, src: PDFDocument, indices: number[], fallback?: (index: number) => PDFRef | undefined): Promise<PDFPage[]> {
  const srcPages = src.getPages();
  const pageIndex = new Map<PDFRef, number>(srcPages.map((p, i) => [p.ref, i]));
  const dests = new Destinations(src);
  // For each page copied: per annotation, whether it pointed at its page
  // (/P), and where its link went (a page index, or null for nowhere).
  const plans = new Map<number, { hadPage: boolean; link?: { index: number | null; view: PDFObject[] } }[]>();
  const restore: (() => void)[] = [];
  // Stripping and restoring leaves each annotation as it was: don't let an
  // incremental save write them again (on a signed page, that would rewrite
  // the signature's widget).
  // Flush first: copying writes the document's pending attachments and
  // scripts, a change an incremental save must see.
  await src.flush();
  const snapshot = src.context.snapshot;
  src.context.snapshot = undefined;
  let copies: PDFPage[];
  try {
    for (const i of new Set(indices)) {
      const found = annotations(srcPages[i]);
      if (!found) continue;
      plans.set(
        i,
        found.dicts.map((annot) => {
          if (!annot) return { hadPage: false };
          const plan: { hadPage: boolean; link?: { index: number | null; view: PDFObject[] } } = { hadPage: false };
          const own = annot.get(name("P"));
          if (own !== undefined) {
            plan.hadPage = true;
            annot.delete(name("P"));
            restore.push(() => annot.set(name("P"), own));
          }
          const local = localDest(annot);
          if (local) {
            const target = dests.resolve(local.dest);
            plan.link = { index: target ? (pageIndex.get(target.ref) ?? null) : null, view: target?.view ?? [] };
            const before = annot.get(name(local.key)) as PDFObject;
            annot.delete(name(local.key));
            restore.push(() => annot.set(name(local.key), before));
          }
          return plan;
        }),
      );
    }
    copies = await dest.copyPages(src, indices);
  } finally {
    for (const undo of restore.reverse()) undo();
    src.context.snapshot = snapshot;
  }
  // The copier copies an object once, so a page taken twice gives both
  // copies the same annotations. Give each later copy its own (form field
  // widgets stay shared: they belong to their field).
  const owned = new Set<PDFArray>();
  for (const copy of copies) {
    const list = copy.node.lookup(name("Annots"));
    if (!(list instanceof PDFArray)) continue;
    if (!owned.has(list)) {
      owned.add(list);
      continue;
    }
    // Clone each annotation, then point a clone's popup, its popup's parent
    // and a reply's /IRT at the clones, so each copy's notes stay its own.
    const clones = new Map<PDFRef, PDFRef>();
    const own = list.asArray().map((item) => {
      const annot = item instanceof PDFRef ? dest.context.lookup(item) : item;
      if (!(annot instanceof PDFDict) || annot.lookup(name("Subtype")) === name("Widget")) return item;
      const ref = dest.context.register(annot.clone(dest.context));
      if (item instanceof PDFRef) clones.set(item, ref);
      return ref;
    });
    for (const ref of clones.values()) {
      const clone = dest.context.lookup(ref) as PDFDict;
      for (const key of ["Popup", "Parent", "IRT"]) {
        const to = clone.get(name(key));
        if (to instanceof PDFRef && clones.has(to)) clone.set(name(key), clones.get(to) as PDFRef);
      }
    }
    const fresh = dest.context.obj(own);
    owned.add(fresh);
    copy.node.set(name("Annots"), fresh);
  }
  const copyOf = new Map<number, PDFRef>();
  indices.forEach((i, j) => copyOf.has(i) || copyOf.set(i, copies[j].ref));
  copies.forEach((copy, j) => {
    const plan = plans.get(indices[j]);
    const found = plan && annotations(copy);
    if (!plan || !found) return;
    for (let k = found.dicts.length - 1; k >= 0; k--) {
      const annot = found.dicts[k];
      const step = plan[k];
      if (!annot || !step) continue;
      if (step.hadPage) annot.set(name("P"), copy.ref);
      if (!step.link) continue;
      const to = step.link.index === null ? undefined : (copyOf.get(step.link.index) ?? fallback?.(step.link.index));
      if (to) annot.set(name("Dest"), dest.context.obj([to, ...step.link.view]));
      else found.list.remove(k);
    }
  });
  return copies;
}

/**
 * After pages were removed or replaced by copies (`moved`: page → its
 * replacement, or undefined when it's gone), points bookmarks, links and
 * the open action at the replacements, and away from removed pages: a dead
 * link is removed, a dead bookmark keeps its title and children but goes
 * nowhere. Only targets in `moved` are touched, so a file that arrived with
 * dangling links (or is being signed incrementally) is otherwise left alone.
 */
export function retarget(doc: PDFDocument, moved: Map<PDFRef, PDFRef | undefined>) {
  if (!moved.size) return;
  const dests = new Destinations(doc);
  /** The destination `dict` should have now, or null when its target is gone; undefined when it isn't affected. */
  const update = (target: Target | undefined): PDFArray | null | undefined => {
    if (!target || !moved.has(target.ref)) return undefined;
    const to = moved.get(target.ref);
    return to ? doc.context.obj([to, ...target.view]) : null;
  };
  walkOutline(doc, (item) => {
    const local = localDest(item);
    const next = local && update(dests.resolve(local.dest));
    if (next === undefined) return;
    item.delete(name("A"));
    if (next) item.set(name("Dest"), next);
    else item.delete(name("Dest"));
  });
  for (const page of doc.getPages()) {
    const found = annotations(page);
    if (!found) continue;
    for (let k = found.dicts.length - 1; k >= 0; k--) {
      const annot = found.dicts[k];
      const local = annot && localDest(annot);
      const next = local && update(dests.resolve(local.dest));
      if (next === undefined || !annot) continue;
      if (next === null) {
        found.list.remove(k);
        continue;
      }
      annot.delete(name("A"));
      annot.set(name("Dest"), next);
    }
  }
  // The page a viewer opens: a destination, or a GoTo action holding one.
  const open = doc.catalog.lookup(name("OpenAction"));
  const goTo = open instanceof PDFDict && open.lookup(name("S")) === name("GoTo");
  const opens = goTo ? update(dests.resolve(open.get(name("D")))) : open instanceof PDFArray ? update(explicit(doc, open)) : undefined;
  if (opens === null) doc.catalog.delete(name("OpenAction"));
  else if (opens) doc.catalog.set(name("OpenAction"), opens);
}

// ---------- bookmarks ----------

/** A bookmark to write: a title, the page it opens (if any) and its children. */
export interface NewBookmark {
  title: string;
  target?: Target;
  open?: boolean;
  children?: NewBookmark[];
}

/** The first `MAX_BOOKMARKS` of `list`, nested at most `MAX_BOOKMARK_DEPTH` deep: for bookmarks built from files, which are trimmed rather than refused. */
export function trimBookmarks(list: NewBookmark[]): NewBookmark[] {
  let left = MAX_BOOKMARKS;
  const trim = (items: NewBookmark[], depth: number): NewBookmark[] => {
    const out: NewBookmark[] = [];
    for (const b of items) {
      if (left <= 0) break;
      left--;
      out.push({ ...b, children: depth + 1 < MAX_BOOKMARK_DEPTH ? trim(b.children ?? [], depth + 1) : [] });
    }
    return out;
  };
  return trim(list, 0);
}

/** A bookmark read from a file: the page it opens is a 0-based index, or null when it goes nowhere in this document. */
export interface ReadBookmark {
  title: string;
  page: number | null;
  children: ReadBookmark[];
}

/** Calls `visit` on each bookmark item, depth first, at most MAX_BOOKMARKS of them. */
function walkOutline(doc: PDFDocument, visit: (item: PDFDict, depth: number) => void) {
  const root = doc.catalog.lookup(name("Outlines"));
  if (!(root instanceof PDFDict)) return;
  const seen = new Set<PDFDict>([root]);
  const walk = (parent: PDFDict, depth: number) => {
    if (depth >= MAX_BOOKMARK_DEPTH) return;
    for (let item = parent.lookup(name("First")); item instanceof PDFDict && !seen.has(item) && seen.size <= MAX_BOOKMARKS; item = item.lookup(name("Next"))) {
      seen.add(item);
      visit(item, depth);
      walk(item, depth + 1);
    }
  };
  walk(root, 0);
}

/** The document's bookmarks, with each one's page as an index, and whether there were more than could be read. */
export function readBookmarks(doc: PDFDocument): { bookmarks: ReadBookmark[]; truncated: boolean } {
  const root = doc.catalog.lookup(name("Outlines"));
  if (!(root instanceof PDFDict)) return { bookmarks: [], truncated: false };
  const pageIndex = new Map<PDFRef, number>(doc.getPages().map((p, i) => [p.ref, i]));
  const dests = new Destinations(doc);
  const seen = new Set<PDFDict>([root]);
  let truncated = false;
  // Titles read in all: a file can give thousands of bookmarks one long title.
  let chars = MAX_TITLE_CHARS;
  const read = (parent: PDFDict, depth: number): ReadBookmark[] => {
    const out: ReadBookmark[] = [];
    for (let item = parent.lookup(name("First")); item instanceof PDFDict && !seen.has(item); item = item.lookup(name("Next"))) {
      if (seen.size > MAX_BOOKMARKS || depth >= MAX_BOOKMARK_DEPTH || chars <= 0) {
        truncated = true;
        break;
      }
      seen.add(item);
      const target = dests.of(item);
      const title = text(item.lookup(name("Title"))) ?? "";
      chars -= title.length;
      out.push({ title, page: target ? (pageIndex.get(target.ref) ?? null) : null, children: read(item, depth + 1) });
    }
    return out;
  };
  return { bookmarks: read(root, 0), truncated };
}

/** Adds bookmarks after the document's own, or in place of them. */
export function addBookmarks(doc: PDFDocument, items: NewBookmark[], replace: boolean) {
  const ctx = doc.context;
  const existing = replace ? undefined : doc.catalog.lookup(name("Outlines"));
  const root = existing instanceof PDFDict ? existing : ctx.obj({ Type: "Outlines" });
  // Items point back at the outline by reference, so it must have one.
  const current = doc.catalog.get(name("Outlines"));
  const rootRef = root === existing && current instanceof PDFRef ? current : ctx.register(root);
  doc.catalog.set(name("Outlines"), rootRef);
  /** Writes `list` under `parent`, after its existing children; returns how many items it adds that show when `parent` is open. */
  const write = (parent: PDFDict, parentRef: PDFRef, list: NewBookmark[]): number => {
    let visible = 0;
    let last: PDFRef | undefined = lastChild(doc, parent);
    for (const b of list) {
      const dict = ctx.obj({ Title: PDFHexString.fromText(b.title), Parent: parentRef });
      if (b.target) dict.set(name("Dest"), ctx.obj([b.target.ref, ...b.target.view]));
      const ref = ctx.register(dict);
      if (last) {
        dict.set(name("Prev"), last);
        (ctx.lookup(last) as PDFDict).set(name("Next"), ref);
      } else parent.set(name("First"), ref);
      parent.set(name("Last"), ref);
      last = ref;
      const shown = b.children?.length ? write(dict, ref, b.children) : 0;
      if (b.children?.length) dict.set(name("Count"), PDFNumber.of(b.open ? shown : -shown));
      visible += 1 + (b.open ? shown : 0);
    }
    return visible;
  };
  const added = write(root, rootRef, items);
  const count = root.lookup(name("Count"));
  root.set(name("Count"), PDFNumber.of((count instanceof PDFNumber ? Math.max(0, count.asNumber()) : 0) + added));
}

/**
 * The last of an outline item's children, found by walking from /First:
 * some files' /Last is missing or wrong. Undefined when it has none.
 */
function lastChild(doc: PDFDocument, parent: PDFDict): PDFRef | undefined {
  let last: PDFRef | undefined;
  const seen = new Set<PDFRef>();
  for (let ref = parent.get(name("First")); ref instanceof PDFRef && !seen.has(ref) && seen.size < MAX_BOOKMARKS; ) {
    if (!(doc.context.lookup(ref) instanceof PDFDict)) break;
    seen.add(ref);
    last = ref;
    ref = (doc.context.lookup(ref) as PDFDict).get(name("Next"));
  }
  return last;
}

/** A view that shows the top of `page`, at the reader's zoom. */
export function topOf(page: PDFPage): Target {
  return { ref: page.ref, view: [name("XYZ"), PDFNumber.of(0), PDFNumber.of(page.getHeight()), PDFNumber.of(0)] };
}

// ---------- page labels ----------

export const LABEL_STYLES = { decimal: "D", upperRoman: "R", lowerRoman: "r", upperLetters: "A", lowerLetters: "a", none: undefined } as const;
export type LabelStyle = keyof typeof LABEL_STYLES;

/** Sets the page labels: from each range's first page (0-based), its style, prefix and first number. */
export function setPageLabels(doc: PDFDocument, ranges: { from: number; style: LabelStyle; prefix?: string; start: number }[]) {
  const nums: PDFObject[] = [];
  for (const r of ranges) {
    const label = doc.context.obj({});
    const style = LABEL_STYLES[r.style];
    if (style) label.set(name("S"), name(style));
    if (r.prefix) label.set(name("P"), PDFHexString.fromText(r.prefix));
    if (r.start !== 1) label.set(name("St"), PDFNumber.of(r.start));
    nums.push(PDFNumber.of(r.from), label);
  }
  doc.catalog.set(name("PageLabels"), doc.context.obj({ Nums: nums }));
}

/** Each page's label ("i", "ii", "A-1", "3"), or null when the document has none. */
export function readPageLabels(doc: PDFDocument): string[] | null {
  const tree = doc.catalog.lookup(name("PageLabels"));
  if (!(tree instanceof PDFDict)) return null;
  const ranges: { from: number; label: PDFDict }[] = [];
  const seen = new Set<PDFDict>();
  const read = (node: PDFDict, depth: number) => {
    if (seen.has(node) || depth > MAX_TREE_DEPTH) return;
    seen.add(node);
    const nums = node.lookup(name("Nums"));
    if (nums instanceof PDFArray) {
      for (let i = 0; i + 1 < nums.size() && ranges.length < MAX_LABEL_RANGES; i += 2) {
        const from = nums.lookup(i);
        const label = nums.lookup(i + 1);
        if (from instanceof PDFNumber && label instanceof PDFDict) ranges.push({ from: from.asNumber(), label });
      }
    }
    const kids = node.lookup(name("Kids"));
    if (kids instanceof PDFArray) for (let i = 0; i < kids.size() && ranges.length < MAX_LABEL_RANGES; i++) {
      const kid = kids.lookup(i);
      if (kid instanceof PDFDict) read(kid, depth + 1);
    }
  };
  read(tree, 0);
  if (!ranges.length) return null;
  ranges.sort((a, b) => a.from - b.from);
  const count = doc.getPageCount();
  const labels: string[] = [];
  let r = -1;
  for (let i = 0; i < count; i++) {
    while (r + 1 < ranges.length && ranges[r + 1].from <= i) r++;
    if (r < 0) {
      labels.push(String(i + 1));
      continue;
    }
    const { from, label } = ranges[r];
    const style = label.lookup(name("S"));
    const st = label.lookup(name("St"));
    const n = (st instanceof PDFNumber ? st.asNumber() : 1) + i - from;
    const full = (text(label.lookup(name("P")), MAX_LABEL) ?? "") + (style instanceof PDFName ? numberAs(style.decodeText(), n) : "");
    labels.push(full.length > MAX_LABEL ? `${full.slice(0, MAX_LABEL - 1)}…` : full);
  }
  return labels;
}

/** `n` written in a page label style: D 3, R III, r iii, A C, a c (27 is AA). */
function numberAs(style: string, n: number): string {
  if (n < 1) return String(n);
  if (style === "R" || style === "r") {
    const roman = toRoman(n);
    return style === "r" ? roman.toLowerCase() : roman;
  }
  if ((style === "A" || style === "a") && Math.floor((n - 1) / 26) < MAX_LABEL) {
    const letter = String.fromCharCode(65 + ((n - 1) % 26)).repeat(Math.floor((n - 1) / 26) + 1);
    return style === "a" ? letter.toLowerCase() : letter;
  }
  return String(n);
}

function toRoman(n: number): string {
  if (n >= 4000) return String(n);
  let out = "";
  for (const [value, numeral] of [[1000, "M"], [900, "CM"], [500, "D"], [400, "CD"], [100, "C"], [90, "XC"], [50, "L"], [40, "XL"], [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"]] as const) {
    for (; n >= value; n -= value) out += numeral;
  }
  return out;
}

// ---------- links and annotations ----------

/** A rectangle from an annotation's /Rect, corners in either order. */
function rect(dict: PDFDict): { x: number; y: number; width: number; height: number } | undefined {
  const r = dict.lookup(name("Rect"));
  if (!(r instanceof PDFArray) || r.size() < 4) return undefined;
  const [x1, y1, x2, y2] = [0, 1, 2, 3].map((i) => {
    const v = r.lookup(i);
    return v instanceof PDFNumber ? v.asNumber() : NaN;
  });
  if ([x1, y1, x2, y2].some(Number.isNaN)) return undefined;
  return { x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) };
}

/** Adds a clickable area to a page, going to a web address or another page. Printable, as PDF/A requires of annotations. */
export function addLink(doc: PDFDocument, page: PDFPage, area: { x: number; y: number; width: number; height: number }, to: { url: string } | { target: Target }) {
  const ctx = doc.context;
  const link = ctx.obj({
    Type: "Annot",
    Subtype: "Link",
    Rect: [area.x, area.y, area.x + area.width, area.y + area.height],
    Border: [0, 0, 0],
    F: 4,
    P: page.ref,
  });
  if ("url" in to) link.set(name("A"), ctx.obj({ S: "URI", URI: asciiHex(to.url) }));
  else link.set(name("Dest"), ctx.obj([to.target.ref, ...to.target.view]));
  const ref = ctx.register(link);
  const annots = page.node.lookup(name("Annots"));
  if (annots instanceof PDFArray) annots.push(ref);
  else page.node.set(name("Annots"), ctx.obj([ref]));
}

export interface PageLinks {
  links: ({ x: number; y: number; width: number; height: number } & ({ url: string } | { page: number | null }))[];
  annotations: { type: string; x: number; y: number; width: number; height: number; contents: string | null }[];
}

/**
 * A page's links (to a web address, or to a page of this document: an
 * index, or null when the page isn't in it) and its other annotations
 * (comments, highlights, stamps…). Form fields are listed with the form.
 * Reads at most `budget.left` annotations, counting them off.
 */
export function pageLinks(page: PDFPage, dests: Destinations, pageIndex: Map<PDFRef, number>, budget: { left: number; chars: number; omitted: number }): PageLinks {
  const out: PageLinks = { links: [], annotations: [] };
  const list = page.node.lookup(name("Annots"));
  if (!(list instanceof PDFArray)) return out;
  for (let k = 0; k < list.size(); k++) {
    if (budget.left <= 0 || budget.chars <= 0) {
      budget.omitted += list.size() - k;
      break;
    }
    budget.left--;
    const annot = list.lookup(k);
    if (!(annot instanceof PDFDict)) continue;
    const area = rect(annot);
    const subtype = annot.lookup(name("Subtype"));
    if (!area || !(subtype instanceof PDFName) || subtype === name("Widget") || subtype === name("Popup")) continue;
    if (subtype === name("Link")) {
      const action = annot.lookup(name("A"));
      const uri = action instanceof PDFDict && action.lookup(name("S")) === name("URI") ? text(action.lookup(name("URI")), MAX_URL) : undefined;
      if (uri !== undefined) {
        budget.chars -= uri.length;
        out.links.push({ ...area, url: uri });
      }
      else if (localDest(annot)) {
        const target = dests.of(annot);
        out.links.push({ ...area, page: target ? (pageIndex.get(target.ref) ?? null) : null });
      }
      continue;
    }
    const contents = text(annot.lookup(name("Contents"))) ?? null;
    budget.chars -= contents?.length ?? 0;
    out.annotations.push({ type: subtype.decodeText().slice(0, 64), ...area, contents });
  }
  return out;
}
