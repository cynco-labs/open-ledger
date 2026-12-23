/** `cynco-ledger init`: adds the ledger to the project in a folder. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const MANAGERS = [
  { name: "pnpm", lock: ["pnpm-lock.yaml"], add: ["add"], dev: "-D", run: "pnpm exec" },
  { name: "yarn", lock: ["yarn.lock"], add: ["add"], dev: "-D", run: "yarn" },
  { name: "bun", lock: ["bun.lock", "bun.lockb"], add: ["add"], dev: "-d", run: "bunx" },
  { name: "npm", lock: ["package-lock.json"], add: ["install"], dev: "-D", run: "npx" },
] as const;

export interface Project {
  root: string;
  manager: (typeof MANAGERS)[number];
  /** Where the ledger's file goes, from the root. */
  file: string;
  typescript: boolean;
  drizzle: boolean;
  /** Packages still to install. */
  missing: string[];
  missingDev: string[];
}

/** The package manager whose lockfile is nearest, looking up a monorepo. */
function managerOf(root: string): Project["manager"] {
  const npm = MANAGERS[3];
  for (let folder = root; ; folder = dirname(folder)) {
    const found = MANAGERS.find(({ lock }) => lock.some((name) => existsSync(join(folder, name))));
    if (found) return found;
    if (existsSync(join(folder, ".git")) || dirname(folder) === folder) return npm;
  }
}

export function inspect(root: string): Project {
  const manifest = join(root, "package.json");
  if (!existsSync(manifest)) throw new Error("There is no package.json here. Run this from your app's folder.");
  const pkg: unknown = JSON.parse(readFileSync(manifest, "utf8"));
  const section = (name: string): object => {
    const value: unknown = typeof pkg === "object" && pkg !== null ? Reflect.get(pkg, name) : undefined;
    return typeof value === "object" && value !== null ? value : {};
  };
  const installed = new Set([...Object.keys(section("dependencies")), ...Object.keys(section("devDependencies"))]);
  const typescript = installed.has("typescript") || existsSync(join(root, "tsconfig.json"));
  const modules = typeof pkg === "object" && pkg !== null && Reflect.get(pkg, "type") === "module";
  const extension = typescript ? "ts" : modules ? "js" : "mjs";
  return {
    root,
    manager: managerOf(root),
    file: join(existsSync(join(root, "src")) ? "src" : "", `ledger.${extension}`),
    typescript,
    drizzle: installed.has("drizzle-orm"),
    missing: ["@cynco/ledger", "pg"].filter((name) => !installed.has(name)),
    missingDev: typescript ? ["@types/node", "@types/pg"].filter((name) => !installed.has(name)) : [],
  };
}

export const template = ({ drizzle }: Pick<Project, "drizzle">): string => `import pg from "pg";
import { createLedger, definePack } from "@cynco/ledger";
import { shop } from "@cynco/ledger/shop";

/**
 * Your chart of accounts, and the events your app records. Start with the
 * shop's and add your own beside them.
 */
export const pack = definePack({
  accounts: [...shop.accounts],
  events: { ...shop.events },
});

// If your app already has a pg Pool, use that one instead. Frameworks read
// DATABASE_URL from .env for you; plain Node does with node --env-file=.env.
// allowExitOnIdle lets a script end as soon as its work is done.
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, allowExitOnIdle: true });

export const ledger = createLedger({ db: pool, pack });

/*
 * Open one book for each business, once. Repeating it is safe:
 *
 *   await ledger.openBook({ id: business.id, name: business.name, currency: "MYR" });
 *
 * Record what happens, where it happens:
 *
 *   await ledger.book(business.id).record("order.paid", {
 *     id: order.id,
 *     date: dayIn("Asia/Kuala_Lumpur", order.paidAt), // from "@cynco/ledger"
 *     total: fromMinorUnits(order.totalCents, "MYR"), // or a string: "120.00"
 *   });
 *
 * When someone will pay you later, create an invoice and record what they pay
 * (ledger.book(business.id).bills does the same for what you owe):
 *
 *   const { invoices } = ledger.book(business.id);
 *   await invoices.create({ id: "INV-1", date, due, customer: { id, name }, lines: [{ net: "100.00" }] });
 *   await invoices.pay("INV-1", { id: payment.id, date, amount: "100.00" });
${
  drizzle
    ? ` *
 * To save it together with your own rows in a Drizzle transaction, with
 * fromDrizzle from "@cynco/ledger/drizzle":
 *
 *   await db.transaction(async (tx) => {
 *     await tx.insert(orders).values(order);
 *     await ledger.book(business.id).in(fromDrizzle(tx)).record("order.paid", { ... });
 *   });
`
    : ` *
 * To save it together with your own rows, pass the client your transaction
 * runs on: ledger.book(business.id).in(client).record(...)
`
} */
`;

function install({ manager, root }: Project, packages: string[], dev: boolean): void {
  if (packages.length === 0) return;
  const args = [...manager.add, ...(dev ? [manager.dev] : []), ...packages];
  process.stdout.write(`${manager.name} ${args.join(" ")}\n`);
  // Windows package managers are .cmd files, which only a shell can start.
  const { status } = spawnSync(manager.name, args, { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
  if (status !== 0) throw new Error(`That did not finish, so nothing else was changed. Fix it and run init again.`);
}

export function init(root: string): void {
  const project = inspect(root);
  const path = join(root, project.file);
  const exists = existsSync(path);
  install(project, project.missing, false);
  install(project, project.missingDev, true);
  if (!exists) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, template(project), { flag: "wx" });
  }
  const { run } = project.manager;
  process.stdout.write(`
${exists ? `Kept your ${relative(root, path)} as it is` : `Created ${relative(root, path)}`}

Next:
  1. ${run} cynco-ledger migrate   creates the tables in DATABASE_URL
  2. Record your first event. ${relative(root, path)} shows how.
  3. ${run} cynco-ledger studio    opens your books
`);
}
