import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadSkills, matchSkill } from "../src/project-skills.js";

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "mnemic-skills-")));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
const source = `---
name: demo
description: Create a note
triggers:
  keywords: [notes, 周报]
  regex: ['^draft\\s+now$']
allowed-tools: read_file list_dir
---
# Title
Include evidence.
`;
async function add(contents = source, name = "demo") {
  const folder = join(root, "skills", name);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "SKILL.md"), contents);
}
const match = (text: string) => loadSkills(root).then((skills) => matchSkill(skills, text));
it("scans only direct skills, snapshots content and matches keywords and regex without semantics", async () => {
  await add(source.replaceAll("\n", "\r\n"));
  const skills = await loadSkills(root);
  await add(source.replace("Include evidence.", "CHANGED"));
  expect(skills.map((s) => [s.name, s.description])).toEqual([["demo", "Create a note"]]);
  for (const value of ["my NOTES", "生成周报", "draft  now"]) {
    const hit = await matchSkill(skills, value);
    expect(hit).toEqual({
      name: "demo",
      instructions: "# Title\nInclude evidence.",
      tools: ["read_file", "list_dir"],
    });
    expect(Object.isFrozen(hit?.tools)).toBe(true);
  }
  expect(await matchSkill(skills, "write the weekly report")).toBeUndefined();
});
it("uses stable name order on ties, never unions tools, and defaults to no tools", async () => {
  await add();
  await add(source.replace("name: demo", "name: abc").replace(/allowed-tools:.*/, ""), "abc");
  expect(await match("周报")).toMatchObject({ name: "abc", tools: [] });
});
it("rejects symlinked documents and never follows a linked skills root", async () => {
  await add();
  const doc = join(root, "skills/demo/SKILL.md");
  await rm(doc);
  await writeFile(join(root, "other"), source);
  await symlink(join(root, "other"), doc);
  await expect(loadSkills(root)).rejects.toThrow("INVALID_SKILLS");
  await rm(join(root, "skills"), { recursive: true });
  await symlink(root, join(root, "skills"));
  await expect(loadSkills(root)).rejects.toThrow("INVALID_SKILLS");
});
it.each([
  ["foreign name", source.replace("name: demo", "name: other")],
  ["truncated", source + "x".repeat(17000)],
  ["missing body", source.split("# Title")[0]!],
  ["invalid pattern", source.replace(/^ {2}regex:.*/m, "  regex: ['[']")],
  ["empty trigger", source.replace("notes", "''")],
  ["missing triggers", source.replace(/triggers:[\s\S]*allowed/, "allowed")],
  ["unknown tool", source.replace("list_dir", "shell")],
  ["duplicate permission", source.replace("list_dir", "read_file")],
  ["unknown field", source.replace("description:", "exec: run\ndescription:")],
  ["duplicate key", source.replace("description:", "name: demo\ndescription:")],
  ["alias", source.replace("Create a note", "&ref notes").replace("[notes,", "[*ref,")],
])("rejects the whole inventory on %s", async (_kind, body) => {
  await add(body);
  await expect(loadSkills(root)).rejects.toThrow("INVALID_SKILLS");
});
it("aborts regex processing without sending a fallback request", async () => {
  await add();
  const controller = new AbortController();
  const attempt = matchSkill(await loadSkills(root), "draft now", controller.signal);
  controller.abort();
  await expect(attempt).rejects.toThrow();
});
it("bounds runaway patterns", async () => {
  await add(source.replace(/^ {2}regex:.*/m, () => "  regex: ['^(a+)+$']"));
  await expect(match("a".repeat(2000) + "!")).rejects.toThrow("SKILL_MATCH_FAILED");
});
