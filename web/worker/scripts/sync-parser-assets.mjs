// Copies/builds hashed Workers static assets (parser wasm, parser worker, and
// the report/home page scripts and styles), rewrites public/_headers, and
// writes src/parser-assets.ts with the URLs/version used by the Worker/HTML.
// Run after building parser/out/scribe_parser.wasm or editing client/browser files.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const workerDir = path.resolve(here, "..");
const repoDir = path.resolve(workerDir, "..");
const wasmSource = path.join(repoDir, "parser", "out", "scribe_parser.wasm");
const workerSource = path.join(workerDir, "src", "browser", "parser-worker.js");
const publicDir = path.join(workerDir, "public");
const assetsDir = path.join(publicDir, "assets");
const generatedPath = path.join(workerDir, "src", "parser-assets.ts");

const importTs = (rel) => import(pathToFileURL(path.join(workerDir, rel)).href);

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

const limits = await importTs("src/limits.ts");
const { PARSER_RUNTIME_SCRIPT } = await importTs("src/browser/parser-runtime.ts");
const { REPORT_SCRIPT } = await importTs("src/client/script.ts");
const { REPORT_CSS } = await importTs("src/client/styles.ts");
const { HOME_SCRIPT } = await importTs("src/client/home-script.ts");
const { HOME_CSS } = await importTs("src/client/home-styles.ts");
const { PULLCUT_SOURCE } = await importTs("src/client/pullcut.ts");
const { retryDelayMs } = await importTs("src/retry.ts");

const wasmBytes = fs.readFileSync(wasmSource);
const workerBytes = fs.readFileSync(workerSource);
const wasmHash = sha256(wasmBytes);
const workerHash = sha256(workerBytes);
const wasmName = `scribe_parser.${wasmHash.slice(0, 16)}.wasm`;
const workerName = `parse_worker.${workerHash.slice(0, 16)}.js`;
const wasmPath = `/assets/${wasmName}`;
const workerPath = `/assets/${workerName}`;
const parserVersion = `scribe-${wasmHash.slice(0, 12)}-${workerHash.slice(0, 8)}`;

const retryDelays = JSON.stringify(Array.from({ length: 12 }, (_, i) => retryDelayMs(i + 1)));
const runtime = PARSER_RUNTIME_SCRIPT
  .replace("__PARSER_WASM_URL__", JSON.stringify(wasmPath))
  .replace("__PARSER_WORKER_URL__", JSON.stringify(workerPath))
  .replace("__PARSER_VERSION__", JSON.stringify(parserVersion))
  .replace("__MAX_RAW_BYTES__", String(limits.MAX_RAW_BYTES))
  .replace("__MAX_GZIP_BYTES__", String(limits.MAX_GZIP_BYTES))
  .replace("__PARSER_CACHE_LIMIT_BYTES__", String(limits.PARSER_CACHE_LIMIT_BYTES));
const reportScript = REPORT_SCRIPT.replace("__RETRY_DELAYS__", retryDelays);
const reportJs = runtime + "\n" + reportScript + "\n";
const reportCss = REPORT_CSS + "\n";
const pullcut = PULLCUT_SOURCE
  .replace("__MAX_RAW_BYTES__", String(limits.MAX_RAW_BYTES))
  .replace("__MAX_GZIP_BYTES__", String(limits.MAX_GZIP_BYTES));
const homeLimits = JSON.stringify({
  maxSessionGapMs: limits.MAX_SESSION_GAP_MS,
  maxRawMib: limits.MAX_RAW_MIB,
  maxGzipMib: limits.MAX_GZIP_MIB,
  parserWorkerUrl: workerPath,
  parserWasmUrl: wasmPath,
});
const homeJs = pullcut + "\n" + HOME_SCRIPT.replace("__LIMITS_JSON__", homeLimits) + "\n";
const homeCss = REPORT_CSS + HOME_CSS + "\n";

