import { readFile, writeFile, lstat, rename, unlink } from "node:fs/promises";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createDb } from "../src/db/client.js";
import { providerConfigs } from "../src/db/schema.js";
import { localSettings } from "../src/local-setup.js";

const env = fileURLToPath(new URL("../../../.env", import.meta.url));
const db = createDb();
try {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('mnemic.local.environment'))`);
    const file = await lstat(env).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
      return null;
    });
    if (file && (!file.isFile() || file.nlink !== 1)) throw Error();
    const source = file ? await readFile(env, "utf8") : "";
    const providers = await tx.select({ id: providerConfigs.id }).from(providerConfigs).limit(1);
    const next = localSettings(source, providers.length > 0);
    if (next !== source) {
      const tmp = env + "." + randomUUID() + ".tmp";
      try {
        await writeFile(tmp, next, { mode: 0o600, flag: "wx" });
        await rename(tmp, env);
      } finally {
        await unlink(tmp).catch(() => {});
      }
    }
  });
} catch {
  console.error(
    "本地配置初始化失败。请检查 .env 和数据库；已有 Provider 时必须恢复原 MNEMIC_MASTER_KEY。",
  );
  process.exitCode = 1;
} finally {
  await db.$client.end();
}
