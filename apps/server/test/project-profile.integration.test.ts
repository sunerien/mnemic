import { Ajv } from "ajv";
import { createApiClient, ProjectProfileSchema } from "@mnemic/shared";
import { CompileReceipt } from "../src/contracts/profile.js";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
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

it("synchronizes only the published profile through the CLI and preserves manual instructions across sessions", async () => {
  const { p, write, run, queue } = await project();
  const root = await mkdtemp(join(tmpdir(), "mnemic-agents-"));
  const path = join(root, "AGENTS.md");
  const fixture = (name: string) => fileURLToPath(new URL(name, import.meta.url));
  async function sync() {
    const { stdout } = await promisify(execFile)(
      "python3",
      [
        fixture("./fixtures/cli-files-pty.py"),
        process.execPath,
        fixture("../node_modules/tsx/dist/cli.mjs"),
        fixture("../../cli/tsconfig.json"),
        fixture("../../cli/src/index.ts"),
        base,
        p,
        root,
        "agents",
      ],
      {
        env: {
          HOME: root,
          PATH: process.env.PATH,
          NO_COLOR: "1",
          TERM: "xterm-256color",
          MNEMIC_AUTH_TOKEN: authToken,
        },
        timeout: 45000,
      },
    );
    expect(JSON.parse(stdout)).toMatchObject({ exit_code: 0 });
    return readFile(path, "utf8");
  }
  try {
    await write("database", "SQLite");
    await write("private", "non-profile-secret", false);
    expect(await run()).toBe(1);
    await write("database", "PostgreSQL");
    const original = await sync();
    expect(original).toContain("SQLite");
    expect(original).not.toMatch(/non-profile-secret|PostgreSQL/);
    const download = await fetch(base + "/v1/projects/" + p + "/agents-md", { headers });
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toContain("text/markdown");
    expect(download.headers.get("content-disposition")).toContain("AGENTS.md");
    expect(download.headers.get("cache-control")).toBe("no-store");
    const markdown = await download.text();
    expect(markdown).toBe(original);
    expect(
      ajv.validate(
        spec.paths["/v1/projects/{projectId}/agents-md"].get.responses[200].content["text/markdown"]
          .schema,
        markdown,
      ),
    ).toBe(true);
    const audit = await fetch(base + "/v1/audit-log?project_id=" + p + "&action=profile.export", {
      headers,
    });
    expect(await audit.json()).toMatchObject({
      items: [
        {
          actor: "server",
          target: p,
          decision: "prepared",
          meta: { project_id: p, revision: 1, version: 1 },
        },
      ],
    });
    const client = createApiClient({ baseUrl: base, token: authToken });
    expect(await client.downloadAgentsDocument(p)).toBe(markdown);
    await writeFile(path, "# Project rules\n" + original + "\nManual rule.  ");
    // The first and second sync can share a scheduler bucket. Explicitly request a fresh compilation.
    await queue();
    await run();
    const updated = await sync();
    expect(updated).toContain("PostgreSQL");
    expect(updated).not.toMatch(/SQLite|non-profile-secret/);
    expect(updated.startsWith("# Project rules\n")).toBe(true);
    expect(updated.endsWith("\nManual rule.  ")).toBe(true);
    const events =
      await t.sql`select * from audit_log where meta->>'project_id'=${p} and action='tool.write_file' and decision='succeeded'`;
    expect(events).toHaveLength(2);
    expect(JSON.stringify(events)).not.toMatch(/Manual rule|PostgreSQL|AGENTS\.md/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 100000);

it("checks scope and requires a published profile and successful audit before download", async () => {
  const { p, write, run } = await project();
  const url = base + "/v1/projects/" + p + "/agents-md";
  expect((await fetch(url)).status).toBe(401);
  expect((await fetch(url + "?revision=1", { headers })).status).toBe(400);
  expect((await fetch(base + "/v1/projects/" + uuidv7() + "/agents-md", { headers })).status).toBe(
    404,
  );
  expect((await fetch(url, { headers })).status).toBe(409);
  await write("database", "private-export-value");
  await run();
  await t.sql`alter table audit_log add constraint reject_profile_export check(action<>'profile.export') not valid`;
  try {
    const failure = await fetch(url, { headers });
    expect(failure.status).toBe(500);
    expect(await failure.text()).not.toContain("private-export-value");
    expect(failure.headers.has("content-disposition")).toBe(false);
  } finally {
    await t.sql`alter table audit_log drop constraint reject_profile_export`;
  }
  expect(
    await t.sql`select id from audit_log where target=${p} and action='profile.export'`,
  ).toHaveLength(0);
});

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
  const { p, write, path } = await project();
  const id = await write("database", "PostgreSQL");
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
    expect((await fetch(path(id) + "/correct", post({ value: "SQLite" }))).status).toBe(200);
    await vi.waitFor(
      async () => {
        const rows =
          await t.sql`select revision from project_profiles where project_id=${p} order by revision`;
        expect(rows).toEqual([{ revision: 1 }, { revision: 2 }]);
      },
      { timeout: 15000, interval: 150 },
    );
    expect(await request(p)).toMatchObject({ revision: 2, entries: [{ value: "SQLite" }] });
  } finally {
    await local.close();
  }
}, 30000);

