import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, realpath, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { uuidv7 } from "uuidv7";
import { MockLanguageModelV2 } from "ai/test";
import type { LanguageModel } from "ai";
import { buildApp } from "../src/app.js";
import { waitForChatJobs } from "../src/chat/jobs.js";
import { createProvider } from "../src/providers/repository.js";
import { setupTestDb, type TestDb } from "./db-helper.js";
import { TEST_MASTER_KEY } from "./test-keys.js";
import { bagEmbeddingFactory } from "./fixtures/bag-embedding.js";
const run = promisify(execFile),
  path = (value: string) => fileURLToPath(new URL(value, import.meta.url));
const token = "offline-file-pty-test-token-0000000",
  secret = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
let t: TestDb, root: string, app: ReturnType<typeof buildApp>;
let url: string;
const systems: string[] = [];
let calls = 0,
  extractions = 0;
const prompts: string[] = [],
  project = uuidv7();
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "mnemic35c-pty-")));
  await mkdir(join(root, "src"));
  await mkdir(join(root, "docs"));
  await writeFile(join(root, "src", "entry file.ts"), `FILE_SOURCE chooses PostgreSQL ${secret}`);
  await writeFile(join(root, "README.md"), "r".repeat(20000));
  await writeFile(join(root, "docs", "README.md"), "FILE_DOC uses pnpm");
  t = await setupTestDb();
  await t.sql`delete from provider_configs`;
  await t.sql`insert into projects(id,name) values(${project},'CLI FILE PTY')`;
  await createProvider(t.db, TEST_MASTER_KEY, {
    name: "offline-file-pty",
    protocol: "openai-compatible",
    baseUrl: "https://example.invalid",
    apiKey: "offline",
    models: { chat: "chat", extraction: "extract", embedding: "bag" },
  });
  const factory = {
    ...bagEmbeddingFactory,
    languageModel: () =>
      new MockLanguageModelV2({
        doGenerate: async (opts) => {
          extractions++;
          const prompt = JSON.stringify(opts.prompt);
          prompts.push(prompt);
          const name = prompt.includes("FILE_SOURCE")
            ? "database"
            : prompt.includes("FILE_DOC")
              ? "package-manager"
              : null;
          return {
            content: [
              {
                type: "text",
                text: name
                  ? JSON.stringify([
                      {
                        type: "decision",
                        subject: "pty-files",
                        attribute: name,
                        value: name === "database" ? "PostgreSQL" : "pnpm",
                        valid_time: "2026-10-25",
                        time_precision: "DAY",
                        time_confidence: 0.95,
                        assertion_intent: "ASSERT",
                        source_type: "USER_CORRECTION",
                        importance: 0.95,
                        confidence: 0.95,
                        entities: ["pty-files"],
                        is_profile: true,
                      },
                    ])
                  : "[]",
              },
            ],
            finishReason: "stop",
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            warnings: [],
          };
        },
        doStream: async (opts) => {
          calls++;
          prompts.push(JSON.stringify(opts.prompt));
          const system = opts.prompt.find((m) => m.role === "system")?.content ?? "";
          systems.push(system);
          // Offline formatter copies only the section headings it actually receives.
          const block = /<skill>(.*)<\/skill>/.exec(system)?.[1];
          const delta = block
            ? String(JSON.parse(block).instructions)
                .split("\n")
                .filter((row) => row.startsWith("#"))
                .join("\n")
            : "PTY FILE ANSWER";
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({ type: "stream-start", warnings: [] });
                controller.enqueue({ type: "text-start", id: "t" });
                controller.enqueue({ type: "text-delta", id: "t", delta });
                controller.enqueue({ type: "text-end", id: "t" });
                controller.enqueue({
                  type: "finish",
                  finishReason: "stop",
                  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                });
                controller.close();
              },
            }),
          };
        },
      }) as unknown as LanguageModel,
  };
  app = buildApp({
    db: t.db,
    masterKey: TEST_MASTER_KEY,
    authToken: token,
    providerFactory: factory,
    logStream: { write: () => {} },
    chatDeps: { retrieveFn: async () => ({ candidates: [], abstained: true, traceId: uuidv7() }) },
  });
  url = await app.listen({ host: "127.0.0.1", port: 0 });
}, 180000);
afterAll(async () => {
  await app?.close();
  await t?.close();
  if (root) await rm(root, { recursive: true, force: true });
});
async function terminal(project: string, ...scenario: string[]) {
  const { stdout } = await run(
    "python3",
    [
      path("./fixtures/cli-files-pty.py"),
      process.execPath,
      path("../node_modules/tsx/dist/cli.mjs"),
      path("../../cli/tsconfig.json"),
      path("../../cli/src/index.ts"),
      url,
      project,
      root,
      ...scenario,
    ],
    {
      env: {
        PATH: process.env.PATH,
        HOME: root,
        TERM: "xterm-256color",
        NO_COLOR: "1",
        MNEMIC_AUTH_TOKEN: token,
        DEEPSEEK_API_KEY: "",
        DASHSCOPE_API_KEY: "",
      },
      timeout: 60000,
      maxBuffer: 3 * 1024 * 1024,
    },
  ).catch((error: unknown) => {
    throw new Error(
      `File PTY fixture failed: ${error instanceof Error && "stdout" in error ? String(error.stdout) : "no output"}`,
    );
  });
  const result = JSON.parse(stdout) as { exit_code: number; transcript: string };
  expect(result.exit_code).toBe(0);
  return result;
}
it("real PTY Tab, retained invalid draft, truncation, directory, HTTP and Evidence provenance close the file-reference loop", async () => {
  const before = calls;
  const priorExtractions = extractions;
  const firstPrompt = prompts.length;
  const result = await terminal(project);
  expect(calls - before).toBe(1);
  expect(await readFile(join(root, "local.txt"), "utf8")).toBe("LOCAL_ONLY_TOOL");
  const events = await t.sql`select actor,action,target,decision,meta from audit_log
    where meta->>'project_id'=${project} and (action like 'tool.%' or action like 'approval.%') order by ts,id`;
  const tools = events.filter((row) => row.action.startsWith("tool."));
  expect(tools.map((row) => [row.action, row.decision])).toEqual([
    ["tool.write_file", "denied"],
    ["tool.write_file", "started"],
    ["tool.write_file", "succeeded"],
    ["tool.read_file", "started"],
    ["tool.read_file", "succeeded"],
    ["tool.list_dir", "started"],
    ["tool.list_dir", "succeeded"],
  ]);
  const approvals = events.filter((row) => row.action.startsWith("approval."));
  expect(approvals.map((row) => row.meta.request_id)).toEqual([
    tools[0]!.meta.call_id,
    tools[2]!.meta.call_id,
  ]);
  expect(approvals[1]!.target).toBe(tools[2]!.target);
  expect(JSON.stringify(events)).not.toMatch(/local\.txt|LOCAL_ONLY_TOOL|NEVER_WRITTEN/);
  await waitForChatJobs();
  const rows =
    await t.sql`select m.*,c.ended_at from messages m join conversations c on c.id=m.conversation_id where c.project_id=${project} order by m.id`;
  expect(rows).toHaveLength(6);
  expect(JSON.stringify(rows) + prompts.join("\n")).not.toMatch(/LOCAL_ONLY_TOOL|NEVER_WRITTEN/);
  expect(rows.some((row) => row.raw_text === "@missing")).toBe(false);
  expect(rows.every((row) => row.ended_at !== null)).toBe(true);
  const files = rows.filter((row) => row.attachment);
  expect(files).toHaveLength(4);
  const directive = rows.find((row) => row.speaker === "user")!;
  expect(
    files.every(
      (row) =>
        row.attachment.source_type === "PROJECT_FILE" &&
        row.attachment.parent_message_id === directive.id,
    ),
  ).toBe(true);
  expect(files.find((row) => row.attachment.path === "README.md")).toMatchObject({
    raw_text: "r".repeat(16384),
    attachment: { truncated: true },
  });
  expect(files.find((row) => row.attachment.kind === "directory")).toMatchObject({
    raw_text: '["README.md"]',
    attachment: { path: "docs" },
  });
  const observations = await t.sql`select * from observations where project_id=${project}`;
  expect(observations).toHaveLength(2);
  expect(
    observations.every(
      (row) =>
        row.source_type === "PROJECT_FILE" &&
        row.authority === 50 &&
        Number(row.reliability) === 0.9 &&
        files.some((file) => file.id === row.evidence_id),
    ),
  ).toBe(true);
  expect(extractions - priorExtractions).toBe(5); // user directive + four file/directory Evidence; commit adds none.
  expect(
    (await t.sql`select evidence_count from beliefs where project_id=${project}`).every(
      (row) => row.evidence_count === 1,
    ),
  ).toBe(true);
  expect(JSON.stringify(rows) + prompts.join("\n") + result.transcript).not.toContain(secret);
  expect(result.transcript).not.toContain(token);
  expect(prompts[firstPrompt]).toContain("PROJECT_FILE");
  expect(prompts[firstPrompt]).not.toContain(root);
  expect(result.transcript.indexOf("已截断")).toBeLessThan(
    result.transcript.indexOf("PTY FILE ANSWER"),
  );
}, 65000);

