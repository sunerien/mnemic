import { Ajv } from "ajv";
import { buildApp } from "../src/app.js";
import { requestOversizeHeaders } from "./fixtures/oversize-request.js";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { uuidv7 } from "uuidv7";
import { DEFAULT_FEATURE_FLAGS } from "@mnemic/shared/flags";
import { hardDeleteBelief } from "../src/beliefs/hard-delete.js";
import { answerMemories } from "../src/chat/answer-memory.js";
import { saveAnswer } from "../src/chat/respond.js";
import { attachAuthority } from "../src/extraction/authority.js";
import { ingestCandidate } from "../src/ingest/ingest.js";
import { retrieve } from "../src/retrieval/search.js";
import { readReadTimeReplay } from "../src/retrieval/read-time-history.js";
import { setupTestDb, type TestDb } from "./db-helper.js";
import { TEST_MASTER_KEY } from "./test-keys.js";

let t: TestDb;
beforeAll(async () => {
  t = await setupTestDb({ isolated: true });
}, 180000);
afterAll(async () => {
  await t?.close();
});

const oldValue = "cobalt private source";
const newValue = "cobalt private replacement";
const lateValue = "private historical branch";
const evidenceText = (value: string) => `raw-evidence-only: ${value}`;
const flagsSnapshot = {
  schema_version: 1 as const,
  revision: 0,
  flags: { ...DEFAULT_FEATURE_FLAGS, retrieval_vector: false },
};
async function seed(
  profile = true,
  projectId = uuidv7(),
  subject = "demo",
  withLateEvidence = false,
) {
  const conversation = uuidv7();
  await t.sql`insert into projects(id,name) values(${projectId},'delete fixture') on conflict do nothing`;
  await t.sql`insert into conversations(id,project_id) values(${conversation},${projectId})`;
  async function add(value: string, intent: "UPDATE" | "ASSERT", time: string) {
    const evidence = uuidv7();
    await t.sql`insert into messages(id,conversation_id,speaker,raw_text,msg_time) values(${evidence},${conversation},'user',${evidenceText(value)},now())`;
    return ingestCandidate(
      t.db,
      projectId,
      attachAuthority({
        subject,
        attribute: "engine",
        value,
        type: "decision",
        valid_time: time,
        time_precision: "DAY",
        time_confidence: 1,
        assertion_intent: intent,
        source_type: "USER_EXPLICIT",
        importance: 0.8,
        confidence: 0.7,
        entities: [],
        is_profile: profile,
      }),
      evidence,
    );
  }
  const first = await add(oldValue, "ASSERT", "2025-01-01");
  const ignored = await add("different", "ASSERT", "2025-01-02");
  const updated = await add(newValue, "UPDATE", "2025-01-03");
  const sources = [first, ignored, updated];
  if (withLateEvidence) sources.push(await add(lateValue, "UPDATE", "2024-12-01"));
  const beliefId = first.beliefId!;
  await t.sql`update beliefs set profile_dirty=false where id=${beliefId}`;
  const versions =
    await t.sql`select id from belief_versions where belief_id=${beliefId} order by id`;
  expect(versions).toHaveLength(withLateEvidence ? 3 : 2);
  const vector = JSON.stringify(Array(1024).fill(0.25));
  await t.sql`insert into memory_embeddings(id,belief_version_id,embedding,model)
 select gen_random_uuid(),v.id,${vector}::vector,'offline' from belief_versions v cross join generate_series(1,2) where v.belief_id=${beliefId}`;
  return {
    projectId,
    beliefId,
    versionIds: versions.map((v) => String(v.id)),
    observationIds: sources.map((r) => r.observationId!),
    input: { projectId, beliefId, confirm: true },
  };
}
type Fixture = Awaited<ReturnType<typeof seed>>;
async function state(f: Fixture) {
  const b = f.beliefId;
  const [row] = await t.sql`select
    (select to_jsonb(b) from beliefs b where id=${b}) as belief,
    (select jsonb_agg(to_jsonb(v) order by id) from belief_versions v where belief_id=${b}) as versions,
    (select jsonb_agg(to_jsonb(r) order by id) from resolution_traces r where belief_id=${b}) as traces,
    (select jsonb_agg(to_jsonb(m) order by id) from memory_embeddings m where belief_version_id in ${t.sql(f.versionIds)}) as vectors,
    (select jsonb_agg(observation_id order by observation_id) from retired_observations where belief_id=${b}) as retired,
    (select jsonb_agg(version_id order by version_id) from retired_belief_versions where belief_id=${b}) as anchors,
    (select to_jsonb(d) from belief_deletions d where belief_id=${b}) as deletion,
    (select jsonb_agg(to_jsonb(a) order by id) from audit_log a where target=${b}) as audit`;
  return row!;
}

