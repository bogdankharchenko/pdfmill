// Runs a task on a PDF in a separate Node process with a capped heap, and
// checks what it cost (see list.mjs). Shared by the memory tests: call
// setUpHarness() once at the top of a test file.
import { build } from "esbuild";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeAll, expect } from "vitest";

/**
 * The heap a task gets: pdf-lib, the parsed PDF and everything it builds.
 * A Worker has 128 MB in all; past this the task's process crashes.
 */
const HEAP_MB = 64;
/**
 * How far the process's peak memory may rise during a task: the heap (which
 * V8 lets fill with garbage before it collects) and 32 MB of buffers outside
 * it, where decoded streams live.
 */
const MAX_PEAK_GROWTH = (HEAP_MB + 32) * 1024 * 1024;
/** What one task may leave behind once it's done. */
const MAX_RETAINED = 1024 * 1024;

let dir;
let bundle;

/** Bundles the code under test once, before the file's tests run. */
export function setUpHarness() {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "pdfmill-memory-"));
    const out = join(dir, "entry.mjs");
    await build({ entryPoints: [fileURLToPath(new URL("./entry.ts", import.meta.url))], bundle: true, platform: "node", format: "esm", outfile: out, logLevel: "warning" });
    bundle = pathToFileURL(out).href;
  });
}

/** Does `task` to the PDF in a process with a capped heap: what happened, and what it left behind. */
export function list(bytes, task = "images") {
  const file = join(dir, `${Math.random().toString(36).slice(2)}.pdf`);
  writeFileSync(file, bytes);
  const script = fileURLToPath(new URL("./list.mjs", import.meta.url));
  return new Promise((resolve) => {
    execFile(process.execPath, [`--max-old-space-size=${HEAP_MB}`, "--expose-gc", script, bundle, file, task], (error, stdout) => {
      resolve(error ? { outcome: `crashed: ${error.message.split("\n")[0]}`, retained: 0 } : JSON.parse(stdout));
    });
  });
}

/** Does `task` within the heap, finished or refused, leaving nothing behind. */
export async function expectSmall(bytes, task = "images") {
  const { outcome, peakGrowth, retained } = await list(bytes, task);
  expect(["listed", "refused"]).toContain(outcome);
  expect(peakGrowth).toBeLessThan(MAX_PEAK_GROWTH);
  expect(retained).toBeLessThan(MAX_RETAINED);
}
