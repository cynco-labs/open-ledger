import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Db } from "../db.ts";
import { respond } from "./pages.ts";

/** Runs `work` against one unchanging, read-only view of the database. */
export type Snapshot = <T>(work: (db: Db) => Promise<T>) => Promise<T>;

const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

/**
 * Serves the studio to this computer only. The Host check stops a web page
 * you happen to visit from reading your books through a DNS trick.
 */
export async function startStudio(snapshot: Snapshot, port: number): Promise<{ url: string; server: Server }> {
  const server = createServer(async (request, response) => {
    const { port: actual } = address(server);
    const host = request.headers.host ?? "";
    if (host !== `localhost:${actual}` && host !== `127.0.0.1:${actual}`) {
      response.writeHead(403).end();
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { allow: "GET, HEAD" }).end();
      return;
    }
    try {
      const result = await snapshot((db) => respond(db, new URL(`http://${host}${request.url ?? "/"}`)));
      if (result.status === 302) response.writeHead(302, { location: result.location }).end();
      else response.writeHead(result.status, HEADERS).end(request.method === "HEAD" ? undefined : result.body);
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
      response.writeHead(500, { "content-type": "text/plain; charset=utf-8" }).end("The studio could not read the books. The terminal says why.");
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return { url: `http://localhost:${address(server).port}`, server };
}

function address(server: Server): AddressInfo {
  const found = server.address();
  if (found === null || typeof found === "string") throw new Error("The studio is not listening.");
  return found;
}