it("matches both example skills in the CLI, streams the requested outline and scopes real file calls", async () => {
  const p = uuidv7();
  await t.sql`insert into projects(id,name) values(${p},'PTY SKILLS')`;
  for (const name of ["readme", "tutor-weekly-report"]) {
    await mkdir(join(root, "skills", name), { recursive: true });
    await writeFile(
      join(root, "skills", name, "SKILL.md"),
      await readFile(path("../../../skills/" + name + "/SKILL.md")),
    );
  }
  const before = systems.length;
  const { transcript } = await terminal(p, "skills");
  await waitForChatJobs();
  const [report, readme] = systems.slice(before);
  expect(report).toContain('"tools":[]');
  expect(report).not.toMatch(/write_file|list_dir|read_file/);
  expect(readme).toContain('"tools":["read_file","list_dir"]');
  expect(readme).not.toMatch(/导师周报|write_file/);
  expect(transcript).toContain("## 本周完成");
  expect(transcript).toContain("## Getting started");
  const rows =
    await t.sql`select m.raw_text from messages m join conversations c on c.id=m.conversation_id where c.project_id=${p} order by m.msg_time,m.id`;
  expect(rows.map((r) => r.raw_text)).toEqual([
    "weekly report",
    "# 导师周报\n## 本周完成\n## 当前问题\n## 下周计划",
    "Write a README",
    "## Overview\n## Getting started\n## Tests",
  ]);
  const events =
    await t.sql`select decision from audit_log where meta->>'project_id'=${p} and action='tool.list_dir' order by ts,id`;
  expect(events.map((e) => e.decision)).toEqual(["denied", "started", "succeeded"]);
}, 65000);
