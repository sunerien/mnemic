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
import { durableModels } from "./fixtures/durable-models.js";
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
    models: { chat: "offline", extraction: "extract" },
  });
}, 180000);
afterAll(async () => {
  await t?.close();
});

async function seed() {
  const p = uuidv7(),
    c = uuidv7();
  await t.sql`insert into projects(id,name) values(${p},'managed decay')`;
  await t.sql`insert into conversations(id,project_id) values(${c},${p})`;
  async function add(type: "fact" | "progress", salience: number) {
    const b = uuidv7(),
      v = uuidv7(),
      o = uuidv7(),
      e = uuidv7();
    await t.sql`insert into messages(id,conversation_id,speaker,raw_text,msg_time) values(${e},${c},'user','offline',${start})`;
    await t.sql`insert into observations(id,project_id,type,subject,attribute,value,assertion_intent,source_type,authority,recorded_at,evidence_id)
      values(${o},${p},${type},${type},'database','"needle"','ASSERT','USER_EXPLICIT',60,${start},${e})`;
    await t.sql`insert into beliefs(id,project_id,subject,attribute,salience,created_at)
      values(${b},${p},${type},'database',${salience},${start})`;
    await t.sql`insert into belief_versions(id,belief_id,value,valid_from,recorded_from,source_observation_id)
      values(${v},${b},'"needle"',${start},${start},${o})`;
    await t.sql`update beliefs set current_version_id=${v} where id=${b}`;
    return v;
  }
  return { p, c, progress: await add("progress", 0.8), fact: await add("fact", 0.6) };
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
      const { revision } = FeatureFlagSnapshotSchema.parse(await (await request(flags)).json());
      const path = `/projects/${p}/recall`;
      const recall = async () => {
        const r = await request(path, { query: "needle" });
        expect(r.status).toBe(200);
        const raw = await r.json();
        const body = RecallResultSchema.parse(raw);
        expect(JSON.stringify(raw)).not.toContain("salienceDecay");
        expect(body.trace.reinforce_enabled).toBe(false);
        const snapshot = FeatureFlagSnapshotSchema.parse(body.trace.flags_snapshot);
        return { ...body, snapshot };
      };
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
