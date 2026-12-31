/**
 * Product DB: Postgres when DATABASE_URL is set, PGlite locally.
 * Ledger data lives in per-project SQLite files or Postgres schemas via stacks.mjs.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const databaseUrl = process.env.DATABASE_URL?.trim() ?? "";
const published = (process.env.CURSOR_APP_ID?.trim() ?? "") !== "";

const cache = globalThis;

export async function sql(text, params = []) {
  if (databaseUrl !== "") {
    cache.__purserDbPool ??= new pg.Pool({ connectionString: databaseUrl, max: 5 });
    return (await cache.__purserDbPool.query(text, params)).rows;
  }
  const building =
    process.env.npm_lifecycle_event === "build" || process.env.NEXT_PHASE === "phase-production-build";
  if (published && !building) {
    throw new Error("DATABASE_URL is not set: declare the database in cursor-app.json and publish again");
  }
  cache.__purserDbLocal ??= startLocal().catch((error) => {
    cache.__purserDbLocal = undefined;
    throw error;
  });
  return (await (await cache.__purserDbLocal).query(text, params)).rows;
}

async function startLocal() {
  const db = new PGlite(process.env.NODE_ENV === "production" ? undefined : path.join(root, ".pglite"));
  try {
    await db.exec("create table if not exists schema_migrations (name text primary key)");
    const done = new Set(
      (await db.query("select name from schema_migrations")).rows.map((r) => r.name)
    );
    const migDir = path.join(root, "migrations");
    const files = (await readdir(migDir).catch(() => [])).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files.filter((f) => !done.has(f))) {
      const migration = await readFile(path.join(migDir, file), "utf8");
      await db.transaction(async (tx) => {
        await tx.exec(migration);
        await tx.query("insert into schema_migrations (name) values ($1)", [file]);
      });
    }
    return db;
  } catch (error) {
    await db.close().catch(() => undefined);
    throw error;
  }
}

export function isPostgres() {
  return databaseUrl !== "";
}

export function databaseUrlOrEmpty() {
  return databaseUrl;
}
