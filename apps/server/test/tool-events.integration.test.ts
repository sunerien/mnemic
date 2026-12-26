import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Ajv } from "ajv";
import { jsonSchemaBounds } from "./fixtures/oas30-bounds.js";
import { beforeAll, afterAll, it, expect } from "vitest";
import { parseDebugLine } from "@mnemic/shared/debug";
import { ProblemDetailsSchema } from "@mnemic/shared";
import { buildApp } from "../src/app.js";
import { AuditLogPageSchema } from "../src/contracts/audit.js";
import { setupTestDb, type TestDb } from "./db-helper.js";

const project = randomUUID(),
  other = randomUUID(),
  conversation = randomUUID();
const token = "offline-cli-tool-events-01234567890";
const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
let t: TestDb, app: ReturnType<typeof buildApp>, base: string;
let log = "";
const report = () => ({
  event_id: randomUUID(),
  call_id: randomUUID(),
  project_id: project,
  conversation_id: conversation,
  tool_name: "write_file",
  target_path_hash: "a".repeat(64),
  result_status: "succeeded",
});
const path = (id: string) => "/projects/" + id + "/tool-events";
const send = (body: unknown, id: string = project) =>
  fetch(base + path(id), { method: "POST", headers, body: JSON.stringify(body) });
beforeAll(async () => {
  t = await setupTestDb({ isolated: true });
  await t.sql`insert into projects(id,name) values(${project},'p'),(${other},'q')`;
  await t.sql`insert into conversations(id,project_id) values(${conversation},${project})`;
  app = buildApp({
    db: t.db,
    authToken: token,
    debugMode: true,
    logStream: {
      write(chunk) {
        log += chunk;
      },
    },
  });
  base = await app.listen({ host: "127.0.0.1", port: 0 });
}, 180000);
afterAll(async () => {
  await app?.close();
  await t?.close();
});
const doc = JSON.parse(
  readFileSync(new URL("../../../docs/openapi.json", import.meta.url), "utf8"),
);
const ajv = new Ajv({ strict: false, validateFormats: false });
ajv.addSchema(
  {
    components: {
      schemas: Object.fromEntries(
        Object.entries(doc.components.schemas).map(([name, value]) => [
          name,
          jsonSchemaBounds(value),
        ]),
      ),
    },
  },
  "events",
);
function validate(schema: unknown, data: unknown) {
  expect(
    ajv.validate(
      JSON.parse(JSON.stringify(schema).replaceAll('"#/components/', '"events#/components/')),
      data,
    ),
    JSON.stringify(ajv.errors),
  ).toBe(true);
}
it("authenticates before parsing, scopes the conversation and rejects plaintext and extra input", async () => {
  expect(
    (
      await fetch(base + path(project), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      })
    ).status,
  ).toBe(401);
  const e = report();
  const invalid = await send({ ...e, tool_name: "private-fixture", "private-fixture": true });
  expect(invalid.status).toBe(400);
  const body = await invalid.json();
  expect(JSON.stringify(body)).not.toContain("private-fixture");
  const details = ProblemDetailsSchema.parse(body);
  expect(details.errors).toContainEqual(expect.objectContaining({ path: "tool_name" }));
  for (const body of [
    { ...e, content: "private-fixture" },
    { ...e, tool_name: "shell" },
    { ...e, result_status: "ok" },
    { ...e, target_path_hash: "private-fixture" },
    {},
  ]) {
    const r = await send(body);
    expect(r.status).toBe(400);
    expect(await r.text()).not.toContain("private-fixture");
  }
  expect((await send(e, other)).status).toBe(404);
  expect((await send({ ...e, project_id: other }, other)).status).toBe(404);
  expect(await t.sql`select id from audit_log where id=${e.event_id}`).toEqual([]);
  expect(log).not.toContain("private-fixture");
});
it.each(["started", "succeeded", "failed", "denied"])(
  "records %s exactly once and projects only safe debug fields",
  async (result_status) => {
    const e = { ...report(), result_status };
    const first = await send(e);
    expect(first.status).toBe(201);
    expect(first.headers.get("cache-control")).toBe("no-store");
    const receipt = await first.json();
    expect(receipt).toEqual(e);
    const op = doc.paths[path("{projectId}")].post;
    validate(op.requestBody.content["application/json"].schema, e);
    validate(op.responses[201].content["application/json"].schema, receipt);
    expect((await send(e)).status).toBe(200);
    expect((await send({ ...e, call_id: randomUUID() })).status).toBe(409);
    const expected = {
      actor: "cli",
      action: "tool.write_file",
      target: "sha256:" + e.target_path_hash,
      decision: result_status,
      meta: { ...e, version: 1, client_reported: true },
    };
    expect(
      await t.sql`select actor,action,target,decision,meta from audit_log where id=${e.event_id}`,
    ).toEqual([expected]);
    const query = async () => {
      const r = await fetch(
        base + "/v1/audit-log?project_id=" + project + "&action=tool.write_file",
        { headers },
      );
      expect(r.status).toBe(200);
      const page = await r.json();
      validate(
        doc.paths["/v1/audit-log"].get.responses[200].content["application/json"].schema,
        page,
      );
      return AuditLogPageSchema.parse(page).items.find((item) => item.id === e.event_id);
    };
    expect(await query()).toMatchObject({ ...expected, metadata_omitted: false });
    const trace = log
      .split("\n")
      .map(parseDebugLine)
      .filter((r) => r?.target_id === e.event_id);
    expect(trace).toHaveLength(1);
    expect(trace[0]?.event).toBe("tool.execution");
    expect(trace[0]?.detail).toEqual({
      project_id: project,
      conversation_id: conversation,
      tool_name: "write_file",
      result_status,
      call_id: e.call_id,
    });
    expect(log).not.toContain(e.target_path_hash);
    await t.sql`update audit_log set target='private-fixture' where id=${e.event_id}`;
    expect(await query()).toMatchObject({ metadata_omitted: true, meta: null, target: null });
  },
);
