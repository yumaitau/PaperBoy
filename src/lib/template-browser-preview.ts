const EMPTY_PREVIEW = `
  <div class="empty-preview">
    <strong>Your email preview will appear here.</strong>
    <span>Paste HTML into the editor to begin.</span>
  </div>
`;

const PREVIEW_CSP =
  "default-src 'none'; base-uri 'none'; form-action 'none'; img-src data: blob: https: http:; style-src 'unsafe-inline' https: http:; font-src data: https: http:";

const PREVIEW_HEAD = `<meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}">
    <meta name="referrer" content="no-referrer">
    <style>
      html { color-scheme: light; }
      body { margin: 0; min-height: 100vh; }
      .empty-preview {
        align-items: center;
        box-sizing: border-box;
        color: #66706b;
        display: flex;
        flex-direction: column;
        font: 14px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
        justify-content: center;
        min-height: 260px;
        padding: 32px;
        text-align: center;
      }
      .empty-preview strong { color: #1d2928; }
    </style>`;

function findTagEnd(html: string, start: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i + 1;
    }
  }
  return -1;
}

function skipPrologueTrivia(html: string, start: number): number {
  let i = start;
  while (i < html.length) {
    while (i < html.length && /\s/.test(html[i])) i += 1;
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      if (end === -1) return html.length;
      i = end + 3;
      continue;
    }
    if (html.startsWith("<!", i) || html.startsWith("<?", i)) {
      const end = findTagEnd(html, i + 2);
      if (end === -1) return html.length;
      i = end;
      continue;
    }
    break;
  }
  return i;
}

const OPENING_TAG_PATTERN = /<([a-z][a-z0-9:-]*)(?=[\s/>])/iy;

function readOpeningTag(
  html: string,
  start: number,
): { end: number; name: string } | null {
  if (html[start] !== "<") return null;
  OPENING_TAG_PATTERN.lastIndex = start;
  const match = OPENING_TAG_PATTERN.exec(html);
  if (!match) return null;
  const end = findTagEnd(html, start + 1 + match[1].length);
  if (end === -1) return null;
  return { end, name: match[1].toLowerCase() };
}

function isCompleteHtmlDocument(html: string): boolean {
  const start = skipPrologueTrivia(html, 0);
  return (
    /^\s*<(!doctype\s+html\b|html[\s>])/i.test(html) ||
    /^<html[\s>]/i.test(html.slice(start))
  );
}

function wrapFragment(content: string): string {
  return `<!doctype html>
<html>
  <head>
    ${PREVIEW_HEAD}
  </head>
  <body>${content}</body>
</html>`;
}

function injectPreviewGuards(documentHtml: string): string {
  const guards = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}"><meta name="referrer" content="no-referrer">`;
  const cursor = skipPrologueTrivia(documentHtml, 0);
  const firstTag = readOpeningTag(documentHtml, cursor);
  if (!firstTag) {
    return wrapFragment(documentHtml);
  }
  if (firstTag.name === "head") {
    return (
      documentHtml.slice(0, firstTag.end) +
      guards +
      documentHtml.slice(firstTag.end)
    );
  }
  if (firstTag.name === "html") {
    const afterHtml = skipPrologueTrivia(documentHtml, firstTag.end);
    const secondTag = readOpeningTag(documentHtml, afterHtml);
    if (secondTag?.name === "head") {
      return (
        documentHtml.slice(0, secondTag.end) +
        guards +
        documentHtml.slice(secondTag.end)
      );
    }
    return (
      documentHtml.slice(0, firstTag.end) +
      `<head>${guards}</head>` +
      documentHtml.slice(firstTag.end)
    );
  }
  return wrapFragment(documentHtml);
}

const OPEN_TRACKING_PATH =
  "\\/o\\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\/[A-Za-z0-9_-]{43}\\.gif";
const OPEN_TRACKING_PIXEL_PATTERN = new RegExp(
  `<img\\b(?:"[^"]*"|'[^']*'|[^>"'])*\\bsrc\\s*=\\s*(?:"[^"]*${OPEN_TRACKING_PATH}\\s*"|'[^']*${OPEN_TRACKING_PATH}\\s*'|[^\\s"'>]*${OPEN_TRACKING_PATH}(?=[\\s/>]))(?:"[^"]*"|'[^']*'|[^>"'])*>`,
  "gi",
);

const META_REFRESH_PATTERN =
  /<meta\b(?:"[^"]*"|'[^']*'|[^>"'])*\bhttp-equiv\s*=\s*(?:"\s*refresh\s*"|'\s*refresh\s*'|refresh(?=[\s/>]))(?:"[^"]*"|'[^']*'|[^>"'])*>/gi;

export function templateBrowserPreviewDocument(
  html: string,
  options: { showEmptyState?: boolean } = {},
): string {
  const sanitized = html
    .replace(OPEN_TRACKING_PIXEL_PATTERN, "")
    .replace(META_REFRESH_PATTERN, "");
  const content = sanitized.trim() || (options.showEmptyState ? EMPTY_PREVIEW : "");
  if (!content) {
    return wrapFragment("");
  }
  if (isCompleteHtmlDocument(content)) {
    return injectPreviewGuards(content);
  }
  return wrapFragment(content);
}
