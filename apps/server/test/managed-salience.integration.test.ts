import { beforeAll, afterAll, expect, it, vi } from "vitest";
import { uuidv7 } from "uuidv7";
import { RecallResultSchema } from "@mnemic/shared/memory";
import { ChatReplySchema } from "@mnemic/shared/chat";
import { DEFAULT_FEATURE_FLAGS, FeatureFlagSnapshotSchema } from "@mnemic/shared/flags";
import { waitForChatJobs } from "../src/chat/jobs.js";
import { buildApp } from "../src/app.js";
import { createProvider } from "../src/providers/repository.js";
import { resolveStartupRetrievalBindings } from "../src/retrieval/startup-binding.js";
import { setupTestDb, type TestDb } from "./db-helper.js";
import { candidate, durableModels } from "./fixtures/durable-models.js";
import { TEST_MASTER_KEY } from "./test-keys.js";

const start = "2026-01-01T00:00:00.000Z";
const week = "2026-01-08T00:00:00.000Z";
const token = "offline-salience-token-00000000000000";
const profile = {
  fusion: {
    mode: "weighted",
    weights: { keyword: 1, vector: 0, entity: 0, time: 0 },
    threshold: 0.1,
  },
  rerankerProvider: {},
  salienceDecay: { halfLifeDays: { decision: 28, preference: 14, progress: 7 }, weight: 0.5 },
};
let t: TestDb;
beforeAll(async () => {
  t = await setupTestDb({ isolated: true });
  await createProvider(t.db, TEST_MASTER_KEY, {
    name: "offline",
    protocol: "openai-compatible",
    baseUrl: "http://example.invalid/v1",
    apiKey: "offline-fake-key",
    models: { chat: "offline", extraction: "extract", embedding: "embed" },
  });
}, 180000);
afterAll(async () => {
  await t?.close();
});

async function seed(at = start, value = "needle") {
  const p = uuidv7(),
    c = uuidv7();
  await t.sql`insert into projects(id,name) values(${p},'managed decay')`;
  await t.sql`insert into conversations(id,project_id) values(${c},${p})`;
  async function add(type: "fact" | "progress", salience: number) {
    const b = uuidv7(),
      v = uuidv7(),
      o = uuidv7(),
      e = uuidv7();
    await t.sql`insert into messages(id,conversation_id,speaker,raw_text,msg_time,extracted_at) values(${e},${c},'user',${value},${at},${at})`;
    await t.sql`insert into observations(id,project_id,type,subject,attribute,value,assertion_intent,source_type,authority,recorded_at,evidence_id)
      values(${o},${p},${type},${type},'database',${JSON.stringify(value)}::jsonb,'ASSERT','USER_EXPLICIT',60,${at},${e})`;
    await t.sql`insert into beliefs(id,project_id,subject,attribute,salience,confidence,created_at)
      values(${b},${p},${type},'database',${salience},0.6,${at})`;
    await t.sql`insert into belief_versions(id,belief_id,value,valid_from,recorded_from,source_observation_id)
      values(${v},${b},${JSON.stringify(value)}::jsonb,${at},${at},${o})`;
    await t.sql`update beliefs set current_version_id=${v} where id=${b}`;
    return v;
  }
  return { p, c, progress: await add("progress", 0.8), fact: await add("fact", 0.6) };
}

function client(base: string, p: string, replay: boolean) {
  const request = (path: string, payload?: unknown, method = "POST") =>
    fetch(base + path, {
      method: payload ? method : "GET",
      headers: {
        authorization: "Bearer " + token,
        ...(payload ? { "content-type": "application/json" } : {}),
      },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    });
  const flags = "/v1/config/flags";
  const put = (revision: number, decay: boolean) =>
    request(
      flags,
      {
        expected_revision: revision,
        flags: {
          ...DEFAULT_FEATURE_FLAGS,
          retrieval_vector: false,
          decay,
          read_time_resolution: replay,
        },
      },
      "PUT",
    );
  const path = `/projects/${p}/recall`;
  const recall = async (query = "needle") => {
    const r = await request(path, { query });
    expect(r.status).toBe(200);
    const raw = await r.json();
    const body = RecallResultSchema.parse(raw);
    expect(JSON.stringify(raw)).not.toContain("salienceDecay");
    expect(body.trace.reinforce_enabled).toBe(false);
    const snapshot = FeatureFlagSnapshotSchema.parse(body.trace.flags_snapshot);
    return { ...body, snapshot };
  };
  return { request, flags, path, put, recall };
}

