import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

// Bun and Node accept fetch options that workerd rejects, so code that works in
// every test can throw on each call in production.
test("outbound fetches only use redirect modes the Workers runtime accepts", { timeout: 60_000 }, async () => {
  for (const directory of ["../src/", "../worker/", "../packages/sdk/src/"]) {
    const root = new URL(directory, import.meta.url);
    const files = (await readdir(root, { recursive: true })).map(String);
    for (const file of files.filter((name) => /\.tsx?$/.test(name))) {
      const source = await readFile(new URL(file, root), "utf8");
      assert.doesNotMatch(
        source,
        /redirect:\s*["']error["']/,
        `${directory}${file}: workerd throws on redirect: "error"; use "manual" and reject non-2xx`,
      );
    }
  }
});
