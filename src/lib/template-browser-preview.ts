const EMPTY_PREVIEW = `
  <div class="empty-preview">
    <strong>Your email preview will appear here.</strong>
    <span>Paste HTML into the editor to begin.</span>
  </div>
`;

const PREVIEW_CSP =
  "default-src 'none'; base-uri 'none'; form-action 'none'; img-src data: blob: https: http:; style-src 'unsafe-inline' https: http:; font-src data: https: http:";

/** For mail from strangers: nothing is fetched, so the sender learns nothing. */
const PRIVATE_CSP =
  "default-src 'none'; base-uri 'none'; form-action 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:";

/** `received` is for mail that other people sent. */
type PreviewGuards = { received?: boolean; remoteContent?: boolean };

function previewGuards({ received = false, remoteContent = true }: PreviewGuards): string {
  return [
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${remoteContent ? PREVIEW_CSP : PRIVATE_CSP}">`,
    '<meta name="referrer" content="no-referrer">',
    ...(remoteContent ? [] : ['<meta http-equiv="x-dns-prefetch-control" content="off">']),
    ...(received ? ['<base target="_blank">'] : []),
  ].join("");
}

/**
 * Room around received mail, which the message may override, and nothing where
 * a picture was left out.
 */
function mailStyle({ received = false, remoteContent = true }: PreviewGuards): string {
  if (!received) return "";
  const pictures = remoteContent
    ? ""
    : 'img:not([src^="data:" i]) { display: none !important; }';
  return `<style>body { margin: 16px; min-height: 0; } ${pictures}</style>`;
}

const PREVIEW_STYLE = `<style>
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

function wrapFragment(content: string, guards: PreviewGuards): string {
  return `<!doctype html>
<html>
  <head>
    ${previewGuards(guards)}
    ${PREVIEW_STYLE}${mailStyle(guards)}
  </head>
  <body>${content}</body>
