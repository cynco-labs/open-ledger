import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inspect } from "../src/init.ts";

function project(t: { after(fn: () => void): void }, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "ledger-init-"));
  t.after(() => rmSync(root, { recursive: true }));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

test("init reads the project it is in", (t) => {
  const root = project(t, {
    "pnpm-lock.yaml": "",
    "apps/web/package.json": JSON.stringify({ dependencies: { pg: "8", "drizzle-orm": "1" }, devDependencies: { typescript: "7" } }),
    "apps/web/src/index.ts": "",
  });
  const { manager, file, drizzle, missing, missingDev } = inspect(join(root, "apps/web"));
  assert.equal(manager.name, "pnpm");
  assert.deepEqual({ file, drizzle, missing, missingDev }, { file: join("src", "ledger.ts"), drizzle: true, missing: ["@cynco/ledger"], missingDev: ["@types/node", "@types/pg"] });
});

test("init gives a JavaScript project a file it can load", (t) => {
  assert.equal(inspect(project(t, { "package.json": "{}", ".git/HEAD": "" })).file, "ledger.mjs");
  assert.equal(inspect(project(t, { "package.json": `{"type":"module"}`, ".git/HEAD": "" })).file, "ledger.js");
  assert.throws(() => inspect(project(t, {})), /no package\.json/);
});
