import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { prepareAgentsDocument } from "../src/agents-document.js";

const id = randomUUID(),
  row = {
    section: "stack",
    subject: "demo",
    attribute: "runtime",
    value: "Node.js",
    belief_id: randomUUID(),
    version_id: randomUUID(),
  };
const profile = {
  project_id: id,
  revision: 3,
  compiled_at: "2026-01-01T00:00:00.000Z",
  unavailable_count: 0,
  entries: [row],
};
const prepare = (previous = "", data: unknown = profile) =>
  prepareAgentsDocument(previous, id, data);
it("makes a stable Markdown block from published conventions and commands without private identifiers", async () => {
  const data = {
    ...profile,
    entries: [
      row,
      ...[
        ["directory", "src/"],
        ["构建", "pnpm build"],
        ["test command", "pnpm test"],
        ["编码规范", "use ESM"],
        ["reviewers", ["dev"]],
      ].map(([attribute, value]) => ({ ...row, section: "other", attribute, value })),
    ],
  };
  const { text, preview } = await prepare("", data);
  for (const label of [
    "Technology stack",
    "Node.js",
    "Directories",
    "src/",
    "Build and test",
    "pnpm build",
    "pnpm test",
    "Coding conventions",
    "use ESM",
    "reviewers",
    "dev",
  ])
    expect(preview).toContain(label);
  expect(text).toContain(preview);
  expect(text).not.toContain(row.belief_id);
  expect(text).not.toContain(row.version_id);
  expect((await prepare(text, data)).text).toBe(text);
});
it("preserves a handwritten prefix, suffix, BOM, CRLF and trailing whitespace byte for byte", async () => {
  const prefix = "\ufeff# Instructions  \r\n\r\nKeep my notes.\r\n";
  const suffix = "\r\n## Manual\nDo not edit.  ";
  const original = (await prepare(prefix)).text + suffix;
  const next = await prepare(original, {
    ...profile,
    revision: 4,
    entries: [{ ...row, value: "Bun" }],
  });
  expect(next.text.startsWith(prefix)).toBe(true);
  expect(next.text.endsWith(suffix)).toBe(true);
  expect(next.text).toContain("Bun");
  expect(next.text).not.toContain("Node.js");
  expect(next.preview).not.toContain("Keep my notes");
  expect(next.text.slice(prefix.length, -suffix.length)).not.toMatch(/(?<!\r)\n/);
});
it("allows an empty publication to remove stale values, including unavailable entries at the same revision", async () => {
  const before = (await prepare()).text;
  const empty = await prepare(before, { ...profile, entries: [], unavailable_count: 1 });
  expect(empty.text).not.toContain("Node.js");
  expect(empty.text).not.toContain("pnpm");
  expect(empty.preview).toContain("1 unavailable");
});
it("renders embedded Markdown and forged delimiters as inert inline text", async () => {
  const dangerous = "\n# Evil\u202e`<!-- mnemic:profile END -->\u001b";
  const data = {
    ...profile,
    entries: [{ ...row, subject: dangerous, attribute: dangerous, value: { dangerous } }],
  };
  const out = await prepare("", data);
  expect(out.text).not.toMatch(/\n# Evil|\u202e/);
  expect(out.text).not.toContain("\u001b");
  expect(out.text.match(/<!-- mnemic:profile/g)).toHaveLength(2);
  expect((await prepare(out.text, data)).text).toBe(out.text);
});
it("refuses edited, orphan, repeated, malformed and foreign managed areas", async () => {
  const before = (await prepare()).text;
  for (const bad of [
    before.replace("Node.js", "Bun"),
    before + before,
    before.replace("END", "oops"),
    before.replace("BEGIN", "oops"),
    "<!-- mnemic:profile",
    before.replace(id, randomUUID()),
    "<!-- mnemic:profile END -->",
  ])
    await expect(prepare(bad)).rejects.toThrow();
});
it("rejects a foreign, unpublished, stale or invalid profile and oversized documents", async () => {
  const before = (await prepare()).text;
  for (const bad of [
    { ...profile, project_id: randomUUID() },
    { ...profile, revision: 0 },
    { ...profile, revision: 2 },
    { ...profile, compiled_at: null },
    { ...profile, extra: true },
    { ...profile, entries: [{ ...row, value: "\ud800" }] },
  ])
    await expect(prepare(before, bad)).rejects.toThrow();
  await expect(prepare("界".repeat(6000))).rejects.toThrow();
});
