import { envVar } from "../env.mjs";
import { createSqliteStorage } from "./sqlite.mjs";
import { createPostgresStorage } from "./postgres.mjs";

export function createStorage({
  databaseUrl = envVar("DATABASE_URL"),
  dbPath = ":memory:",
  schema
} = {}) {
  if (databaseUrl && /^postgres(ql)?:\/\//i.test(databaseUrl)) {
    return createPostgresStorage({ databaseUrl, schema });
  }
  return createSqliteStorage({ dbPath: databaseUrl || dbPath });
}
