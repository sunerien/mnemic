import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { buildMemorySurvivalDataset } from "../scripts/memory-survival-dataset.js";

it("builds 20 histories with 60 probes at each checkpoint and stable unique IDs", () => {
  const dataset = buildMemorySurvivalDataset();
  expect(dataset).toMatchObject({ schemaVersion: 1, datasetId: "mnemic-survival-v1" });
  expect(dataset.checkpoints).toEqual([50, 100, 500]);
  expect(dataset.projects).toHaveLength(20);
  const allQuestions = dataset.projects.flatMap(({ questions }) => questions);
  const allSessions = dataset.projects.flatMap(({ sessions }) => sessions);
  expect(new Set(allQuestions.map(({ id }) => id)).size).toBe(180);
  expect(new Set(allSessions.map(({ id }) => id)).size).toBe(10_000);
  expect(new Set(allSessions.flatMap(({ messages }) => messages.map(({ id }) => id))).size).toBe(
    10_000,
  );
  for (const checkpoint of [50, 100, 500]) {
    const probes = allQuestions.filter((question) => question.checkpoint === checkpoint);
    expect(probes).toHaveLength(60);
    expect(
      probes.filter(
        (question) => question.kind === "changed-since-session-20" && question.gold.answer === true,
      ),
    ).toHaveLength(10);
    expect(
      probes.filter(
        (question) =>
          question.kind === "changed-since-session-20" && question.gold.answer === false,
      ),
    ).toHaveLength(10);
  }
});

it("keeps question evidence local to the inclusive cutoff and unchanged across horizons", () => {
  for (const project of buildMemorySurvivalDataset().projects) {
    expect(project.sessions).toHaveLength(500);
    const times = project.sessions.map(({ recordedAt }) => Date.parse(recordedAt));
    expect(times.every(Number.isFinite)).toBe(true);
    expect(times.slice(1).every((time, index) => time > times[index]!)).toBe(true);
    const evidence = new Map(
      project.sessions.flatMap(({ messages }, index) =>
        messages.map((message) => [message.id, { number: index + 1, text: message.text }] as const),
      ),
    );
    for (const question of project.questions) {
      expect(question.untilSessionId).toBe(project.sessions[question.checkpoint - 1]?.id);
      expect(question.gold.evidenceIds.length).toBeGreaterThan(0);
      for (const id of question.gold.evidenceIds) {
        expect(evidence.has(id)).toBe(true);
        expect(evidence.get(id)!.number).toBeLessThanOrEqual(question.checkpoint);
      }
      if (typeof question.gold.answer === "string") {
        expect(question.gold.evidenceIds.map((id) => evidence.get(id)!.text).join(" ")).toContain(
          question.gold.answer,
        );
      }
      const first = project.questions.find(
        (entry) => entry.checkpoint === 50 && entry.kind === question.kind,
      );
      expect(question.gold).toEqual(first?.gold);
      expect(question.text).toBe(first?.text);
    }
  }
});

it("grounds original, changed and current decisions in their respective source sessions", () => {
  const dataset = buildMemorySurvivalDataset();
  const database = dataset.projects.find(({ id }) => id === "database")!;
  const packages = dataset.projects.find(({ id }) => id === "package-manager")!;
  expect(
    database.questions
      .filter(({ checkpoint }) => checkpoint === 500)
      .map(({ kind, gold }) => [kind, gold]),
  ).toEqual([
    [
      "session-7-choice",
      { answer: "PostgreSQL", evidenceIds: [database.sessions[6]!.messages[0].id] },
    ],
    [
      "changed-since-session-20",
      {
        answer: true,
        evidenceIds: [database.sessions[19]!.messages[0].id, database.sessions[24]!.messages[0].id],
      },
    ],
    ["current-choice", { answer: "MySQL", evidenceIds: [database.sessions[24]!.messages[0].id] }],
  ]);
  expect(database.sessions[6]?.messages[0].text).toMatch(/^Session 7: /);
  expect(database.sessions[19]?.messages[0].text).toContain("SQLite");
  expect(database.sessions[12]?.messages[0].text).toContain("MySQL");
  expect(
    packages.questions.find(
      ({ checkpoint, kind }) => checkpoint === 500 && kind === "current-choice",
    )?.gold,
  ).toEqual({
    answer: "pnpm",
    evidenceIds: [packages.sessions[19]!.messages[0].id],
  });
  expect(
    packages.questions.find(
      ({ checkpoint, kind }) => checkpoint === 500 && kind === "changed-since-session-20",
    )?.gold.answer,
  ).toBe(false);
  const laterMessages = database.sessions.slice(25).map(({ messages }) => messages[0].text);
  expect(new Set(laterMessages).size).toBeGreaterThan(50);
  expect(laterMessages.join(" ")).not.toMatch(/PostgreSQL|SQLite|MySQL/);
});

it("exports byte-identical JSON across invocations", () => {
  function execute() {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "scripts/export-memory-survival.ts"],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
        timeout: 10_000,
      },
    );
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    return result.stdout;
  }

  const first = execute();
  expect(execute()).toBe(first);
  expect(JSON.parse(first)).toEqual(buildMemorySurvivalDataset());
});