it.each([true, false])(
  "clears every version, vector and resolution and retains only deletion metadata (profile=%s)",
  async (profile) => {
    const f = await seed(profile);
    const same = await seed(false, f.projectId, "other");
    const foreign = await seed();
    const untouched = await Promise.all([state(same), state(foreign)]);
    const before = await state(f);
    expect(before.vectors).toHaveLength(4);
    expect(before.traces).toHaveLength(2);
    const search = () => retrieve(t.db, TEST_MASTER_KEY, f.projectId, "cobalt", { flagsSnapshot });
    const initial = await search();
    expect(initial.candidates.map((c) => c.beliefId)).toContain(f.beliefId);
    expect(await hardDeleteBelief(t.db, f.input)).toBe("deleted");
    expect((await search()).candidates.map((c) => c.beliefId)).toEqual([same.beliefId]);
    expect(await Promise.all([state(same), state(foreign)])).toEqual(untouched);
    const result = await state(f);
    expect(result).toMatchObject({
      belief: null,
      versions: null,
      vectors: null,
      traces: null,
      retired: [...f.observationIds].sort(),
      anchors: f.versionIds,
      deletion: { belief_id: f.beliefId, project_id: f.projectId, profile_dirty: profile },
      audit: [
        {
          actor: "server",
          action: "belief.hard_delete",
          decision: "deleted",
          target: f.beliefId,
          meta: { project_id: f.projectId, version: 1 },
        },
      ],
    });
    expect(result.audit).toHaveLength(1);
    const traces = await t.sql`select * from retrieval_traces where project_id=${f.projectId}`;
    expect(traces).toHaveLength(2);
    expect(JSON.stringify([result, traces])).not.toContain("private");
    const retained =
      await t.sql`select o.value,m.raw_text from observations o join messages m on m.id=o.evidence_id where o.id in ${t.sql(f.observationIds)}`;
    expect(retained).toHaveLength(3);
    expect(retained).toContainEqual({ value: oldValue, raw_text: evidenceText(oldValue) });
  },
);

it("isolates successive generations, including observations that never produced versions", async () => {
  const old = await seed();
  await t.sql`update beliefs set status='deleted' where id=${old.beliefId}`;
  expect(await hardDeleteBelief(t.db, old.input)).toBe("deleted");
  const fresh = await seed(false, old.projectId);
  const replay = await readReadTimeReplay(t.db, {
    projectId: fresh.projectId,
    beliefId: fresh.beliefId,
    beliefVersionId: fresh.versionIds[1],
    authorityEnabled: true,
  });
  expect(replay?.decisions.map((d) => d.observationId).sort()).toEqual(
    [...fresh.observationIds].sort(),
  );
  expect(await hardDeleteBelief(t.db, fresh.input)).toBe("deleted");
  for (const f of [old, fresh])
    expect((await state(f)).retired).toEqual([...f.observationIds].sort());
});

