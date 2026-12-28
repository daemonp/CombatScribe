// Home page shell: public session list plus browser log upload.
// Styles are shared with the report page; inline script/style use the same
// per-response CSP nonce.
import { HOME_BODY } from "./client/home-markup.ts";
import { HOME_CSS } from "./client/home-styles.ts";
import { HOME_SCRIPT } from "./client/home-script.ts";
import { PULLCUT_SOURCE } from "./client/pullcut.ts";
import { REPORT_CSS } from "./client/styles.ts";
import {
  MAX_GZIP_BYTES,
  MAX_GZIP_MIB,
  MAX_RAW_BYTES,
  MAX_RAW_MIB,
  MAX_SESSION_GAP_MS,
} from "./limits.ts";

export function homeHtml(nonce: string): string {
  const pullcut = PULLCUT_SOURCE
    .replace("__MAX_RAW_BYTES__", String(MAX_RAW_BYTES))
    .replace("__MAX_GZIP_BYTES__", String(MAX_GZIP_BYTES));
  const limits = JSON.stringify({
    maxSessionGapMs: MAX_SESSION_GAP_MS,
    maxRawMib: MAX_RAW_MIB,
    maxGzipMib: MAX_GZIP_MIB,
  });
  const script = pullcut + "\n" + HOME_SCRIPT.replace("__LIMITS_JSON__", limits);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<title>CombatScribe Live sessions</title>
<style nonce="${nonce}">${REPORT_CSS}${HOME_CSS}</style>
</head>
<body>${HOME_BODY}<script nonce="${nonce}">${script}</script>
</body>
</html>
`;
}
