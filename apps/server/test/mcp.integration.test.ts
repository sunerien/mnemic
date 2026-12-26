import { claimTasks } from "../src/tasks/repository.js";
import { createMemoryTaskHandlers } from "../src/tasks/memory-handlers.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createApiClient } from "@mnemic/shared";
import { afterAll, beforeAll, expect, it } from "vitest";
import { McpReceiptSchema } from "@mnemic/shared";
import { readFileSync } from "node:fs";
import { Ajv } from "ajv";
import type { OpenApiDocument } from "../scripts/openapi.js";
import { uuidv7 } from "uuidv7";
import { buildApp } from "../src/app.js";
import { createMcpEvidence } from "../src/chat/service.js";
import { sanitizeText } from "../src/gate/secrets.js";
import { sql } from "drizzle-orm";
import { createProvider } from "../src/providers/repository.js";
import { setupTestDb, type TestDb } from "./db-helper.js";
import { TEST_MASTER_KEY } from "./test-keys.js";
import { candidate, durableModels } from "./fixtures/durable-models.js";

let t: TestDb, app: ReturnType<typeof buildApp>, base: string;
const token = "mcp-offline-token-00000000000000000";
const models = durableModels();
const secret = "ghp_" + "F".repeat(36);
const logs: string[] = [];
beforeAll(async () => {
  t = await setupTestDb({ isolated: true });
  await createProvider(t.db, TEST_MASTER_KEY, {
    name: "mcp",
    protocol: "openai-compatible",
    baseUrl: "https://example.invalid",
    apiKey: "offline",
    models: { extraction: "extract", embedding: "embed" },
  });
  app = buildApp({
    authToken: token,
    db: t.db,
    masterKey: TEST_MASTER_KEY,
    providerFactory: models.factory,
    logStream: {
      write: (m) => {
        logs.push(String(m));
      },
    },
  });
  base = await app.listen({ host: "127.0.0.1", port: 0 });
}, 180000);
afterAll(async () => {
  await app?.close();
  await t?.close();
});
async function project() {
  const id = uuidv7();
  await t.sql`insert into projects(id,name) values(${id},'mcp')`;
  return id;
}
const send = (id: string, op: string, body: unknown, key = token) =>
  fetch(base + "/v1/projects/" + id + "/mcp/" + op, {
    method: "POST",
    headers: { authorization: "Bearer " + key, "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const spec = JSON.parse(
  readFileSync(new URL("../../../docs/openapi.json", import.meta.url), "utf8"),
) as OpenApiDocument;
const validator = new Ajv({ strict: false, validateFormats: false });
async function receipt(response: Response) {
  const data: unknown = await response.json();
  const schema = spec.paths["/v1/projects/{projectId}/mcp/retain"]!.post!.responses["200"];
  if (!schema || !("content" in schema) || !schema.content) throw Error("missing success response");
  expect(
    validator.validate(
      { ...schema.content["application/json"]!.schema, components: spec.components },
      data,
    ),
  ).toBe(true);
  return McpReceiptSchema.parse(data);
}
const accepted = { text: "database PostgreSQL " + secret, confirm: true };
it("Chat creates closed, already extracted tool evidence and redaction in the caller transaction", async () => {
  const p = await project();
  let target: string | undefined;
  const rollback = new Error("rollback after evidence");
  await expect(
    t.db.transaction(async (tx) => {
      const { evidenceId, conversationId } = await createMcpEvidence(
        tx,
        p,
        sanitizeText(accepted.text),
      );
      target = evidenceId;
      const rows = await tx.execute(sql`
      select c.title, m.speaker, m.raw_text, a.decision,
        c.started_at = c.ended_at and c.ended_at = m.msg_time and m.msg_time = m.extracted_at as complete
      from conversations c join messages m on m.conversation_id = c.id
      join audit_log a on a.target = m.id::text and a.action = 'redact'
      where c.project_id = ${p} and c.id = ${conversationId} and m.id = ${evidenceId}
    `);
      expect(rows).toEqual([
        {
          title: "MCP retain",
          speaker: "tool",
          raw_text: "database PostgreSQL [REDACTED]",
          decision: "redacted",
          complete: true,
        },
      ]);
      throw rollback;
    }),
  ).rejects.toBe(rollback);
  expect(await t.sql`select id from conversations where project_id=${p}`).toEqual([]);
  expect(await t.sql`select id from audit_log where target=${target!}`).toEqual([]);
});
it.each(["retain", "delete_memory"])(
  "audits denied %s without reading payloads or touching memory",
  async (op) => {
    const p = await project(),
      calls = models.generate.mock.calls.length;
    const data = op === "retain" ? { text: secret } : { id: uuidv7() };
    const before = await t.sql`select id from audit_log where action='mcp.write'`;
    expect((await send(p, op, "{broken", "wrong")).status).toBe(401);
    for (const confirm of [undefined, false, 1, "true"]) {
      const res = await send(p, op, { ...data, confirm });
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    const rows = (await t.sql`select * from audit_log where action='mcp.write' order by ts`).filter(
      (r) => !before.some((b) => b.id === r.id),
    );
    expect(rows.map((r) => r.decision)).toEqual(["unauthorized", ...Array(4).fill("unconfirmed")]);
    expect(rows.every((r) => r.meta.operation === op)).toBe(true);
    expect(JSON.stringify(rows) + logs.join("")).not.toContain(secret);
    expect(await t.sql`select id from conversations where project_id=${p}`).toHaveLength(0);
    expect(models.generate).toHaveBeenCalledTimes(calls);
  },
);
it("rejects scope overrides and missing projects before calling the extractor", async () => {
  const p = await project(),
    calls = models.generate.mock.calls.length;
  expect((await send(p, "retain", { ...accepted, project_id: p })).status).toBe(400);
  expect((await send(uuidv7(), "retain", accepted)).status).toBe(404);
  expect(models.generate).toHaveBeenCalledTimes(calls);
});
it("scrubs before extraction, reports each Gate decision and resolves conflicting evidence", async () => {
  const p = await project();
  models.output([
    candidate({ source_type: "USER_CORRECTION" }),
    candidate(),
    candidate({ attribute: "maybe", confidence: 0.4 }),
    candidate({ attribute: "weak", confidence: 0.1 }),
  ]);
  const r = await send(p, "retain", accepted);
  expect(r.status).toBe(200);
  const body = await receipt(r);
  expect(body.decisions).toMatchObject([
    { decision: "WRITE", route: "created" },
    { decision: "WRITE", route: "skipped" },
    { decision: "PENDING", pending_id: expect.any(String) },
    { decision: "SKIP" },
  ]);
  const evidence = body.evidence_id;
  if (body.decisions[0]?.decision !== "WRITE" || body.decisions[2]?.decision !== "PENDING")
    throw Error("missing decisions");
  const rows =
    await t.sql`select o.id,o.source_type,o.authority,m.raw_text,m.extracted_at from observations o join messages m on m.id=o.evidence_id where o.project_id=${p} and m.id=${evidence}`;
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    id: body.decisions[0].observation_id,
    source_type: "AGENT_INFERENCE",
    authority: 10,
    raw_text: "database PostgreSQL [REDACTED]",
  });
  expect(rows[0]!.extracted_at).not.toBeNull();
  expect(JSON.stringify(models.generate.mock.calls)).not.toContain(secret);
  expect(await t.sql`select id from pending_candidates where evidence_id=${evidence}`).toEqual([
    { id: body.decisions[2].pending_id },
  ]);
  expect(
    await t.sql`select target from audit_log where action='mcp.write' and decision='completed' and target=${evidence}`,
  ).toHaveLength(1);
  expect(
    await t.sql`select id from audit_log where action='redact' and target=${evidence}`,
  ).toHaveLength(1);
  models.output([candidate({ value: "MySQL" })]);
  const second = await receipt(await send(p, "retain", accepted));
  if (second.decisions[0]?.decision !== "WRITE") throw Error("missing conflict");
  expect(second.decisions[0].route).toBe("conflict");
  expect(
    await t.sql`select id from resolution_traces where observation_id=${second.decisions[0].observation_id}`,
  ).toHaveLength(1);
});
it("restricts deletion to the confirmed project and audits the state transition", async () => {
  const p = await project();
  models.output([candidate()]);
  const { decisions } = await receipt(await send(p, "retain", accepted));
  if (decisions[0]?.decision !== "WRITE" || !decisions[0].belief_id) throw Error("missing receipt");
  const id = decisions[0].belief_id,
    data = { id, confirm: true };
  expect((await send(await project(), "delete_memory", data)).status).toBe(404);
  expect((await send(p, "delete_memory", { id })).status).toBe(400);
  expect((await send(p, "delete_memory", data, "wrong")).status).toBe(401);
  expect(await (await send(p, "delete_memory", data)).json()).toEqual({ id, status: "deleted" });
  expect((await send(p, "delete_memory", data)).status).toBe(409);
  expect(await t.sql`select status from beliefs where id=${id}`).toEqual([{ status: "deleted" }]);
  expect(
    await t.sql`select id from audit_log where target=${id} and action='mcp.write' and decision='completed'`,
  ).toHaveLength(1);
});
it.each([
  ["extend", "ASSERT", "PostgreSQL 17"],
  ["supersede", "UPDATE", "MySQL"],
] as const)(
  "retain records %s evidence without undoing a soft delete",
  async (relation, intent, value) => {
    const p = await project();
    const api = createApiClient({ baseUrl: base, token });
    models.output([candidate()]);
    const first = await receipt(await send(p, "retain", accepted));
    const initial = first.decisions[0];
    if (initial?.decision !== "WRITE" || !initial.belief_id) throw Error("missing initial belief");
    const id = initial.belief_id;
    expect((await send(p, "delete_memory", { id, confirm: true })).status).toBe(200);

    models.output([candidate({ value, assertion_intent: intent, valid_time: "2026-10-28" })]);
    const next = await receipt(
      await send(p, "retain", { text: "database " + value, confirm: true }),
    );
    expect(next.evidence_id).not.toBe(first.evidence_id);
    expect(next.decisions).toMatchObject([{ decision: "WRITE", belief_id: id }]);
    expect(
      await t.sql`
    select r.relation, v.value from observations o
    join resolution_traces r on r.observation_id = o.id
    join belief_versions v on v.id = r.result_version_id and v.source_observation_id = o.id
    where o.evidence_id = ${next.evidence_id} and v.belief_id = ${id}
  `,
    ).toEqual([{ relation, value }]);
    expect(await api.getBelief(p, id)).toMatchObject({ status: "deleted", current_value: value });
    expect(await api.listBeliefs(p)).toEqual([]);
    expect((await api.recallBeliefs(p, value)).abstained).toBe(true);

    expect(await api.restoreBelief(p, id)).toEqual({ id, status: "active" });
    expect((await api.recallBeliefs(p, value)).candidates).toMatchObject([{ beliefId: id, value }]);
  },
);
it("never returns an empty success on degraded extraction", async () => {
  const p = await project();
  models.output({ bad: secret });
  expect((await send(p, "retain", accepted)).status).toBe(500);
  expect(await t.sql`select id from conversations where project_id=${p}`).toHaveLength(0);
  expect(logs.join("")).not.toContain(secret);
});
it("rolls memory back when the success audit fails", async () => {
  const p = await project();
  models.output([candidate()]);
  await t.sql`alter table audit_log add constraint block_mcp check(action!='mcp.write' or decision!='completed') not valid`;
  try {
    expect((await send(p, "retain", accepted)).status).toBe(500);
    expect(await t.sql`select id from observations where project_id=${p}`).toHaveLength(0);
    expect(await t.sql`select id from conversations where project_id=${p}`).toHaveLength(0);
  } finally {
    await t.sql`alter table audit_log drop constraint block_mcp`;
  }
});
it("drives the six tools over SDK stdio and observes the same data from the Web and CLI client", async () => {
  const p = await project(),
    before = models.generate.mock.calls.length;
  models.output([candidate(), candidate({ attribute: "uncertain", confidence: 0.45 })]);
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--import", "tsx", "test/stdio.ts"],
    {
      cwd: fileURLToPath(new URL("../../mcp-server/", import.meta.url)),
      env: {
        PATH: process.env.PATH,
        MNEMIC_PROJECT_ID: p,
        MNEMIC_SERVER_URL: base,
        MNEMIC_AUTH_TOKEN: token,
      },
      timeout: 20000,
    },
  );
  const { id, context } = JSON.parse(stdout);
  expect(context).toBe("PostgreSQL");
  const api = createApiClient({ baseUrl: base, token });
  expect(await api.getBelief(p, id)).toMatchObject({
    project_id: p,
    current_value: "PostgreSQL",
    status: "deleted",
  });
  expect(models.generate).toHaveBeenCalledTimes(before + 1);
  expect(
    await t.sql`select id from audit_log where action='mcp.write' and meta->>'project_id'=${p} and decision='unconfirmed'`,
  ).toHaveLength(3);
});
it("queues one index job and makes non-keyword recall possible after the worker commits", async () => {
  const p = await project();
  models.output([candidate()]);
  const r = await receipt(await send(p, "retain", accepted));
  const api = createApiClient({ baseUrl: base, token });
  expect((await api.recallBeliefs(p, "database")).abstained).toBe(true);
  const tasks = await claimTasks(t.db, {
    projectId: p,
    types: ["REEMBED", "EXTRACT"],
    limit: 5,
    leaseMs: 30000,
  });
  expect(tasks.map((t) => t.type)).toEqual(["REEMBED"]);
  await createMemoryTaskHandlers(t.db, TEST_MASTER_KEY, { factory: models.factory }).REEMBED(
    tasks[0]!,
    { signal: new AbortController().signal, checkpoint: () => {} },
  );
  const after = await api.recallBeliefs(p, "database");
  expect(after.abstained).toBe(false);
  expect(after.candidates[0]).toMatchObject({ value: "PostgreSQL", vectorScore: 1 });
  expect(r.decisions[0]).toMatchObject({ belief_id: after.candidates[0]!.beliefId });
});