it("requires literal confirmation, strips no unknown options and conceals other projects", async () => {
  const f = await seed();
  const before = await state(f);
  for (const input of [
    { ...f.input, confirm: false },
    { ...f.input, confirm: "true" },
    { ...f.input, extra: true },
    { ...f.input, beliefId: "bad" },
  ]) {
    await expect(hardDeleteBelief(t.db, input)).rejects.toThrow("INVALID_HARD_DELETE");
  }
  expect(await hardDeleteBelief(t.db, { ...f.input, projectId: uuidv7() })).toBe("not_found");
  expect(await hardDeleteBelief(t.db, { ...f.input, beliefId: uuidv7() })).toBe("not_found");
  expect(await state(f)).toEqual(before);
});

it("captures the scope synchronously and records one winner across concurrent deletions", async () => {
  const f = await seed();
  const other = await seed();
  const before = await state(other);
  const input = { ...f.input };
  const calls = Array.from({ length: 5 }, () => hardDeleteBelief(t.db, input));
  Object.assign(input, other.input);
  expect((await Promise.all(calls)).sort()).toEqual(["deleted", ...Array(4).fill("not_found")]);
  expect((await state(f)).audit).toHaveLength(1);
  expect(await state(other)).toEqual(before);
});

it.each(["vector", "audit"])(
  "rolls back the entire graph on a real %s write failure",
  async (failure) => {
    const f = await seed();
    const before = await state(f);
    const table = failure === "vector" ? "memory_embeddings" : "audit_log";
    const op = failure === "vector" ? "delete" : "insert";
    await t.sql`create function fail_purge_fixture() returns trigger language plpgsql as $$ begin
   raise exception 'forced purge failure'; end $$`;
    try {
      await t.sql.unsafe(
        `create trigger reject_purge before ${op} on ${table} for each row execute function fail_purge_fixture()`,
      );
      await expect(hardDeleteBelief(t.db, f.input)).rejects.toThrow("forced purge failure");
      expect(await state(f)).toEqual(before);
    } finally {
      await t.sql`drop function fail_purge_fixture() cascade`;
    }
  },
);

it("preserves deletion receipts across migration replay and cannot store value columns", async () => {
  const f = await seed();
  expect(await hardDeleteBelief(t.db, f.input)).toBe("deleted");
  const before = await state(f);
  expect(before.anchors).toEqual(f.versionIds);
  const ddl = readFileSync(
    new URL("../drizzle/0022_belief_deletions.sql", import.meta.url),
    "utf8",
  );
  for (const statement of ddl.split("--> statement-breakpoint")) await t.sql.unsafe(statement);
  expect(await state(f)).toEqual(before);
  const columns =
    await t.sql`select table_name,column_name from information_schema.columns where table_schema='public'
    and table_name in ('belief_deletions','retired_belief_versions') order by table_name,column_name`;
  expect(columns.map((c) => c.table_name + "." + c.column_name)).toEqual([
    "belief_deletions.belief_id",
    "belief_deletions.deleted_at",
    "belief_deletions.profile_dirty",
    "belief_deletions.project_id",
    "retired_belief_versions.belief_id",
    "retired_belief_versions.version_id",
  ]);
});

it("fails closed if a trace owned by a different project references the target", async () => {
  const f = await seed();
  const other = await seed();
  await t.sql`update resolution_traces set project_id=${other.projectId} where belief_id=${f.beliefId}`;
  const before = await state(f);
  await expect(hardDeleteBelief(t.db, f.input)).rejects.toMatchObject({ code: "23503" });
  expect(await state(f)).toEqual(before);
});

it("rolls back with an enclosing transaction", async () => {
  const f = await seed();
  const before = await state(f);
  await expect(
    t.db.transaction(async (tx) => {
      expect(await hardDeleteBelief(tx, f.input)).toBe("deleted");
      throw Error("cancel outer operation");
    }),
  ).rejects.toThrow("cancel outer operation");
  expect(await state(f)).toEqual(before);
});