it.each([false, true])(
  "managed decay refreshes the clock per HTTP request without mutating beliefs (replay=%s)",
  async (replay) => {
    const { p, c, progress, fact } = await seed();
    const model = durableModels();
    model.output([]);
    const bindings = resolveStartupRetrievalBindings(
      JSON.stringify({
        ...profile,
        ...(replay ? { chatReadTimeResolution: true, recallReadTimeResolution: true } : {}),
      }),
      { databaseConfigured: true, masterKey: TEST_MASTER_KEY },
    );
    const app = buildApp({
      db: t.db,
      masterKey: TEST_MASTER_KEY,
      authToken: token,
      providerFactory: model.factory,
      modelDailyCallLimit: 100,
      ...bindings,
    });
    const rows = () => t.sql`select * from beliefs where project_id=${p} order by id`;
    const before = await rows();
    vi.stubEnv("MNEMIC_READ_REINFORCE", undefined);
    try {
      const base = await app.listen({ host: "127.0.0.1", port: 0 });
      const { request, flags, path, put, recall } = client(base, p, replay);
      const { revision } = FeatureFlagSnapshotSchema.parse(await (await request(flags)).json());
      expect(
        (await request(path, { query: "needle", salienceDecay: profile.salienceDecay })).status,
      ).toBe(400);
      expect((await put(revision, false)).status).toBe(200);
      const off = await recall();
      expect(off.candidates).toMatchObject([{ fusedScore: 1 }, { fusedScore: 1 }]);
      const update = await put(off.snapshot.revision, true);
      expect(update.status).toBe(200);
      expect(update.headers.get("cache-control")).toBe("no-store");
      expect((await put(off.snapshot.revision, true)).status).toBe(409);
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(start) });
      const fresh = await recall();
      expect(fresh.candidates).toMatchObject([
        { beliefVersionId: progress, fusedScore: 0.9 },
        { beliefVersionId: fact, fusedScore: 0.8 },
      ]);
      vi.setSystemTime(new Date(week));
      const aged = await recall();
      expect(aged.candidates).toMatchObject([
        { beliefVersionId: fact, fusedScore: 0.8 },
        { beliefVersionId: progress, fusedScore: 0.7 },
      ]);
      expect(aged.snapshot.flags.decay).toBe(true);
      const audit =
        await t.sql`select meta from audit_log where action='flags.update' and meta->>'previous_revision'=${String(off.snapshot.revision)}`;
      expect(audit).toMatchObject([
        {
          meta: {
            before: { decay: false },
            after: { decay: true },
            revision: aged.snapshot.revision,
          },
        },
      ]);
      if (replay)
        expect(aged.read_time_context?.memories[0]?.provenance.anchor_version_id).toBe(fact);
      else expect(aged).not.toHaveProperty("read_time_context");
      for (const suffix of ["", "/stream"]) {
        const r = await request(`/projects/${p}/conversations/${c}/messages${suffix}`, {
          text: "needle",
        });
        expect(r.status).toBe(200);
        const reply = suffix
          ? (await r.text())
              .split("\n")
              .filter((s) => s.startsWith("data:"))
              .map((s) => JSON.parse(s.slice(5)))
              .find((e) => e.type === "finish")
          : ChatReplySchema.parse(await r.json());
        expect(reply.memories[0]).toMatchObject(
          replay
            ? { belief_version_id: null, provenance: { anchor_version_id: fact } }
            : { belief_version_id: fact },
        );
      }
      await waitForChatJobs();
      const traces =
        await t.sql`select id,candidates,flags_snapshot,reinforce_enabled from retrieval_traces where project_id=${p}`;
      expect(traces).toHaveLength(5);
      for (const row of traces) {
        if (row.id === off.trace.id) {
          expect(row.candidates[0]).not.toHaveProperty("salienceDecay");
          continue;
        }
        expect(row.flags_snapshot).toEqual(aged.snapshot);
        expect(row.reinforce_enabled).toBe(false);
        const first = row.id === fresh.trace.id;
        expect(row.candidates[first ? 0 : 1]).toMatchObject({
          beliefVersionId: progress,
          salienceDecay: {
            asOf: first ? start : week,
            elapsedDays: first ? 0 : 7,
            projected: first ? 0.8 : 0.4,
            weight: 0.5,
            halfLifeDays: 7,
          },
        });
      }
      expect((await put(aged.snapshot.revision, false)).status).toBe(200);
      expect((await recall()).candidates).toMatchObject([{ fusedScore: 1 }, { fusedScore: 1 }]);
      expect(await rows()).toEqual(before);
      expect(model.embedding).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      await app.close();
    }
  },
);

