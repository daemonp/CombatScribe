// Report page shell. The page's stylesheet, static markup and client script
// live in ./client/*; every dynamic value is inserted with textContent or as
// numeric SVG geometry, never as HTML. The inline style/script are allowed by
// a per-response CSP nonce.
import { REPORT_BODY } from "./client/markup.ts";
import { REPORT_SCRIPT } from "./client/script.ts";
import { REPORT_CSS } from "./client/styles.ts";

export const RETRY_BASE_MS = 2000;
export const RETRY_CAP_MS = 60000;

/// Delay before retrying a pull whose load failed with a network error or 5xx.
/// Attempt 1 waits 2 s, then 4 s, 8 s, 16 s, 32 s, then 60 s for every later try.
export function retryDelayMs(attempt: number): number {
  const n = Math.max(1, Math.floor(Number(attempt) || 1));
  return Math.min(RETRY_CAP_MS, RETRY_BASE_MS * Math.pow(2, n - 1));
}

export function reportHtml(nonce: string): string {
  const retryDelays = JSON.stringify(Array.from({ length: 12 }, (_, i) => retryDelayMs(i + 1)));
  const script = REPORT_SCRIPT.replace("__RETRY_DELAYS__", retryDelays);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<title>Combat report</title>
<style nonce="${nonce}">${REPORT_CSS}</style>
</head>
<body>${REPORT_BODY}<script nonce="${nonce}">${script}</script>
</body>
</html>
`;
}
