import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../src/", import.meta.url);

test("wide tables scroll inside a named, focusable region", { timeout: 60_000 }, async () => {
  const files = (await readdir(root, { recursive: true })).map(String);
  for (const file of files.filter((name) => name.endsWith(".tsx"))) {
    const source = await readFile(new URL(file, root), "utf8");
    if (file.endsWith("table-scroll.tsx")) {
      assert.match(source, /role="region" tabIndex=\{0\}/);
      continue;
    }
    assert.doesNotMatch(source, /className="table-scroll"/, `${file}: use <TableScroll label>`);
  }
});
