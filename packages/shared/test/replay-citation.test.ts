import { expect, it } from "vitest";
import { ChatStreamEventSchema } from "../src/stream-protocol.js";
import * as chat from "../src/chat.js";

const id = (n: number) => `01920000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const provenance = {
  kind: "observation_replay",
  anchor_version_id: id(2),
  observation_id: id(3),
  evidence_id: id(4),
};
const citation = {
  belief_id: id(1),
  belief_version_id: null,
  subject: "app",
  attribute: "database",
  value: "SQLite",
  provenance,
};
const reply = (memories: unknown[]) => ({
  message_id: id(5),
  answer: "offline",
  abstained: false,
  memories,
});
it("accepts replay citations without inventing a version for their values", () => {
  expect(chat.ChatReplySchema.parse(reply([citation])).memories).toEqual([citation]);
});
it("preserves legacy version citations in mixed response order", () => {
  const legacy = {
    belief_id: id(1),
    belief_version_id: id(2),
    subject: "app",
    attribute: "database",
    value: "PostgreSQL",
  };
  expect(chat.ChatReplySchema.parse(reply([citation, legacy])).memories).toEqual([
    citation,
    legacy,
  ]);
});
it.each([
  { ...citation, provenance: undefined },
  { ...citation, provenance: { ...provenance, observation_id: "bad" } },
  { ...citation, provenance: { ...provenance, kind: "version" } },
  { ...citation, provenance: { ...provenance, value: "forged" } },
])("rejects invalid replay provenance %#", (input) => {
  expect(chat.ChatReplySchema.safeParse(reply([input])).success).toBe(false);
});
it("strict stored reference contract allows only IDs and normalizes UUIDs", () => {
  const ref = {
    kind: "observation_replay",
    belief_id: id(1),
    anchor_version_id: id(2),
    observation_id: id(3),
    evidence_id: id(4),
  };
  expect(chat.ReplayMemoryReferenceSchema.parse(ref)).toEqual(ref);
  expect(
    chat.ReplayMemoryReferenceSchema.safeParse({ ...ref, value: "copied content" }).success,
  ).toBe(false);
  expect(
    chat.ReplayMemoryReferenceSchema.safeParse({ ...ref, belief_version_id: id(2) }).success,
  ).toBe(false);
});

it("SSE finish accepts replay sources but keeps strict citation fields", () => {
  const finish = {
    type: "finish",
    generation_id: id(5),
    status: "complete",
    message_id: id(5),
    abstained: false,
    history_included: false,
    memories: [citation],
  };
  expect(ChatStreamEventSchema.parse(finish)).toEqual(finish);
  expect(
    ChatStreamEventSchema.safeParse({ ...finish, memories: [{ ...citation, extra: "unexpected" }] })
      .success,
  ).toBe(false);
});

it("preserves an optional positive count on history only", () => {
  const row = {
    id: id(6),
    speaker: "assistant",
    raw_text: "answer",
    msg_time: "2026-01-01T00:00:00Z",
    memories: [],
  };
  expect(chat.ConversationMessageSchema.parse(row)).toEqual(row);
  const marked = { ...row, deleted_memory_count: 2 };
  expect(chat.ConversationMessageSchema.parse(marked)).toEqual(marked);
  expect(chat.ChatReplySchema.parse({ ...reply([]), deleted_memory_count: 2 })).toEqual(reply([]));
});
it.each([0, -1, 1.5, "1", true, null, Number.MAX_SAFE_INTEGER + 1])(
  "rejects invalid deleted citation counts %#",
  (deleted_memory_count) => {
    expect(
      chat.ConversationMessageSchema.safeParse({
        id: id(6),
        speaker: "assistant",
        raw_text: "answer",
        msg_time: "2026-01-01T00:00:00Z",
        memories: [],
        deleted_memory_count,
      }).success,
    ).toBe(false);
  },
);