const reportJsBytes = Buffer.from(reportJs, "utf8");
const reportCssBytes = Buffer.from(reportCss, "utf8");
const homeJsBytes = Buffer.from(homeJs, "utf8");
const homeCssBytes = Buffer.from(homeCss, "utf8");
const reportJsName = `report.${sha256(reportJsBytes).slice(0, 16)}.js`;
const reportCssName = `report.${sha256(reportCssBytes).slice(0, 16)}.css`;
const homeJsName = `home.${sha256(homeJsBytes).slice(0, 16)}.js`;
const homeCssName = `home.${sha256(homeCssBytes).slice(0, 16)}.css`;
const reportJsPath = `/assets/${reportJsName}`;
const reportCssPath = `/assets/${reportCssName}`;
const homeJsPath = `/assets/${homeJsName}`;
const homeCssPath = `/assets/${homeCssName}`;

const ownAssetRe = /^(scribe_parser|parse_worker|report|home)\.[0-9a-f]+\.(wasm|js|css)$/;
fs.mkdirSync(assetsDir, { recursive: true });
for (const name of fs.readdirSync(assetsDir)) {
  if (ownAssetRe.test(name)) fs.rmSync(path.join(assetsDir, name));
}
fs.writeFileSync(path.join(assetsDir, wasmName), wasmBytes);
fs.writeFileSync(path.join(assetsDir, workerName), workerBytes);
fs.writeFileSync(path.join(assetsDir, reportJsName), reportJsBytes);
fs.writeFileSync(path.join(assetsDir, reportCssName), reportCssBytes);
fs.writeFileSync(path.join(assetsDir, homeJsName), homeJsBytes);
fs.writeFileSync(path.join(assetsDir, homeCssName), homeCssBytes);
fs.writeFileSync(
  path.join(publicDir, "_headers"),
  [
    "/assets/scribe_parser.*.wasm",
    "  Cache-Control: public, max-age=31536000, immutable",
    "  Content-Type: application/wasm",
    "  X-Content-Type-Options: nosniff",
    "/assets/parse_worker.*.js",
    "  Cache-Control: public, max-age=31536000, immutable",
    "  Content-Type: text/javascript; charset=utf-8",
    "  X-Content-Type-Options: nosniff",
    "/assets/report.*.js",
    "  Cache-Control: public, max-age=31536000, immutable",
    "  Content-Type: text/javascript; charset=utf-8",
    "  X-Content-Type-Options: nosniff",
    "/assets/report.*.css",
    "  Cache-Control: public, max-age=31536000, immutable",
    "  Content-Type: text/css; charset=utf-8",
    "  X-Content-Type-Options: nosniff",
    "/assets/home.*.js",
    "  Cache-Control: public, max-age=31536000, immutable",
    "  Content-Type: text/javascript; charset=utf-8",
    "  X-Content-Type-Options: nosniff",
    "/assets/home.*.css",
    "  Cache-Control: public, max-age=31536000, immutable",
    "  Content-Type: text/css; charset=utf-8",
    "  X-Content-Type-Options: nosniff",
    "/assets/gear-*.json",
    "  Cache-Control: public, max-age=31536000, immutable",
    "  Content-Type: application/json; charset=utf-8",
    "  X-Content-Type-Options: nosniff",
    "/gear-lookup.json",
    "  Cache-Control: no-store",
    "  Content-Type: application/json; charset=utf-8",
    "  X-Content-Type-Options: nosniff",
    "",
  ].join("\n"),
);
fs.writeFileSync(
  generatedPath,
  `// Generated by scripts/sync-parser-assets.mjs. Do not edit by hand.\n` +
    `export const PARSER_VERSION = ${JSON.stringify(parserVersion)};\n` +
    `export const PARSER_WASM_PATH = ${JSON.stringify(wasmPath)};\n` +
    `export const PARSER_WORKER_PATH = ${JSON.stringify(workerPath)};\n` +
    `export const REPORT_JS_PATH = ${JSON.stringify(reportJsPath)};\n` +
    `export const REPORT_CSS_PATH = ${JSON.stringify(reportCssPath)};\n` +
    `export const HOME_JS_PATH = ${JSON.stringify(homeJsPath)};\n` +
    `export const HOME_CSS_PATH = ${JSON.stringify(homeCssPath)};\n`,
);
console.log(
  `synced hashed assets: ${wasmName} (${wasmBytes.length} B), ${workerName} (${workerBytes.length} B), ` +
    `${reportJsName} (${reportJsBytes.length} B), ${reportCssName} (${reportCssBytes.length} B), ` +
    `${homeJsName} (${homeJsBytes.length} B), ${homeCssName} (${homeCssBytes.length} B), version ${parserVersion}`,
);
