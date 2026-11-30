// Run as `node --max-old-space-size=<MB> --expose-gc list.mjs <bundle URL> <pdf file> [task]`:
// does `task` to the PDF in a process whose heap is capped, and prints
// whether it finished, how far its peak memory rose (buffers outside the
// heap included) and how much it left behind. Tasks: "images" (list its
// pictures, the default), "info" (what /pdf/info reports) and "copy" (copy
// every page into a new document and read the bookmarks, as merge does).
import { readFileSync } from "node:fs";
import { getHeapStatistics } from "node:v8";

const [bundle, file, task = "images"] = process.argv.slice(2);
const { inventory, documentInfo, copyPagesKeepingLinks, readBookmarks, PDFDocument } = await import(bundle);
const doc = await PDFDocument.load(readFileSync(file));
const pages = doc.getPages().map((_, i) => i);
// Each task normalizes each page's entries in the document itself; do that first, so it isn't counted as left behind.
for (const page of doc.getPages()) page.node.normalize();
/** The heap in use once garbage is collected and swept (sweeping runs alongside, so wait for it). */
const used = async () => {
  for (let i = 0; i < 3; i++) {
    globalThis.gc();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return getHeapStatistics().used_heap_size;
};
const before = await used();
const peakBefore = process.resourceUsage().maxRSS * 1024;
let outcome = "listed";
try {
  if (task === "images") inventory(doc, pages);
  else if (task === "info") documentInfo(doc);
  else if (task === "copy") {
    await copyPagesKeepingLinks(await PDFDocument.create(), doc, pages);
    readBookmarks(doc);
  }
  else throw new Error(`unknown task ${task}`);
} catch (e) {
  outcome = e?.status === 422 ? "refused" : `failed: ${e?.message}`;
}
const peakGrowth = process.resourceUsage().maxRSS * 1024 - peakBefore;
console.log(JSON.stringify({ outcome, peakGrowth, retained: (await used()) - before }));
