// Rebuild the archive from local exports, then optionally enrich it from public sources.
// Pass --no-enrich after any build flags to skip enrichment, or --enrich <flags...> to
// separate enrichment flags from build flags.

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

export function parseArgs(argv = process.argv.slice(2)) {
  const args = { doEnrich: true, buildArgs: [], enrichArgs: [] };
  let target = args.buildArgs;
  for (const value of argv) {
    if (value === "--no-enrich") args.doEnrich = false;
    else if (value === "--enrich") target = args.enrichArgs;
    else target.push(value);
  }
  return args;
}

function run(label, script, args) {
  console.log(`\n==> ${label}: node ${script} ${args.join(" ")}`.trimEnd());
  const result = spawnSync(process.execPath, [resolve(ROOT, "scripts", script), ...args], {
    cwd: ROOT,
    stdio: "inherit",
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function main() {
  const args = parseArgs();
  run("build archive", "build-archive.mjs", args.buildArgs);
  if (args.doEnrich) run("enrich archive", "enrich-archives.mjs", args.enrichArgs);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
