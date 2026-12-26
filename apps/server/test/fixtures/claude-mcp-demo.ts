/** Manual offline demo for #27. Run only with a disposable local test DB. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import Fastify from "fastify";
import { MockLanguageModelV2 } from "ai/test";
import { z } from "zod";
import { buildApp } from "../../src/app.js";
import { createProvider } from "../../src/providers/repository.js";
import { setupTestDb } from "../db-helper.js";
import { TEST_MASTER_KEY } from "../test-keys.js";
import { bagEmbeddingFactory } from "./bag-embedding.js";

const project = randomUUID(),
  token = randomUUID();
const entry = fileURLToPath(new URL("../../../mcp-server/dist/index.js", import.meta.url));
const fact = {
  type: "fact",
  subject: "Atlas",
  attribute: "database",
  value: "PostgreSQL",
  valid_time: "2026-01-01",
  time_precision: "DAY",
  time_confidence: 1,
  assertion_intent: "ASSERT",
  source_type: "AGENT_INFERENCE",
  importance: 0.9,
  confidence: 0.9,
  entities: ["Atlas"],
  is_profile: false,
};
const assistant = Fastify();
assistant.setErrorHandler((error, _req, reply) => {
  console.error(
    "Offline fixture failure",
    error instanceof Error ? error.name : "invalid",
    error instanceof Error && error.name === "AssertionError" ? error.message : "",
  );
  return reply.code(400).send({
    type: "error",
    error: { type: "invalid_request_error", message: "Fixture rejected request" },
  });
});
const retain = "mcp__mnemic__retain",
  recall = "mcp__mnemic__recall";
const steps: string[] = [];
const input = z.object({
  messages: z.array(z.object({ content: z.unknown() })),
  tools: z.array(z.object({ name: z.string() })),
  model: z.string(),
});
// A loopback Messages fixture controls only the tool requests. Check what the real client sends back.
assistant.post("/v1/messages", async (req, reply) => {
  const { messages, model, tools } = input.parse(req.body);
  const names = tools.map((t) => t.name);

  assert.ok(names.includes(retain) && names.includes(recall), "missing MCP tools");
  const last = JSON.stringify(messages.at(-1)?.content);
  const step = steps.length;
  if (step === 1)
    assert.ok(last.includes("tool_result") && last.includes("WRITE"), "missing retain receipt");
  if (step === 2) {
    const rows = await t.sql`select id from beliefs where project_id=${project}`;
    assert.equal(rows.length, 1);
    const id = z.string().uuid().parse(rows[0]?.id);
    assert.ok(
      last.includes("tool_result") &&
        last.includes("PostgreSQL") &&
        last.includes("atlas") &&
        last.includes("beliefId") &&
        last.includes(id),
      "missing recalled context",
    );
  }
  assert.ok(step < 3);
  const name = step === 0 ? retain : recall;
  steps.push(step === 2 ? "context" : name);
  const args =
    step === 0 ? { text: "Atlas uses PostgreSQL.", confirm: true } : { query: "PostgreSQL" };
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_" + step,
        type: "message",
        role: "assistant",
        content: [],
        model,
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 5, output_tokens: 1 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block:
        step === 2
          ? { type: "text", text: "" }
          : { type: "tool_use", id: "toolu_" + step, name, input: {} },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta:
        step === 2
          ? { type: "text_delta", text: "Verified Atlas uses PostgreSQL." }
          : { type: "input_json_delta", partial_json: JSON.stringify(args) },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: step === 2 ? "end_turn" : "tool_use", stop_sequence: null },
      usage: { output_tokens: 10 },
    },
    { type: "message_stop" },
  ];
  return reply
    .type("text/event-stream")
    .send(events.map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""));
});
const raw = process.env.MNEMIC_TEST_ADMIN_URL;
if (
  !raw ||
  raw !== process.env.DATABASE_URL ||
  !["127.0.0.1", "localhost", "[::1]"].includes(new URL(raw).hostname) ||
  new URL(raw).pathname !== "/mnemic_test" ||
  new URL(raw).search
)
  throw Error("Use a local mnemic_test URL for both test variables");
const t = await setupTestDb({ isolated: true });
const dir = await mkdtemp(join(tmpdir(), "mnemic-claude-"));
const app = buildApp({
  authToken: token,
  masterKey: TEST_MASTER_KEY,
  db: t.db,
  logStream: { write: () => {} },
  providerFactory: {
    ...bagEmbeddingFactory,
    languageModel: () =>
      new MockLanguageModelV2({
        doGenerate: async () => ({
          content: [{ type: "text", text: JSON.stringify([fact]) }],
          finishReason: "stop",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          warnings: [],
        }),
      }),
  },
});
try {
  await t.sql`insert into projects(id,name) values(${project},'Atlas demo')`;
  await createProvider(t.db, TEST_MASTER_KEY, {
    name: "offline",
    protocol: "openai-compatible",
    apiKey: "offline",
    baseUrl: "https://example.invalid",
    models: { extraction: "extract", embedding: "embed" },
  });
  const server = await app.listen({ host: "127.0.0.1", port: 0 });
  const model = await assistant.listen({ host: "127.0.0.1", port: 0 });
  const config = join(dir, "mcp.json");
  await writeFile(
    config,
    JSON.stringify({
      mcpServers: {
        mnemic: {
          command: process.execPath,
          args: [entry],
          env: { MNEMIC_SERVER_URL: server, MNEMIC_PROJECT_ID: project, MNEMIC_AUTH_TOKEN: token },
        },
      },
    }),
    { mode: 0o600 },
  );
  const run = promisify(execFile)(
    "claude",
    [
      "-p",
      "I approve retaining Atlas uses PostgreSQL once. Recall PostgreSQL and report the project database.",
      "--bare",
      "--strict-mcp-config",
      "--mcp-config",
      config,
      "--tools",
      "",
      "--allowedTools",
      retain + "," + recall,
      "--permission-mode",
      "dontAsk",
      "--no-session-persistence",
    ],
    {
      cwd: dir,
      timeout: 45000,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        CLAUDE_CONFIG_DIR: dir,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        ENABLE_TOOL_SEARCH: "false",
        CLAUDE_CODE_MAX_RETRIES: "0",
        ANTHROPIC_BASE_URL: model,
        ANTHROPIC_API_KEY: "offline-demo",
      },
    },
  );
  run.child.stdin?.end();
  const { stdout } = await run;
  assert.deepEqual(steps, [retain, recall, "context"]);
  assert.match(stdout, /Verified Atlas uses PostgreSQL/);
  assert.equal((await t.sql`select id from observations where project_id=${project}`).length, 1);
  console.log("PASS Claude Code: retain -> recall -> tool result in model context (offline)");
} finally {
  await Promise.all([app.close(), assistant.close()]);
  await t.close();
  await rm(dir, { recursive: true, force: true });
}