const spec = JSON.parse(
  readFileSync(new URL("../../../docs/openapi.json", import.meta.url), "utf8"),
);
const ajv = new Ajv({ strict: false, validateFormats: false });
ajv.addSchema({ components: spec.components }, "profile");
const endpoint = (p: string) => base + "/v1/projects/" + p + "/profile";
async function request(p: string, suffix = "", status = 200, options?: RequestInit) {
  const res = await fetch(endpoint(p) + suffix, { headers, ...options });
  expect(res.status).toBe(status);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const data = await res.json();
  const key = "/v1/projects/{projectId}/profile" + suffix.split("?")[0];
  const op = spec.paths[key][options?.method === "POST" ? "post" : "get"];
  const schema =
    op.responses[status].content[status >= 400 ? "application/problem+json" : "application/json"]
      .schema;
  expect(
    ajv.validate(
      JSON.parse(JSON.stringify(schema).replaceAll('"#/components/', '"profile#/components/')),
      data,
    ),
    JSON.stringify(ajv.errors),
  ).toBe(true);
  return data;
}
const post = (body: unknown) => ({
  method: "POST",
  headers: { ...headers, "content-type": "application/json" },
  body: JSON.stringify(body),
});

it("keeps a published document until the next task, then resolves history without leaking purged sources", async () => {
  const { p, write, path, run } = await project();
  expect(await request(p)).toEqual({
    project_id: p,
    revision: 0,
    compiled_at: null,
    entries: [],
    unavailable_count: 0,
  });
  const id = await write("database", "PostgreSQL");
  await write("milestone", "deployed", true, "progress");
  await write("open issues", "tests");
  await write("command", "pnpm test");
  await write("private", "ordinary only", false);
  expect(await request(p)).toMatchObject({ entries: [] });
  await run();
  const v1 = ProjectProfileSchema.parse(await request(p));
  expect(v1.revision).toBe(1);
  expect(v1.entries).toMatchObject([
    { section: "stack", belief_id: id, value: "PostgreSQL" },
    { section: "progress", value: "deployed" },
    { section: "issues", value: "tests" },
    { section: "other", value: "pnpm test" },
  ]);
  expect((await fetch(path(id) + "/correct", post({ value: "SQLite" }))).status).toBe(200);
  expect(await t.sql`select profile_dirty from beliefs where id=${id}`).toMatchObject([
    { profile_dirty: true },
  ]);
  expect(await request(p)).toEqual(v1);
  const job = CompileReceipt.parse(await request(p, "/compile", 202, post({ confirm: true })));
  await run();
  expect(
    await t.sql`select status from memory_tasks where id=${job.task_id} and project_id=${p} and type='COMPILE_PROFILE'`,
  ).toMatchObject([{ status: "done" }]);
  const v2 = ProjectProfileSchema.parse(await request(p));
  expect(v2.revision).toBe(2);
  expect(v2.entries[0]?.value).toBe("SQLite");
  expect(await request(p, "?revision=1")).toEqual(v1);
  const page = await request(p, "/versions?limit=1");
  expect(page).toEqual({
    project_id: p,
    versions: [{ revision: 2, compiled_at: v2.compiled_at }],
    next_before: 2,
  });
  expect(await request(p, "/versions?before=2")).toMatchObject({
    versions: [{ revision: 1 }],
    next_before: null,
  });
  expect(
    (await fetch(path(id) + "?hard=true", { ...post({ confirm: true }), method: "DELETE" })).status,
  ).toBe(204);
  for (const suffix of ["", "?revision=1"]) {
    const masked = await request(p, suffix);
    expect(masked).toMatchObject({ unavailable_count: 1 });
    expect(JSON.stringify(masked)).not.toMatch(/PostgreSQL|SQLite|database|ordinary only/);
    expect(JSON.stringify(masked)).not.toContain(id);
  }
  expect(
    await t.sql`select profile_dirty from belief_deletions where belief_id=${id}`,
  ).toMatchObject([{ profile_dirty: true }]);
  await request(p, "/compile", 202, post({ confirm: true }));
  await run();
  const v3 = ProjectProfileSchema.parse(await request(p));
  expect(v3).toMatchObject({ revision: 3, unavailable_count: 0 });
  expect(v3.entries).toEqual(v2.entries.slice(1));
  expect(
    await t.sql`select profile_dirty from belief_deletions where belief_id=${id}`,
  ).toMatchObject([{ profile_dirty: false }]);
  expect(await t.sql`select id from model_usage where project_id=${p}`).toHaveLength(0);
});

