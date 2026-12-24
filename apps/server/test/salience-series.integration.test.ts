import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { setupTestDb, type TestDb } from "./db-helper.js";

const input = {
  halfLifeDays: { decision: 28, preference: 14, progress: 7 },
  weight: 0.5,
  confirmDay: 7,
  sampleDays: [0, 7, 14],
};
let t: TestDb;
beforeAll(async () => {
  t = await setupTestDb({ isolated: true });
  await t.sql`insert into projects(id,name) values(gen_random_uuid(),'PRIVATE')`;
}, 180000);
afterAll(async () => {
  await t?.close();
});

function execute(value: unknown = input, url = t.url, ...args: string[]) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/evaluate-salience-series.ts", ...args],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: {
        PATH: process.env.PATH,
        PGPORT: new URL(t.url).port,
        MNEMIC_SALIENCE_TEST_URL: url,
        DATABASE_URL: t.url,
        MNEMIC_READ_REINFORCE: "1",
        DEEPSEEK_API_KEY: "",
        DASHSCOPE_API_KEY: "",
      },
      encoding: "utf8",
      input: JSON.stringify(value),
      timeout: 20000,
    },
  );
}
async function checkRollback() {
  expect(await t.sql`select name from projects`).toEqual([{ name: "PRIVATE" }]);
  expect(
    await t.sql`select
    (select count(*)::int from conversations) as conversations,
    (select count(*)::int from messages) as messages,
    (select count(*)::int from observations) as observations,
    (select count(*)::int from beliefs) as beliefs,
    (select count(*)::int from belief_versions) as versions,
    (select count(*)::int from retrieval_traces) as traces,
    (select count(*)::int from model_usage) as usage`,
  ).toEqual([
    {
      conversations: 0,
      messages: 0,
      observations: 0,
      beliefs: 0,
      versions: 0,
      traces: 0,
      usage: 0,
    },
  ]);
}
function report(value: unknown = input) {
  const result = execute(value);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect(result.stdout).not.toMatch(/PRIVATE|postgres:|[\da-f]{8}-[\da-f]{4}-/iu);
  return JSON.parse(result.stdout);
}
function failed(result: ReturnType<typeof execute>) {
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe("SALIENCE_SERIES_FAILED\n");
}

it("measures rank loss, recovery at the same instant, and a new decay interval with independent confidence", async () => {
  const r = report();
  expect(r).toMatchObject({ model: "exponential-v1", ...input });
  expect(r.rows).toHaveLength(16);
  const progress = r.rows.filter((row: { type: string }) => row.type === "progress");
  expect(progress).toEqual(
    [
      {
        day: 0,
        phase: "before",
        ageDays: 0,
        projected: 0.8,
        score: 0.9,
        rank: 1,
        confidence: 0.6,
        evidenceCount: 1,
      },
      {
        day: 7,
        phase: "before",
        ageDays: 7,
        projected: 0.4,
        score: 0.7,
        rank: 4,
        confidence: 0.6,
        evidenceCount: 1,
      },
      {
        day: 7,
        phase: "after",
        ageDays: 0,
        projected: 0.8,
        score: 0.9,
        rank: 1,
        confidence: 0.7,
        evidenceCount: 2,
      },
      {
        day: 14,
        phase: "after",
        ageDays: 7,
        projected: 0.4,
        score: 0.7,
        rank: 3,
        confidence: 0.7,
        evidenceCount: 2,
      },
    ].map((row) => ({
      ...row,
      type: "progress",
      storedSalience: 0.8,
      controlScore: 1,
      controlRank: 4,
    })),
  );
  for (let i = 0; i < r.rows.length; i += 4) {
    const group = r.rows.slice(i, i + 4);
    expect(group.map((row: { type: string }) => row.type)).toEqual([
      "fact",
      "decision",
      "preference",
      "progress",
    ]);
    expect(group.map((row: { rank: number }) => row.rank).sort()).toEqual([1, 2, 3, 4]);
    expect(group[0]).toMatchObject({
      ageDays: group[0].day,
      projected: 0.6,
      score: 0.8,
      confidence: 0.6,
      evidenceCount: 1,
    });
    expect(group[1].projected).toBeCloseTo(0.7 * 2 ** (-group[1].day / 28), 12);
    expect(group[2].projected).toBeCloseTo(0.75 * 2 ** (-group[2].day / 14), 12);
  }
  await checkRollback();
});

