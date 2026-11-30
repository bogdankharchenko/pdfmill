// Run as `node --max-old-space-size=<MB> --expose-gc list.mjs <bundle URL> <pdf file>`:
// lists the PDF's pictures in a process whose heap is capped, and prints
// whether it finished, how far its peak memory rose (buffers outside the
// heap included) and how much it left behind.
import { readFileSync } from "node:fs";
import { getHeapStatistics } from "node:v8";

const [bundle, file] = process.argv.slice(2);
const { inventory, PDFDocument } = await import(bundle);
const doc = await PDFDocument.load(readFileSync(file));
const pages = doc.getPages().map((_, i) => i);
// Listing normalizes each page's entries in the document itself; do that first, so it isn't counted as left behind.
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
  inventory(doc, pages);
} catch (e) {
  outcome = e?.status === 422 ? "refused" : `failed: ${e?.message}`;
}
const peakGrowth = process.resourceUsage().maxRSS * 1024 - peakBefore;
console.log(JSON.stringify({ outcome, peakGrowth, retained: (await used()) - before }));
