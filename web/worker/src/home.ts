// Home page shell: static markup plus hashed external script/style assets.
import { HOME_BODY } from "./client/home-markup.ts";
import { HOME_CSS_PATH, HOME_JS_PATH } from "./parser-assets.ts";

export function homeHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="stylesheet" href="${HOME_CSS_PATH}">
<title>CombatScribe Live sessions</title>
</head>
<body>${HOME_BODY}<script src="${HOME_JS_PATH}" defer></script>
</body>
</html>
`;
}
