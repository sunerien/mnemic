import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { uuidv7 } from "uuidv7";
import { buildApp } from "../src/app.js";
import { createMemoryWorker } from "../src/tasks/memory-worker.js";
import { enqueueTask } from "../src/tasks/repository.js";
import { attachAuthority } from "../src/extraction/authority.js";
import { ingestCandidate } from "../src/ingest/ingest.js";
import { setupTestDb, type TestDb } from "./db-helper.js";
import { TEST_MASTER_KEY } from "./test-keys.js";

let t: TestDb;
const authToken = "profile-offline-bearer-000000000000";
const headers = { authorization: "Bearer " + authToken };
const models = vi.fn(() => {
  throw Error("unexpected model");
});
let app: ReturnType<typeof buildApp>, base: string;
beforeAll(async () => {
  t = await setupTestDb({ isolated: true });
  app = buildApp({
    db: t.db,
    authToken,
    masterKey: TEST_MASTER_KEY,
    providerFactory: { languageModel: models, embeddingModel: models },
    logStream: { write: () => {} },
  });
  base = await app.listen({ host: "127.0.0.1", port: 0 });
}, 180000);
afterAll(async () => {
  await app?.close();
  await t?.close();
  expect(models).not.toHaveBeenCalled();
});

async function project() {
  const p = uuidv7(),
    c = uuidv7();
  await t.sql`insert into projects(id,name) values(${p},'profile')`;
  await t.sql`insert into conversations(id,project_id) values(${c},${p})`;
  const write = async (
    attribute: string,
    value: string,
    profile = true,
    type: "decision" | "progress" = "decision",
  ) => {
    const e = uuidv7();
    await t.sql`insert into messages(id,conversation_id,speaker,raw_text,msg_time,extracted_at) values(${e},${c},'user','source-only',now(),now())`;
    const r = await ingestCandidate(
      t.db,
      p,
      attachAuthority({
        subject: "app",
        attribute,
        value,
        type,
        valid_time: "2026-01-01",
        time_precision: "DAY",
        time_confidence: 1,
        assertion_intent: "UPDATE",
        source_type: "USER_EXPLICIT",
        importance: 0.9,
        confidence: 0.9,
        entities: [],
        is_profile: profile,
      }),
      e,
    );
    return r.beliefId!;
  };
  const path = (id: string) => base + "/projects/" + p + "/beliefs/" + id;
  const queue = () =>
    enqueueTask(t.db, {
      projectId: p,
      type: "COMPILE_PROFILE",
      payload: {},
      idempotencyKey: uuidv7(),
    });
  const run = async () => {
    const worker = createMemoryWorker(
      t.db,
      TEST_MASTER_KEY,
      { projectId: p },
      {},
      { warn: () => {} },
    );
    const started = await worker.tick();
    await worker.stop(5000);
    return started;
  };
  return { p, write, path, queue, run };
}

it("the managed worker scans dirty projects and saves version references only", async () => {
  const { p, write, run } = await project();
  await write("database", "PostgreSQL");
  await write("password", "unrelated", false);
  expect(await run()).toBe(1);
  const [row] = await t.sql`select * from project_profiles where project_id=${p}`;
  expect(row?.revision).toBe(1);
  expect(row?.stack).toHaveLength(1);
  expect(JSON.stringify(row)).not.toMatch(/PostgreSQL|source-only|unrelated/);
  expect(await t.sql`select type,status from memory_tasks where project_id=${p}`).toMatchObject([
    { type: "COMPILE_PROFILE", status: "done" },
  ]);
  expect(await run()).toBe(0);
});

it("soft deletion and restoration both invalidate the profile without marking ordinary memories", async () => {
  const { p, write, path } = await project();
  const a = await write("database", "SQLite"),
    b = await write("other", "note", false);
  for (const op of ["delete", "restore"]) {
    await t.sql`update beliefs set profile_dirty=false where project_id=${p}`;
    for (const id of [a, b])
      expect((await fetch(path(id) + "/" + op, { method: "POST", headers })).status).toBe(200);
    expect(await t.sql`select id from beliefs where project_id=${p} and profile_dirty`).toEqual([
      { id: a },
    ]);
  }
});

it("a failed task receipt rolls back the version and dirty flag consumption", async () => {
  const { p, write, run, queue } = await project();
  await write("database", "SQLite");
  await queue();
  await t.sql`alter table memory_tasks add constraint fail_profile_receipt check(type<>'COMPILE_PROFILE' or status<>'done') not valid`;
  try {
    expect(await run()).toBeGreaterThan(0);
    expect(await t.sql`select id from project_profiles where project_id=${p}`).toHaveLength(0);
    expect(await t.sql`select profile_dirty from beliefs where project_id=${p}`).toMatchObject([
      { profile_dirty: true },
    ]);
    expect(
      await t.sql`select last_error_code from memory_tasks where project_id=${p}`,
    ).toContainEqual({ last_error_code: "HANDLER_FAILED" });
  } finally {
    await t.sql`alter table memory_tasks drop constraint fail_profile_receipt`;
  }
});

it("racing workers consume one dirty generation once and leave the next change claimable", async () => {
  const { p, write, run, queue } = await project();
  await write("database", "PostgreSQL");
  await Promise.all([queue(), queue()]);
  await Promise.all([run(), run()]);
  expect(await t.sql`select revision from project_profiles where project_id=${p}`).toEqual([
    { revision: 1 },
  ]);
  await write("database", "SQLite");
  await queue();
  await run();
  expect(
    await t.sql`select revision from project_profiles where project_id=${p} order by revision`,
  ).toEqual([{ revision: 1 }, { revision: 2 }]);
});
it("a DB-only app consumes profile work without model credentials", async () => {
  const { p, write } = await project();
  await write("database", "PostgreSQL");
  const local = buildApp({
    authToken,
    db: t.db,
    profileOnlyQueue: true,
    logStream: { write: () => {} },
  });
  try {
    await local.ready();
    await vi.waitFor(
      async () =>
        expect(await t.sql`select revision from project_profiles where project_id=${p}`).toEqual([
          { revision: 1 },
        ]),
      { timeout: 10000 },
    );
  } finally {
    await local.close();
  }
}, 15000);
