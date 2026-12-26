import { expect, it } from "vitest";
import { ChatMessageInputSchema } from "../src/file-context.js";
const skill = { name: "notes", instructions: "## Summary\nUse bullets", tools: ["list_dir"] };
const parse = (change: object) =>
  ChatMessageInputSchema.safeParse({ text: "input", skill: { ...skill, ...change } });
it("accepts a bounded preference independently of file Evidence", () => {
  expect(parse({}).data).toEqual({ text: "input", skill });
  expect(parse({ tools: [], instructions: "a".repeat(8192) }).success).toBe(true);
});
it.each([
  { name: "../a" },
  { instructions: " " },
  { instructions: "中".repeat(3000) },
  { instructions: "\x1b[33m" },
  { instructions: "\ud800" },
  { tools: ["shell"] },
  { tools: ["list_dir", "list_dir"] },
  { system: "override" },
  { project_id: "other" },
])("rejects invalid preference %#", (input) => {
  expect(parse(input).success).toBe(false);
});