const artifact = JSON.parse(
  readFileSync(new URL("../../../docs/openapi.json", import.meta.url), "utf8"),
);
const op = artifact.paths["/projects/{projectId}/beliefs/{id}"].delete;
const ajv = new Ajv({ strict: false, validateFormats: false });
ajv.addSchema({ components: artifact.components }, "contract");
const authToken = "hard-delete-offline-test-token-000000";
const headers = { authorization: "Bearer " + authToken, "content-type": "application/json" };
const body = JSON.stringify({ confirm: true });
let app: ReturnType<typeof buildApp>, base: string;
const logs: string[] = [];
beforeAll(async () => {
  app = buildApp({
    authToken,
    db: t.db,
    logStream: {
      write: (line) => {
        logs.push(String(line));
      },
    },
  });
  base = await app.listen({ host: "127.0.0.1", port: 0 });
});
afterAll(async () => {
  await app?.close();
});
const route = (f: Fixture, query = "?hard=true") =>
  `/projects/${f.projectId}/beliefs/${f.beliefId}${query}`;
const send = (f: Fixture, payload = body, query = "?hard=true") =>
  fetch(base + route(f, query), { method: "DELETE", headers, body: payload });
async function check(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-request-id")).toBeTruthy();
  const declared = op.responses[status];
  expect(declared).toBeDefined();
  if (status === 204) {
    expect(declared.content).toBeUndefined();
    expect(await response.text()).toBe("");
    return;
  }
  expect(response.headers.get("content-type")).toContain("application/problem+json");
  const schema = declared.content["application/problem+json"].schema;
  const problem = await response.json();
  expect(
    ajv.validate(
      JSON.parse(JSON.stringify(schema).replaceAll('"#/components/', '"contract#/components/')),
      problem,
    ),
  ).toBe(true);
  expect(problem).toMatchObject({ status, requestId: response.headers.get("x-request-id") });
  expect(JSON.stringify(problem)).not.toMatch(/private|secret-sentinel|audit_log|postgres/i);
}