</html>`;
}

function injectPreviewGuards(documentHtml: string, options: PreviewGuards): string {
  const guards = previewGuards(options) + mailStyle(options);
  const cursor = skipPrologueTrivia(documentHtml, 0);
  const firstTag = readOpeningTag(documentHtml, cursor);
  if (!firstTag) {
    return wrapFragment(documentHtml, options);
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
  return wrapFragment(documentHtml, options);
}

const UNSAFE_TAG_START_PATTERN = /<(img|meta|source)(?=[\s/>])/iy;
const OPEN_TRACKING_SRC_PATTERN =
  /\/o\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/[A-Za-z0-9_-]{43}\.gif(?:[?#].*)?$/i;

function readTagAttributes(
  tagBody: string,
): Array<{ name: string; unquoted: boolean; value: string }> {
  const attributes: Array<{ name: string; unquoted: boolean; value: string }> = [];
  let i = 0;
  const len = tagBody.length;
  while (i < len) {
    while (i < len && /[\s/]/.test(tagBody[i])) i += 1;
    if (i >= len) break;

    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(tagBody[i])) i += 1;
    const name = tagBody.slice(nameStart, i).toLowerCase();
    if (!name) {
      i += 1;
      continue;
    }

    while (i < len && /\s/.test(tagBody[i])) i += 1;
    if (i >= len || tagBody[i] !== "=") {
      attributes.push({ name, unquoted: true, value: "" });
      continue;
    }
    i += 1;
    while (i < len && /\s/.test(tagBody[i])) i += 1;
    if (i >= len) {
      attributes.push({ name, unquoted: true, value: "" });
      break;
    }

    const ch = tagBody[i];
    if (ch === '"' || ch === "'") {
      const valueStart = i + 1;
      const close = tagBody.indexOf(ch, valueStart);
      if (close === -1) {
        attributes.push({ name, unquoted: false, value: tagBody.slice(valueStart) });
        break;
      }
      attributes.push({ name, unquoted: false, value: tagBody.slice(valueStart, close) });
      i = close + 1;
    } else {
      const valueStart = i;
      while (i < len && !/\s/.test(tagBody[i])) i += 1;
      let value = tagBody.slice(valueStart, i);
      if (i === len && value.endsWith("/")) {
        value = value.slice(0, -1);
      }
      attributes.push({ name, unquoted: true, value });
    }
  }
  return attributes;
}

const NAMED_PREVIEW_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  colon: ":",
  equals: "=",
  hyphen: "-",
  lowbar: "_",
  num: "#",
  period: ".",
  quest: "?",
  sol: "/",
  tab: "\t",
  newline: "\n",
};

function decodePreviewAttributeEntities(value: string): string {
  if (!value.includes("&")) return value;
  return value.replace(
    /&(?:#([0-9]+);?|#x([0-9a-f]+);?|([a-z]+);)/gi,
    (match, dec?: string, hex?: string, named?: string) => {
      if (dec !== undefined || hex !== undefined) {
        const digits = (dec ?? hex ?? "").replace(/^0+/, "") || "0";
        if (digits.length > (dec !== undefined ? 7 : 6)) {
          return match;
        }
        const codePoint = Number.parseInt(digits, dec !== undefined ? 10 : 16);
        if (
          Number.isInteger(codePoint) &&
          codePoint >= 0 &&
          codePoint <= 0x10ffff
        ) {
          return String.fromCodePoint(codePoint);
        }
        return match;
      }
      if (named !== undefined) {
        const key = named.toLowerCase();
        if (Object.hasOwn(NAMED_PREVIEW_ENTITIES, key)) {
          return NAMED_PREVIEW_ENTITIES[key];
        }
      }
      return match;
    },
  );
}

function containsOpenTrackingSrcset(value: string): boolean {
  const decoded = decodePreviewAttributeEntities(value).replace(/[\t\r\n]/g, " ");
  for (const candidate of decoded.split(",")) {
    const url = candidate.trim().split(/\s+/, 1)[0] ?? "";
    if (OPEN_TRACKING_SRC_PATTERN.test(url)) return true;
  }
  return false;
}

function shouldStripPreviewTag(tagName: string, tagBody: string): boolean {
  const attributes = readTagAttributes(tagBody);
  if (tagName === "meta") {
    return attributes.some(
      (attr) =>
        attr.name === "http-equiv" &&
        decodePreviewAttributeEntities(attr.value).trim().toLowerCase() ===
          "refresh",
    );
  }
  if (tagName === "img" || tagName === "source") {
    return attributes.some((attr) => {
      if (attr.name === "src") {
        const decodedUrl = decodePreviewAttributeEntities(attr.value)
          .replace(/[\t\r\n]/g, "")
          .trim();
        return OPEN_TRACKING_SRC_PATTERN.test(decodedUrl);
      }
      if (attr.name === "srcset") {
        return containsOpenTrackingSrcset(attr.value);
      }
      return false;
    });
  }
  return false;
}

const COMMENT_END_PATTERN = /(?<=<!--)-?>|--!?>/g;

/**
 * Strip PaperBoy open-tracking pixels and `<meta http-equiv="refresh">` tags
 * in strict O(n) time without catastrophic regex backtracking on unclosed tags.
 */
function stripUnsafePreviewTags(html: string): string {
  let parts: string[] | null = null;
  let lastKeep = 0;
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;
    if (html.startsWith("<!--", lt)) {
      // Browsers also end a comment at `<!-->`, `<!--->`, and `--!>`.
      COMMENT_END_PATTERN.lastIndex = lt + 4;
      if (!COMMENT_END_PATTERN.test(html)) break;
      i = COMMENT_END_PATTERN.lastIndex;
      continue;
    }
    UNSAFE_TAG_START_PATTERN.lastIndex = lt;
    const match = UNSAFE_TAG_START_PATTERN.exec(html);
    if (!match) {
      OPENING_TAG_PATTERN.lastIndex = lt;
      const otherTag = OPENING_TAG_PATTERN.exec(html);
      if (otherTag) {
        const otherEnd = findTagEnd(html, lt + 1 + otherTag[1].length);
        if (otherEnd === -1) break;
        i = otherEnd;
        continue;
      }
      i = lt + 1;
      continue;
    }
    const tagName = match[1].toLowerCase();
    const bodyStart = lt + 1 + tagName.length;
    const tagEnd = findTagEnd(html, bodyStart);
    if (tagEnd === -1) {
      // No closing '>' exists in the rest of the document.
      break;
    }
    const tagBody = html.slice(bodyStart, tagEnd - 1);
    if (shouldStripPreviewTag(tagName, tagBody)) {
      parts ??= [];
      if (lt > lastKeep) parts.push(html.slice(lastKeep, lt));
      lastKeep = tagEnd;
    }
    i = tagEnd;
  }
  if (!parts) return html;
  if (lastKeep < html.length) parts.push(html.slice(lastKeep));
  return parts.join("");
}

/** Whether an email refers to pictures, styles, or fonts kept on the internet. */
export function hasRemoteContent(html: string): boolean {
  return /(?:\b(?:src|srcset|background|poster)\s*=|\burl\(|@import|<link\b[^>]*\bhref\s*=)\s*(?:["']|&(?:quot|apos|#0*3[49]|#x0*2[27]);)?\s*(?:https?:)?\/\//i.test(
    html,
  );
}

export function templateBrowserPreviewDocument(
  html: string,
  options: PreviewGuards & { showEmptyState?: boolean } = {},
): string {
  const sanitized = stripUnsafePreviewTags(html);
  const content = sanitized.trim() || (options.showEmptyState ? EMPTY_PREVIEW : "");
  if (!content) {
    return wrapFragment("", options);
  }
  if (isCompleteHtmlDocument(content)) {
    // A stranger can write a document whose head is not where it seems to be, so
    // the policy comes before all of it. A browser reads the rest as if that head
    // had been its own, with its styles, and the attributes of its <html> and <body>.
    if (options.received) {
      return `<!doctype html><html><head>${previewGuards(options)}${mailStyle(options)}</head>${content}`;
    }
    return injectPreviewGuards(content, options);
  }
  return wrapFragment(content, options);
}
