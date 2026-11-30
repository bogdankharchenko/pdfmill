// Run as `node --max-old-space-size=<MB> --expose-gc list.mjs <bundle URL> <pdf file>`:
// lists the PDF's pictures in a process whose heap is capped, and prints
// whether it finished and how much it left behind.
import { readFileSync } from "node:fs";
import { getHeapStatistics } from "node:v8";

const [bundle, file] = process.argv.slice(2);
const { inventory, PDFDocument } = await import(bundle);
const doc = await PDFDocument.load(readFileSync(file));
const pages = doc.getPages().map((_, i) => i);
const used = () => {
  globalThis.gc();
  globalThis.gc();
  return getHeapStatistics().used_heap_size;
};
const before = used();
let outcome = "listed";
try {
  inventory(doc, pages);
} catch (e) {
  outcome = e?.status === 422 ? "refused" : `failed: ${e?.message}`;
}
console.log(JSON.stringify({ outcome, retained: used() - before }));
