// Starts wrangler dev with worker/wrangler.jsonc, creating it from
// wrangler.example.jsonc on first run so a clean clone can run `npm run dev`.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const workerDir = path.resolve(here, "..");
const configPath = path.join(workerDir, "wrangler.jsonc");
const examplePath = path.join(workerDir, "wrangler.example.jsonc");

if (!fs.existsSync(configPath)) {
  fs.copyFileSync(examplePath, configPath);
  console.error("created worker/wrangler.jsonc from wrangler.example.jsonc");
  console.error("edit it before deploying to your own Cloudflare account");
}

const bin = path.join(workerDir, "node_modules", ".bin", "wrangler");
const child = spawn(bin, ["dev", ...process.argv.slice(2)], {
  cwd: workerDir,
  stdio: "inherit",
});
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
child.on("error", (err) => {
  console.error(`failed to start wrangler: ${err.message}`);
  process.exit(1);
});
