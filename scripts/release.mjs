#!/usr/bin/env node
// Releases pdfmill: bumps the version, checks everything CI checks, commits,
// tags, pushes, deploys the Worker and calls it to see the release is live.
//
//   npm run release -- 0.6.0 "what changed, in one line" ["a longer body"]
//
// Stops at the first step that fails. Nothing is committed until every check
// passes; a failed check puts the version files back. Set PDFMILL_KEY (the
// Worker's API_KEY) to also list the pictures of a small PDF on the live Worker.

import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { PDFDocument } from "@cantoo/pdf-lib";

const [version, summary, body] = process.argv.slice(2);
const VERSION_FILES = ["package.json", "package-lock.json", "openapi.json"];

function fail(message) {
  console.error(`\nrelease: ${message}`);
  process.exit(1);
}

/** Runs a command with its output shown; false when it fails. */
function run(cmd, args) {
  console.log(`\n$ ${[cmd, ...args].join(" ")}`);
  return spawnSync(cmd, args, { stdio: "inherit" }).status === 0;
}

/** Runs a command quietly and returns its output, or fails the release with it. */
function read(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: "utf8" });
  if (res.status !== 0) fail(`${[cmd, ...args].join(" ")} failed:\n${res.stdout}${res.stderr}`);
  return res.stdout.trim();
}

const newer = (a, b) => {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

// 1. Before touching anything: a valid, newer version, on an up-to-date main
//    with nothing uncommitted, and a Wrangler login to deploy with.
if (!/^\d+\.\d+\.\d+$/.test(version ?? "") || !summary) fail('usage: npm run release -- <x.y.z> "<one-line summary>" ["<body>"]');
const current = JSON.parse(readFileSync("package.json", "utf8")).version;
if (!newer(version, current)) fail(`${version} is not newer than ${current}`);
if (read("git", ["rev-parse", "--abbrev-ref", "HEAD"]) !== "main") fail("release from main");
if (read("git", ["status", "--porcelain"])) fail("commit or stash your changes first");
read("git", ["fetch", "--quiet", "origin", "main", "--tags"]);
if (read("git", ["rev-parse", "HEAD"]) !== read("git", ["rev-parse", "origin/main"])) fail("main is not the same as origin/main; pull or push first");
if (read("git", ["tag", "--list", `v${version}`])) fail(`tag v${version} already exists`);
if (!read("npx", ["wrangler", "whoami"]).includes("You are logged in")) fail("not logged in to Cloudflare; run `npx wrangler login`");

// 2. The version, everywhere it appears, then every check CI runs.
read("npm", ["version", version, "--no-git-tag-version"]);
const checks = [
  ["npm", ["run", "openapi"]], // writes the new version into openapi.json, and checks it
  ["npm", ["run", "typecheck"]],
  ["npm", ["test"]],
  ["npm", ["run", "test:memory"]],
  ["npm", ["run", "lint:openapi"]],
  ["npx", ["wrangler", "deploy", "--dry-run", "--outdir", "dist"]],
];
for (const [cmd, args] of checks) {
  if (!run(cmd, args)) {
    execFileSync("git", ["checkout", "--", ...VERSION_FILES]);
    fail(`${[cmd, ...args].join(" ")} failed; the version files are back at ${current}`);
  }
}

// 3. Commit, tag and push.
read("git", ["add", ...VERSION_FILES]);
read("git", ["commit", "--quiet", "-m", `${version}: ${summary}`, ...(body ? ["-m", body] : [])]);
read("git", ["tag", "-a", `v${version}`, "-m", `v${version}: ${summary}`]);
if (!run("git", ["push", "origin", "main", `v${version}`])) fail(`push failed; v${version} is committed and tagged locally, so push it and deploy by hand`);

// 4. Deploy, then see the release live.
const deploy = spawnSync("npx", ["wrangler", "deploy"], { encoding: "utf8" });
process.stdout.write(deploy.stdout);
if (deploy.status !== 0) fail(`deploy failed:\n${deploy.stderr}\nv${version} is pushed; run \`npx wrangler deploy\` once it's fixed`);
const url = deploy.stdout.match(/https:\/\/\S+\.workers\.dev/)?.[0] ?? process.env.PDFMILL_URL;
if (!url) fail("deployed, but found no Worker URL to check; set PDFMILL_URL");

let live;
for (let i = 0; i < 30 && live !== version; i++) {
  if (i) await new Promise((resolve) => setTimeout(resolve, 2000));
  live = await fetch(`${url}/openapi.json?release=${Date.now()}`).then((r) => (r.ok ? r.json() : {})).then((spec) => spec.info?.version, () => undefined);
}
if (live !== version) fail(`deployed, but ${url} still reports ${live ?? "nothing"} after a minute`);
console.log(`\n${url} reports ${version}`);

const key = process.env.PDFMILL_KEY;
if (!key) {
  console.log("PDFMILL_KEY not set: skipped listing a PDF on the live Worker");
} else {
  const doc = await PDFDocument.create();
  const photo = await doc.embedJpg(readFileSync("test/fixtures/photo.jpg"));
  doc.addPage([612, 792]).drawImage(photo, { x: 50, y: 300, width: 320, height: 240 });
  const res = await fetch(`${url}/pdf/images`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ source: { base64: Buffer.from(await doc.save()).toString("base64") } }),
  });
  const reply = await res.json().catch(() => ({}));
  const images = reply.images ?? [];
  if (!res.ok || images.length !== 1 || !images[0].available) fail(`the live Worker did not list the test photo (HTTP ${res.status}): ${JSON.stringify(reply).slice(0, 300)}`);
  console.log("listed a test photo on the live Worker");
}
console.log(`\nreleased ${version}`);
