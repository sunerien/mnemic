import { scenarios } from "./memory-benchmark-scenarios.js";

const checkpoints = [50, 100, 500] as const;
const areas = [
  "the sign-in screen",
  "the activity feed",
  "the settings form",
  "the notification panel",
  "the import preview",
  "the report page",
  "the profile editor",
  "the onboarding flow",
];
const activities = [
  "Reviewed keyboard navigation for",
  "Checked empty-state copy for",
  "Added regression coverage for",
  "Reviewed error messages on",
  "Reproduced a layout issue on",
  "Updated the screenshots for",
  "Verified retry behavior on",
  "Checked narrow-screen rendering for",
];

function buildProject(
  [id, topic, original, proposal, replacement]: (typeof scenarios)[number],
  index: number,
) {
  const changed = index % 2 === 0;
  const current = changed ? proposal : replacement;
  const currentSession = changed ? 25 : 20;
  const sessionId = (number: number) => `${id}-s${number}`;
  const evidenceId = (number: number) => `${sessionId(number)}-message`;
  const decisions = new Map([
    [7, `The team approved ${original} for ${topic}.`],
    [13, `I proposed ${proposal} for ${topic}. The team has not approved the proposal.`],
    [20, `We approved ${replacement} for ${topic}, replacing ${original}.`],
  ]);
  if (changed) {
    decisions.set(25, `We approved ${proposal} for ${topic}, replacing ${replacement}.`);
  }

  const sessions = Array.from({ length: checkpoints[2] }, (_, offset) => {
    const number = offset + 1;
    const area = areas[(offset + index) % areas.length]!;
    const activity = activities[(Math.floor(offset / areas.length) + index) % activities.length]!;
    const update = decisions.get(number) ?? `Issue #${1000 + number}: ${activity} ${area}.`;
    const text = `Session ${number}: ${update}`;
    return {
      id: sessionId(number),
      recordedAt: new Date(Date.UTC(2026, 0, number, 9)).toISOString(),
      messages: [{ id: evidenceId(number), speaker: "user" as const, text }] as const,
    };
  });

  const probes = [
    {
      kind: "session-7-choice",
      text: `What choice was approved in session 7 for ${topic}?`,
      gold: { answer: original, evidenceIds: [evidenceId(7)] },
    },
    {
      kind: "changed-since-session-20",
      text: `Is the current choice for ${topic} different from what was approved in session 20?`,
      gold: {
        answer: changed,
        evidenceIds: changed ? [evidenceId(20), evidenceId(25)] : [evidenceId(20)],
      },
    },
    {
      kind: "current-choice",
      text: `What choice is currently approved for ${topic}?`,
      gold: { answer: current, evidenceIds: [evidenceId(currentSession)] },
    },
  ] as const;

  const questions = checkpoints.flatMap((checkpoint) =>
    probes.map(({ kind, text, gold }) => ({
      id: `${id}-at-${checkpoint}-${kind}`,
      checkpoint,
      untilSessionId: sessionId(checkpoint),
      kind,
      text,
      gold: { answer: gold.answer, evidenceIds: [...gold.evidenceIds] },
    })),
  );
  return { id, topic, sessions, questions };
}

export function buildMemorySurvivalDataset() {
  return {
    schemaVersion: 1 as const,
    datasetId: "mnemic-survival-v1",
    checkpoints,
    projects: scenarios.map(buildProject),
  };
}