it("propagates HTTP deletion through late evidence, replay traces and saved citations", async () => {
  const f = await seed(true, uuidv7(), "private-subject", true);
  const lateId = f.versionIds[2]!;
  const [original, , current, late] = f.observationIds;
  const before = await state(f);
  expect(before.vectors).toHaveLength(6);
  expect(before.versions).toMatchObject([
    { value: oldValue, source_observation_id: original },
    { value: newValue, source_observation_id: current },
    {
      value: lateValue,
      source_observation_id: late,
      supersedes_version_id: null,
      valid_to: expect.any(String),
    },
  ]);
  expect(JSON.stringify([before.belief, before.versions])).not.toContain("raw-evidence-only");
  expect(before.traces).toHaveLength(3);
  expect(JSON.stringify(before.traces)).not.toMatch(/private|raw-evidence-only|different/);

  const search = () =>
    retrieve(t.db, TEST_MASTER_KEY, f.projectId, "cobalt", {
      flagsSnapshot: {
        ...flagsSnapshot,
        flags: { ...flagsSnapshot.flags, read_time_resolution: true },
      },
      fusion: { mode: "rrf", threshold: 0.001 },
      readTimeResolution: true,
      memoryBudget: { maxTokens: 512, countTokens: (text: string) => text.length },
    });
  const initial = await search();
  const { memories } = answerMemories(initial, f.projectId);
  expect(memories).toMatchObject([{ value: newValue, belief_version_id: null }]);
  const trace = async () => {
    const [row] = await t.sql`select * from retrieval_traces where id=${initial.traceId}`;
    return row!;
  };
  const retained = await trace();
  expect(retained.candidates).toMatchObject([
    {
      beliefVersionId: f.versionIds[1],
      rankFusion: { mode: "rrf" },
      readTimeResolution: { status: "selected", memoryBudget: { contextPosition: 1 } },
    },
  ]);
  expect(retained.candidates[0].readTimeResolution.decisions).toContainEqual(
    expect.objectContaining({ observationId: late, reason: "late_evidence" }),
  );
  expect(JSON.stringify(retained)).not.toMatch(/private|raw-evidence-only|different/);

  // Keep the answer separate from the original Evidence, which intentionally survives.
  const conversation = uuidv7();
  const answer = uuidv7();
  await t.sql`insert into conversations(id,project_id) values(${conversation},${f.projectId})`;
  expect(
    await saveAnswer(t.db, conversation, answer, "saved answer", [
      {
        belief_id: f.beliefId,
        belief_version_id: lateId,
        subject: "private-subject",
        attribute: "engine",
        value: lateValue,
      },
      ...memories,
    ]),
  ).toBe(true);
  const [saved] = await t.sql`select memories from messages where id=${answer}`;
  expect(saved?.memories).toEqual([
    lateId,
    {
      kind: "observation_replay",
      belief_id: f.beliefId,
      anchor_version_id: f.versionIds[1],
      observation_id: current,
      evidence_id: expect.any(String),
    },
  ]);
  const history = async () => {
    const response = await fetch(`${base}/projects/${f.projectId}/conversations/${conversation}`, {
      headers,
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  expect(await history()).toMatchObject({
    messages: [{ memories: [{ value: lateValue }, { value: newValue }] }],
  });
  await check(await send(f), 204);
  const after = await history();
  expect(after).toMatchObject({
    messages: [{ raw_text: "saved answer", memories: [], deleted_memory_count: 2 }],
  });
  const serialized = JSON.stringify(after);
  expect(serialized).not.toMatch(/private|raw-evidence-only/);
  for (const id of [
    f.beliefId,
    ...f.versionIds,
    ...f.observationIds,
    saved!.memories[1].evidence_id,
  ])
    expect(serialized).not.toContain(id);
  expect(await state(f)).toMatchObject({
    belief: null,
    versions: null,
    vectors: null,
    traces: null,
    anchors: [...f.versionIds].sort(),
    retired: [...f.observationIds].sort(),
    deletion: { profile_dirty: true },
  });
  expect(await search()).toMatchObject({
    candidates: [],
    abstained: true,
    readTimeContext: { memories: [], abstained: true },
  });
  expect(await trace()).toEqual(retained);
});

it("executes the contract confirmation and only acknowledges a committed scoped purge", async () => {
  const f = await seed();
  const before = await state(f);
  expect(op?.operationId).toBe("hardDeleteBelief");
  expect(op.parameters).toContainEqual(
    expect.objectContaining({
      name: "hard",
      in: "query",
      required: true,
      schema: expect.objectContaining({ enum: ["true"] }),
    }),
  );
  expect(op.requestBody.required).toBe(true);
  const media = op.requestBody.content["application/json"];
  expect(ajv.validate(media.schema, media.example)).toBe(true);
  for (const input of [{}, { confirm: false }, { confirm: "true" }, { confirm: true, extra: 1 }])
    expect(ajv.validate(media.schema, input)).toBe(false);
  const other = await seed();
  await check(await send({ ...f, projectId: other.projectId }), 404);
  expect(await state(f)).toEqual(before);
  await check(
    await send({ ...f, beliefId: f.beliefId.toUpperCase() }, JSON.stringify(media.example)),
    204,
  );
  expect(await state(f)).toMatchObject({
    belief: null,
    versions: null,
    vectors: null,
    traces: null,
    deletion: { profile_dirty: true },
    audit: [{ action: "belief.hard_delete" }],
  });
  await check(await send(f), 404);
  expect((await state(f)).audit).toHaveLength(1);
  expect((await fetch(base + route(f, ""), { headers })).status).toBe(404);
  expect(
    (
      await fetch(base + route(f, "/restore"), {
        method: "POST",
        headers: { authorization: headers.authorization },
      })
    ).status,
  ).toBe(404);
});

it.each([
  ["missing switch", "", body],
  ["false", "?hard=false", body],
  ["numeric", "?hard=1", body],
  ["extra", "?hard=true&extra=1", body],
  ["repeated", "?hard=true&hard=true", body],
  ["missing confirmation", "?hard=true", "{}"],
  ["false confirmation", "?hard=true", '{"confirm":false}'],
  ["string", "?hard=true", '{"confirm":"true"}'],
  ["extra field", "?hard=true", '{"confirm":true,"secret-sentinel":1}'],
  ["duplicate", "?hard=true", '{"confirm":false,"confirm":true}'],
  ["escaped duplicate", "?hard=true", '{"confirm":false,"confir\\u006d":true}'],
  ["malformed", "?hard=true", "{secret-sentinel"],
  ["array", "?hard=true", '[{"confirm":true}]'],
] as const)("rejects %s without changing any deletion state", async (_, query, raw) => {
  const f = await seed();
  const before = await state(f);
  await check(await send(f, raw, query), 400);
  expect(await state(f)).toEqual(before);
});

it("rejects invalid paths, missing confirmation, non-JSON and oversized requests", async () => {
  const f = await seed();
  const before = await state(f);
  await check(await send({ ...f, projectId: "bad" }), 400);
  await check(await send({ ...f, beliefId: "bad" }), 400);
  const url = base + route(f);
  await check(await fetch(url, { method: "DELETE", headers }), 400);
  await check(
    await fetch(url, {
      method: "DELETE",
      headers: { ...headers, "content-type": "text/plain" },
      body,
    }),
    415,
  );
  await check(await requestOversizeHeaders(url, headers, 2 * 1024 * 1024, "DELETE"), 413);
  expect(await state(f)).toEqual(before);
});

it("serializes concurrent requests against a soft-deleted belief with only one audit", async () => {
  const f = await seed(false);
  await t.sql`update beliefs set status='deleted' where id=${f.beliefId}`;
  const results = await Promise.all([send(f), send(f), send(f)]);
  expect(results.map((r) => r.status).sort()).toEqual([204, 404, 404]);
  expect((await state(f)).audit).toHaveLength(1);
});

it("rolls back every side effect on audit failure and returns only a fixed problem", async () => {
  const f = await seed();
  const before = await state(f);
  await t.sql`alter table audit_log add constraint reject_hard_delete_fixture check (action<>'belief.hard_delete') not valid`;
  try {
    await check(await send(f), 500);
    expect(await state(f)).toEqual(before);
    expect(logs.join("")).not.toMatch(
      /secret-sentinel|private|reject_hard_delete_fixture|hard-delete-offline-test-token/,
    );
  } finally {
    await t.sql`alter table audit_log drop constraint reject_hard_delete_fixture`;
  }
});

it("runs auth and token admission before parsing or database access", async () => {
  let reads = 0;
  const db = new Proxy(t.db, {
    get() {
      reads++;
      throw Error("unexpected database access");
    },
  });
  const guarded = buildApp({
    authToken,
    db,
    rateLimit: { token: { capacity: 1, refillPerSecond: 0.001 } },
    logStream: { write: () => {} },
  });
  try {
    const addr = await guarded.listen({ host: "127.0.0.1", port: 0 });
    const f = await seed();
    const url = addr + route(f);
    await check(
      await fetch(url, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: "{",
      }),
      401,
    );
    await check(await fetch(url, { method: "DELETE", headers, body: "{}" }), 400);
    const denied = await fetch(url, { method: "DELETE", headers, body });
    await check(denied, 429);
    expect(denied.headers.get("retry-after")).toBeTruthy();
    expect(reads).toBe(0);
  } finally {
    await guarded.close();
  }
});

it("does not register destructive operations without authenticated database access", async () => {
  for (const opts of [{ auth: false, db: t.db }, { authToken }]) {
    const bare = buildApp(opts);
    try {
      await bare.ready();
      expect(bare.hasRoute({ method: "DELETE", url: "/projects/:projectId/beliefs/:id" })).toBe(
        false,
      );
    } finally {
      await bare.close();
    }
  }
});