it("does not dereference foreign, ordinary or inactive references even in a stored profile", async () => {
  const { p, write, path, run } = await project(),
    other = await project();
  const id = await write("database", "hidden"),
    otherId = await other.write("database", "foreign");
  const normal = await write("hidden", "ordinary", false);
  await run();
  await t.sql`update project_profiles set stack=stack || array(select current_version_id from beliefs where id in (${otherId},${normal})) where project_id=${p}`;
  expect((await fetch(path(id) + "/delete", { method: "POST", headers })).status).toBe(200);
  expect(await request(p)).toMatchObject({ unavailable_count: 3, entries: [] });
  expect(await request(other.p)).toMatchObject({ revision: 0, entries: [] });
  await request(other.p, "?revision=1", 404);
});

it("requires auth before malformed JSON, rejects unknown options and keeps invalid requests off the queue", async () => {
  const { p } = await project();
  for (const suffix of ["", "/versions", "/compile"]) {
    const res = await fetch(
      endpoint(p) + suffix,
      suffix === "/compile"
        ? { method: "POST", headers: { "content-type": "application/json" }, body: "{" }
        : {},
    );
    expect(res.status).toBe(401);
  }
  for (const suffix of [
    "?revision=0",
    "?revision=1&revision=2",
    "?other=1",
    "/versions?before=x",
    "/versions?limit=51",
  ])
    await request(p, suffix, 400);
  await request("bad-id", "", 400);
  await request(uuidv7(), "", 404);
  await request(uuidv7(), "/versions", 404);
  await request(uuidv7(), "/compile", 404, post({ confirm: true }));
  await request(p, "/compile", 400, post({ confirm: false }));
  await request(p, "/compile", 400, post({ confirm: true, project_id: p }));
  expect(await t.sql`select id from memory_tasks where project_id=${p}`).toHaveLength(0);
});