it("only new confirmation restores managed recall rank before the current version expires", async () => {
  const created = new Date(Date.now() - 7 * 86400000);
  const { p, c, progress, fact } = await seed(created.toISOString(), "needle original");
  const models = durableModels();
  const app = buildApp({
    db: t.db,
    masterKey: TEST_MASTER_KEY,
    authToken: token,
    modelDailyCallLimit: 100,
    providerFactory: models.factory,
    extractionQueue: { projectId: p, pollMs: 10 },
    ...resolveStartupRetrievalBindings(JSON.stringify(profile), {
      databaseConfigured: true,
      masterKey: TEST_MASTER_KEY,
    }),
  });
  vi.stubEnv("MNEMIC_READ_REINFORCE", undefined);
  try {
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    const { request, flags, put, recall } = client(base, p, false);
    const { revision } = FeatureFlagSnapshotSchema.parse(await (await request(flags)).json());
    expect((await put(revision, true)).status).toBe(200);
    const state = async () => {
      const [row] =
        await t.sql`select current_version_id,evidence_count,confidence::float8,salience::float8,last_confirmed_at::text
         from beliefs where project_id=${p} and subject='progress'`;
      return row!;
    };
    const rank = async (first: string, second: string, score: number, projected: number) => {
      const result = await recall();
      expect(result.candidates.map((item) => item.beliefVersionId)).toEqual([first, second]);
      const current = first === fact ? second : first;
      const [trace] =
        await t.sql`select candidates from retrieval_traces where id=${result.trace.id} and project_id=${p}`;
      // The DB confirmation and the HTTP read are a few milliseconds apart.
      expect(result.candidates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ beliefVersionId: fact, fusedScore: 0.8 }),
          expect.objectContaining({
            beliefVersionId: current,
            fusedScore: expect.closeTo(score, 4),
          }),
        ]),
      );
      expect(trace!.candidates).toContainEqual(
        expect.objectContaining({
          beliefVersionId: current,
          salienceDecay: expect.objectContaining({ projected: expect.closeTo(projected, 4) }),
        }),
      );
    };
    const send = async (text: string, output: ReturnType<typeof candidate>[], turn: number) => {
      models.output(output);
      const response = await request(`/projects/${p}/conversations/${c}/messages`, { text });
      expect(response.status).toBe(200);
      const answer = ChatReplySchema.parse(await response.json());
      await vi.waitFor(
        async () => {
          const tasks =
            await t.sql`select status from memory_tasks where project_id=${p} and type='EXTRACT'`;
          expect(tasks).toHaveLength(turn);
          expect(tasks.every((task) => task.status === "done")).toBe(true);
        },
        { timeout: 5000 },
      );
      return answer;
    };

    const initial = await state();
    expect(initial).toMatchObject({
      confidence: 0.6,
      salience: 0.8,
      evidence_count: 1,
      last_confirmed_at: null,
    });
    vi.useFakeTimers({ toFake: ["Date"], now: created });
    try {
      await rank(progress, fact, 0.9, 0.8);
    } finally {
      vi.useRealTimers();
    }
    await rank(fact, progress, 0.7, 0.4);
    const read = await send("needle", [], 1);
    expect(read.memories.map((m) => m.belief_version_id)).toEqual([fact, progress]);
    await rank(fact, progress, 0.7, 0.4);
    expect(await state()).toEqual(initial);

    const update = candidate({
      type: "progress",
      subject: "progress",
      value: "needle replacement",
      valid_time: new Date().toISOString(),
      importance: 1,
      confidence: 0.6,
      assertion_intent: "UPDATE",
    });
    await send("Change progress to needle replacement", [update], 2);
    const replaced = await state();
    expect(replaced.current_version_id).not.toBe(progress);
    expect(replaced).toEqual({
      ...initial,
      current_version_id: replaced.current_version_id,
      evidence_count: 2,
    });
    await rank(fact, replaced.current_version_id, 0.7, 0.4);

    await send("I confirm needle replacement", [{ ...update, assertion_intent: "ASSERT" }], 3);
    const confirmed = await state();
    expect(confirmed).toEqual({
      ...replaced,
      confidence: 0.7,
      evidence_count: 3,
      last_confirmed_at: expect.any(String),
    });
    const confirmations = await t.sql`select o.recorded_at = b.last_confirmed_at as matched
      from resolution_traces r join observations o on o.id=r.observation_id
      join beliefs b on b.id=r.belief_id
      where b.project_id=${p} and r.relation='strengthen'`;
    expect(confirmations).toEqual([{ matched: true }]);
    await rank(replaced.current_version_id, fact, 0.9, 0.8);
    expect((await recall("replacement")).candidates.map((item) => item.beliefVersionId)).toEqual([
      confirmed.current_version_id,
    ]);
    expect(await state()).toEqual(confirmed);

    // Set a real validity boundary without touching the active pointer or closing recorded time.
    await t.sql`update belief_versions set valid_to=statement_timestamp() where id=${confirmed.current_version_id}`;
    const expired = await recall("replacement");
    expect(expired).toMatchObject({
      abstained: true,
      candidates: [],
      trace: {
        candidate_count: 0,
        candidates: [],
        flags_snapshot: { flags: { retrieval_time: false, decay: true } },
      },
    });
    expect((await recall()).candidates.map((item) => item.beliefVersionId)).toEqual([fact]);
    expect(await state()).toEqual(confirmed);
  } finally {
    vi.unstubAllEnvs();
    await app.close();
  }
});
