import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uuidv7 } from "uuidv7";
import { providerConfigs } from "../src/db/schema.js";
import type { ResolutionTraceRecord } from "../src/resolver/types.js";
import { decideRelation } from "../src/resolver/policies.js";
import { DbResolutionTraceWriter } from "../src/resolver/trace-writer.js";
import { encrypt } from "../src/providers/crypto.js";
import { ingestCandidate } from "../src/ingest/ingest.js";
import type { CandidateWithAuthority } from "../src/extraction/authority.js";
import { setupTestDb, type TestDb } from "./db-helper.js";
import { TEST_MASTER_KEY } from "./test-keys.js";
import { buildApp } from "../src/app.js";

describe("resolution_traces 落库（#18，决策 11）", () => {
  let t: TestDb;
  let projectId: string;

  beforeAll(async () => {
    t = await setupTestDb({ isolated: true });
    projectId = uuidv7();
    await t.sql`insert into projects (id, name) values (${projectId}, 'trace-persist')`;
  }, 180_000);
  afterAll(async () => {
    await t.close();
  });

  const mkMessage = async () => {
    const cid = uuidv7();
    await t.sql`insert into conversations (id, project_id) values (${cid}, ${projectId})`;
    const mid = uuidv7();
    await t.sql`insert into messages (id, conversation_id, speaker, raw_text, msg_time)
      values (${mid}, ${cid}, 'user', '原始文本', now())`;
    return mid;
  };

  const mkCandidate = (over: Partial<CandidateWithAuthority> = {}): CandidateWithAuthority => ({
    type: "decision",
    subject: `tr-${uuidv7().slice(0, 8)}`,
    attribute: "db",
    value: "MySQL",
    valid_time: "2026-09-01",
    time_precision: "DAY",
    time_confidence: 0.95,
    assertion_intent: "ASSERT",
    source_type: "USER_EXPLICIT",
    importance: 0.8,
    confidence: 0.8,
    entities: [],
    is_profile: false,
    authority: 60,
    reliability: 0.95,
    ...over,
  });

  it("每次消解落一条完整记录（supersede：引用/四态/置信前后/policies/resolver_version）", async () => {
    const subject = `tr-full-${uuidv7().slice(0, 8)}`;
    const first = await ingestCandidate(
      t.db,
      projectId,
      mkCandidate({ subject, value: "MySQL" }),
      await mkMessage(),
    );
    const second = await ingestCandidate(
      t.db,
      projectId,
      mkCandidate({
        subject,
        value: "PostgreSQL",
        valid_time: "2026-09-10",
        assertion_intent: "UPDATE",
      }),
      await mkMessage(),
    );
    const rows = await t.sql`select * from resolution_traces where belief_id = ${first.beliefId}`;
    expect(rows).toHaveLength(1);
    const tr = rows[0]!;
    expect(tr.observation_id).toBe(second.observationId);
    expect(tr.relation).toBe("supersede");
    expect(tr.previous_version_id).not.toBeNull();
    expect(tr.result_version_id).toBe(
      second.relation === "supersede" ? tr.result_version_id : null,
    );
    expect(Number(tr.confidence_before)).toBeCloseTo(0.8);
    expect(Number(tr.confidence_after)).toBeCloseTo(0.8);
    expect(tr.policies.detail.reason).toBe("temporal");
    expect(tr.resolver_version).toBeTruthy();
    // 创建（created）不是消解，不应有 trace
    const all =
      await t.sql`select count(*)::int as c from resolution_traces where belief_id = ${first.beliefId}`;
    expect(all[0]!.c).toBe(1);
  });

  it("strengthen 也落记录（四态中任意一种都算消解）", async () => {
    const subject = `tr-str-${uuidv7().slice(0, 8)}`;
    const first = await ingestCandidate(
      t.db,
      projectId,
      mkCandidate({ subject, value: "Redis" }),
      await mkMessage(),
    );
    await ingestCandidate(
      t.db,
      projectId,
      mkCandidate({ subject, value: "redis" }),
      await mkMessage(),
    );
    const rows =
      await t.sql`select relation from resolution_traces where belief_id = ${first.beliefId}`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.relation).toBe("strengthen");
  });

  it("表结构无内容快照列（value/raw_text 等正文一律经 FK 回查）", async () => {
    const cols = await t.sql`
      select column_name from information_schema.columns
      where table_name = 'resolution_traces' and table_schema = 'public'`;
    const names = cols.map((c) => c.column_name);
    for (const forbidden of ["value", "raw_text", "content", "snapshot_value"]) {
      expect(names).not.toContain(forbidden);
    }
  });

  const marker = "private-memory-value";

  it.each([
    ["strengthen", marker, "ASSERT", "2026-09-01"],
    ["extend", marker + "-more", "ASSERT", "2026-09-02"],
    ["weaken", "replacement", "UPDATE", "2026-08-01"],
    ["supersede", "replacement", "UPDATE", "2026-09-02"],
    ["ignore", "replacement", "ASSERT", "2026-09-02"],
    ["retract", marker, "RETRACT", "2026-09-02"],
  ] as const)(
    "persists only the original %s decision despite nested extras",
    async (action, value, intent, date) => {
      const subject = uuidv7();
      const first = await ingestCandidate(
        t.db,
        projectId,
        mkCandidate({ subject, value: marker }),
        await mkMessage(),
      );
      const writer = new DbResolutionTraceWriter(t.db);
      let original: unknown;
      await ingestCandidate(
        t.db,
        projectId,
        mkCandidate({
          subject,
          value,
          assertion_intent: intent,
          valid_time: date,
        }),
        await mkMessage(),
        {
          traceWriter: {
            async write(record) {
              original = structuredClone(record.policies);
              // Simulate a future producer accidentally attaching source text at any depth.
              const polluted = JSON.parse(
                JSON.stringify(record.policies, (_key, item) =>
                  item && typeof item === "object" ? { ...item, evidence: marker } : item,
                ),
              );
              await writer.write({ ...record, policies: polluted });
            },
          },
        },
      );
      const rows = await t.sql`select * from resolution_traces where belief_id = ${first.beliefId}`;
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.relation ?? row.policies.intent.action).toBe(action);
      expect(row.policies).toEqual(original);
      expect(JSON.stringify(row)).not.toContain(marker);
    },
  );

  async function writePolicy(
    policies: Record<string, unknown>,
    afterDispatch?: (record: ResolutionTraceRecord) => void,
  ) {
    const first = await ingestCandidate(
      t.db,
      projectId,
      mkCandidate({ subject: uuidv7() }),
      await mkMessage(),
    );
    if (!first.beliefId || !first.observationId) throw Error("missing fixture");
    const record: ResolutionTraceRecord = {
      projectId,
      beliefId: first.beliefId,
      observationId: first.observationId,
      previousVersionId: null,
      resultVersionId: null,
      relation: null,
      confidenceBefore: null,
      confidenceAfter: null,
      resolverVersion: "0.2.0",
      policies,
    };
    const pending = new DbResolutionTraceWriter(t.db).write(record);
    afterDispatch?.(record);
    await pending;
    const rows = await t.sql`select * from resolution_traces where belief_id = ${first.beliefId}`;
    expect(rows).toHaveLength(1);
    return rows[0]!;
  }

  it("copies decisions before the provider lookup yields", async () => {
    const intent = { action: "ignore", intent: "ASSERT" };
    const row = await writePolicy({ intent }, () => {
      intent.intent = "UPDATE";
    });
    expect(row.policies).toEqual({ intent: { action: "ignore", intent: "ASSERT" } });
  });

  it("captures the resolver version before the provider lookup yields", async () => {
    const row = await writePolicy({}, (record) => {
      record.resolverVersion = marker;
    });
    expect(row.resolver_version).toBe("0.2.0");
  });

  const { detail } = decideRelation({
    incomingAuthority: 60,
    currentAuthority: 60,
    currentValidFrom: new Date(0),
    incomingValidFrom: new Date(1),
    currentValidTo: null,
    valueRelation: "conflict",
  });
  const proceed = { action: "proceed" };
  it.each([
    { intent: { action: "ignore", intent: marker } },
    { intent: { action: "retract", intent: { value: marker } } },
    { intent: { action: marker } },
    { intent: proceed, detail: { ...detail, reason: marker } },
    { intent: proceed, detail: { ...detail, authority: { ...detail.authority, verdict: marker } } },
    {
      intent: proceed,
      detail: { ...detail, temporal: { ...detail.temporal, currentValidFrom: marker } },
    },
    { intent: proceed, detail: { ...detail, conflict: { valueRelation: marker } } },
  ])("drops malformed policy data without dropping the trace %#", async (policies) => {
    const row = await writePolicy(policies);
    expect(row.policies).toEqual({});
    expect(JSON.stringify(row)).not.toContain(marker);
  });

  it("never copies structured extraction model data or substitutes another provider", async () => {
    const ids = [uuidv7(), uuidv7()];
    try {
      await t.db.insert(providerConfigs).values(
        ids.map((id, index) => ({
          id,
          name: id,
          protocol: "openai-compatible" as const,
          baseUrl: "https://example.invalid",
          apiKeyEncrypted: encrypt("sk-fake", TEST_MASTER_KEY),
          createdAt: new Date(2020, 0, index + 1),
          models: { extraction: index === 0 ? { value: marker } : "other-model" },
        })),
      );
      const row = await writePolicy({});
      expect(row.model_snapshot).toBeNull();
      expect(JSON.stringify(row)).not.toContain(marker);
    } finally {
      await t.sql`delete from provider_configs where id in ${t.sql(ids)}`;
    }
  });

  it("model_snapshot：配置 extraction 槽位后含 provider+model；未配置时为 null", async () => {
    // 未配置 → null（前面的用例均未配置 provider，抽查一条）
    const before = await t.sql`select model_snapshot from resolution_traces
      where project_id = ${projectId} order by created_at limit 1`;
    expect(before[0]!.model_snapshot).toBeNull();
    // 配置 extraction 槽位 → 快照含 provider 与 model
    await t.db.insert(providerConfigs).values({
      id: uuidv7(),
      name: `trace-test-${uuidv7().slice(0, 8)}`,
      protocol: "openai-compatible",
      baseUrl: "https://api.deepseek.com",
      apiKeyEncrypted: encrypt("sk-fake", TEST_MASTER_KEY),
      models: { extraction: "deepseek-flash" },
    });
    const subject = `tr-ms-${uuidv7().slice(0, 8)}`;
    const first = await ingestCandidate(
      t.db,
      projectId,
      mkCandidate({ subject, value: "MySQL" }),
      await mkMessage(),
    );
    await ingestCandidate(
      t.db,
      projectId,
      mkCandidate({ subject, value: "redis" }),
      await mkMessage(),
    );
    const rows =
      await t.sql`select model_snapshot from resolution_traces where belief_id = ${first.beliefId} order by created_at`;
    expect(rows[0]!.model_snapshot.provider).toContain("trace-test-");
    expect(rows[0]!.model_snapshot.model).toBe("deepseek-flash");
    expect(rows[0]!.model_snapshot.slot).toBe("extraction");
  });

  it("GET /projects/:projectId/beliefs/:id/resolutions → 按时间升序返回消解历史；belief 不存在 → 404", async () => {
    const app = buildApp({ auth: false, db: t.db, masterKey: TEST_MASTER_KEY });
    const subject = `tr-api-${uuidv7().slice(0, 8)}`;
    const first = await ingestCandidate(
      t.db,
      projectId,
      mkCandidate({ subject, value: "Redis" }),
      await mkMessage(),
    );
    await ingestCandidate(
      t.db,
      projectId,
      mkCandidate({ subject, value: "redis" }),
      await mkMessage(),
    );
    await ingestCandidate(
      t.db,
      projectId,
      mkCandidate({
        subject,
        value: "Memcached",
        assertion_intent: "UPDATE",
        valid_time: "2026-09-10",
      }),
      await mkMessage(),
    );

    const res = await app.inject({
      method: "GET",
      url: `/projects/${projectId}/beliefs/${first.beliefId}/resolutions`,
    });
    expect(res.statusCode).toBe(200);
    const list = res.json();
    expect(list).toHaveLength(2);
    expect(list[0].relation).toBe("strengthen");
    expect(list[1].relation).toBe("supersede");
    expect(new Date(list[0].createdAt).getTime()).toBeLessThanOrEqual(
      new Date(list[1].createdAt).getTime(),
    );
    expect(list[0].policies).toBeTruthy();

    const missing = await app.inject({
      method: "GET",
      url: `/projects/${projectId}/beliefs/${uuidv7()}/resolutions`,
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.headers["content-type"]).toContain("application/problem+json");
    await app.close();
  });
});