it("adding reads leaves shared points unchanged, and parameters affect the observed scores", () => {
  const dense = report({ ...input, sampleDays: [0, 1, 2, 3, 7, 8, 10, 14] });
  expect(dense.rows.filter((row: { day: number }) => input.sampleDays.includes(row.day))).toEqual(
    report().rows,
  );
  const changed = report({
    ...input,
    weight: 1,
    confirmDay: 14,
    sampleDays: [0, 14, 28],
    halfLifeDays: { decision: 56, preference: 28, progress: 14 },
  });
  expect(changed.rows[7]).toMatchObject({ day: 14, ageDays: 14, score: 0.4, projected: 0.4 });
  expect(changed.rows[11]).toMatchObject({ day: 14, ageDays: 0, score: 0.8, projected: 0.8 });
});
it("writes tidy CSV with one row per sample and type including both sides of confirmation", () => {
  const r = execute(input, t.url, "--csv");
  expect(r.status).toBe(0);
  expect(r.stderr).toBe("");
  const [header, ...lines] = r.stdout.trimEnd().split("\r\n");
  expect(header).toBe(
    "day,phase,type,confirm_day,half_life_days,weight,age_days,stored_salience,projected,confidence,evidence_count,control_score,control_rank,score,rank",
  );
  expect(lines).toHaveLength(16);
  expect(lines[0]).toBe("0,before,fact,7,,0.5,0,0.6,0.6,0.6,1,1,1,0.8,4");
  expect(lines[7]).toBe("7,before,progress,7,7,0.5,7,0.8,0.4,0.6,1,1,4,0.7,4");
  expect(lines[11]).toBe("7,after,progress,7,7,0.5,0,0.8,0.8,0.7,2,1,4,0.9,1");
});

it.each(["missing", "changed weight"])(
  "rolls back and emits no partial report for damaged trace (%s)",
  async (damage) => {
    await t.sql`create function damage_series() returns trigger language plpgsql as $$
    begin
      if exists(select 1 from beliefs where project_id=new.project_id and evidence_count>1)
        and (new.flags_snapshot->'flags'->>'decay')::boolean then
        if tg_argv[0]='missing' then
          new.candidates := new.candidates #- '{0,salienceDecay}';
        else
          new.candidates := jsonb_set(new.candidates, '{0,salienceDecay,weight}', '1'::jsonb);
        end if;
      end if;
      return new;
    end $$`;
    if (damage === "missing")
      await t.sql`create trigger damage before insert on retrieval_traces for each row execute function damage_series('missing')`;
    else
      await t.sql`create trigger damage before insert on retrieval_traces for each row execute function damage_series('weight')`;
    try {
      failed(execute(input, t.url, "--csv"));
      await checkRollback();
    } finally {
      await t.sql`drop trigger damage on retrieval_traces`;
      await t.sql`drop function damage_series()`;
    }
  },
);

it("rejects port zero instead of substituting the ambient PGPORT", () => {
  const url = new URL(t.url);
  url.port = "0";
  failed(execute(input, url.href));
});

it("requires the dedicated local test URL and rejects connection overrides", () => {
  for (const url of [
    "",
    t.url + "?database=PRIVATE",
    t.url + "#PRIVATE",
    new URL("/mnemic", t.url).href,
    "postgres://user:PRIVATE@example.invalid/test",
  ])
    failed(execute(input, url));
});
it("rejects extra CLI options before connecting", () => {
  failed(execute(input, t.url, "--write"));
});
it.each([
  { sampleDays: [7, 14] },
  { sampleDays: [0, 7] },
  { sampleDays: [0, 3, 14] },
  { sampleDays: [0, 7, 7, 14] },
  { sampleDays: [0, 7, 6, 14] },
  { sampleDays: [0, 7, 36501] },
  { sampleDays: [0, 0.5, 7, 14] },
  { sampleDays: Array.from({ length: 65 }, (_, i) => i) },
  { confirmDay: 0 },
  { halfLifeDays: { decision: 1, preference: 2, progress: 3 } },
  { weight: 0 },
  { weight: 1.2 },
  { projectId: "PRIVATE" },
])("rejects invalid or unbounded series %#", (patch) => {
  failed(execute({ ...input, ...patch }));
});
