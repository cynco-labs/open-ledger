/**
 * Books in a folder: a whole Postgres, run by PGlite inside this process.
 * Only one process may have it open, or the files are ruined, so a lock file
 * beside the folder says who does, and the others wait their turn.
 */
import { closeSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { PGlite } from "@electric-sql/pglite";
import { sqlState } from "./db.ts";

const PATIENCE = 15_000;
/** How long an open folder is kept for the next reader. */
const LINGER = 500;

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Not ours to signal, but there.
    return sqlState(error) === "EPERM";
  }
}

async function lock(path: string): Promise<() => void> {
  const file = `${path}.lock`;
  for (const giveUp = Date.now() + PATIENCE; ; await sleep(50)) {
    try {
      const handle = openSync(file, "wx");
      writeSync(handle, String(process.pid));
      closeSync(handle);
      return () => rmSync(file, { force: true });
    } catch (error) {
      if (sqlState(error) !== "EEXIST") throw error;
    }
    let holder = "";
    try {
      holder = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    // A process that died left it behind. One that is just starting has not signed it yet.
    if (holder !== "" && !running(Number(holder))) rmSync(file, { force: true });
    else if (Date.now() > giveUp) throw new Error(`Another program (process ${holder || "unknown"}) has had ${path} open for a while. Stop it, or delete ${file} if it is gone.`);
  }
}

async function openFolder(path: string): Promise<PGlite> {
  const { PGlite } = await import("@electric-sql/pglite").catch(() => {
    throw new Error("Books in a folder run on PGlite, a Postgres that needs no server. Install it first: npm install @electric-sql/pglite");
  });
  const release = await lock(path);
  try {
    const db = new PGlite(path);
    await db.waitReady;
    const close = db.close.bind(db);
    db.close = () => close().finally(release);
    return db;
  } catch (error) {
    release();
    throw error;
  }
}

/** Reads the folder while it can, and lets go of it between visits, so the books can be written while someone looks. */
export function visitFolder(path: string): { visit<T>(work: (db: PGlite) => Promise<T>): Promise<T>; end(): Promise<void> } {
  let open: Promise<PGlite> | null = null;
  let closing: Promise<void> = Promise.resolve();
  let visitors = 0;
  let timer: NodeJS.Timeout | undefined;
  const end = (): Promise<void> => {
    clearTimeout(timer);
    const was = open;
    open = null;
    if (was) closing = was.then((db) => db.close(), () => {});
    return closing;
  };
  return {
    end,
    async visit(work) {
      clearTimeout(timer);
      visitors++;
      open ??= closing.then(() => openFolder(path));
      try {
        return await work(await open);
      } catch (error) {
        // One that failed to open is not kept.
        await open?.catch(() => (open = null));
        throw error;
      } finally {
        if (--visitors === 0) timer = setTimeout(() => void end(), LINGER);
      }
    },
  };
}
