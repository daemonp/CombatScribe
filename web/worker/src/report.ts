// Report page shell: static markup plus hashed external script/style assets.
import { REPORT_BODY } from "./client/markup.ts";
import {
  HOME_CSS_PATH,
  HOME_JS_PATH,
  PARSER_VERSION,
  PARSER_WASM_PATH,
  PARSER_WORKER_PATH,
  REPORT_CSS_PATH,
  REPORT_JS_PATH,
} from "./parser-assets.ts";
import { RETRY_BASE_MS, RETRY_CAP_MS, retryDelayMs } from "./retry.ts";

export { RETRY_BASE_MS, RETRY_CAP_MS, retryDelayMs };
export { PARSER_VERSION, PARSER_WASM_PATH, PARSER_WORKER_PATH, REPORT_CSS_PATH, REPORT_JS_PATH, HOME_CSS_PATH, HOME_JS_PATH };

export function reportHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="stylesheet" href="${REPORT_CSS_PATH}">
<title>Combat report</title>
</head>
<body>${REPORT_BODY}<script src="${REPORT_JS_PATH}" defer></script>
</body>
</html>
`;
}
