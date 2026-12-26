import { spawn } from "node:child_process";
import { localSession, localOrigin } from "./local-setup.js";
import { resolveStartupRetrievalBindings } from "./retrieval/startup-binding.js";
import { buildApp } from "./app.js";
import { listenWithGracefulShutdown } from "./server.js";
import { createDb } from "./db/client.js";
import { assertEmbeddingDimensions } from "./providers/dimension-guard.js";
import { parseMasterKey } from "./providers/crypto.js";
import {
  resolveAuthToken,
  resolveCorsOrigin,
  resolveHost,
  resolvePort,
  resolveDebugMode,
  resolveDebugContent,
  resolveModelDailyCallLimit,
} from "./config.js";
import { parseUsagePricing } from "./usage/pricing.js";

// 必须先校验鉴权配置再连接 DB/监听端口；不存在“空 Token 时放开接口”的启动模式。
const authToken = resolveAuthToken(process.env.MNEMIC_AUTH_TOKEN);
const debugMode = resolveDebugMode(process.env.MNEMIC_DEBUG);
const debugContent = resolveDebugContent(process.env.MNEMIC_DEBUG_CONTENT, debugMode);
const modelDailyCallLimit = resolveModelDailyCallLimit(process.env.MNEMIC_MODEL_DAILY_CALL_LIMIT);
const port = resolvePort(process.env.PORT);
const host = resolveHost(process.env.HOST);
const corsOrigin = resolveCorsOrigin(process.env.CORS_ORIGIN);
const usagePricing = parseUsagePricing(process.env.MNEMIC_USAGE_PRICES_JSON || undefined);

const masterKey = process.env.MNEMIC_MASTER_KEY
  ? parseMasterKey(process.env.MNEMIC_MASTER_KEY)
  : undefined;
const retrievalBindings = resolveStartupRetrievalBindings(
  process.env.MNEMIC_RETRIEVAL_BINDING_JSON,
  {
    databaseConfigured: !!process.env.DATABASE_URL,
    ...(masterKey ? { masterKey } : {}),
  },
);

const localMode = process.argv.includes("--local-setup");
if (
  localMode &&
  (host !== "127.0.0.1" ||
    process.env.DATABASE_URL !== "postgres://mnemic@127.0.0.1:5432/mnemic" ||
    port !== 3000 ||
    corsOrigin !== localOrigin ||
    !masterKey)
)
  throw Error("Local setup requires loopback, local Web, database and master key");

// embedding 维度守卫（#14）：配置了 DATABASE_URL 时启动即校验，
// 部署维度与库中向量列不一致则拒绝启动（提示 REEMBED）
let db: ReturnType<typeof createDb> | undefined;
if (process.env.DATABASE_URL) {
  db = createDb();
  await assertEmbeddingDimensions(db.$client);
}

const local = localMode ? localSession() : undefined;
const app = buildApp({
  ...(local ? { local } : {}),
  ...retrievalBindings,
  db,
  masterKey,
  corsOrigin,
  authToken,
  usagePricing,
  ...(db ? { modelDailyCallLimit } : {}),
  debugMode,
  debugContent,
  ...(db && masterKey ? { extractionQueue: {} } : { profileOnlyQueue: !!db }),
});
if (db) {
  app.log.info("embedding 维度守卫通过");
}

await listenWithGracefulShutdown(app, { host, port });

if (local && process.platform === "darwin") {
  // Keep the single-use ticket out of the shell, argv, HTTP paths and logs.
  const launcher = spawn("/usr/bin/osascript", ["-"], { stdio: ["pipe", "ignore", "ignore"] });
  launcher.on("error", () => app.log.warn("Open the local Web page manually"));
  launcher.stdin.on("error", () => app.log.warn("Browser launch unavailable"));
  launcher.stdin.end('open location "' + localOrigin + "/memories#setup=" + local.ticket + '"');
}
