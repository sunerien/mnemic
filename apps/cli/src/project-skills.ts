import { Worker } from "node:worker_threads";
import { parseDocument } from "yaml";
import { z } from "zod";
import { SkillPreferenceSchema, type SkillPreference } from "@mnemic/shared/file-context";
import { listDirectory, readText } from "./file-context.js";

const strings = z.array(z.string().trim().min(1).max(128)).max(8).default([]);
const metadata = z
  .object({
    name: SkillPreferenceSchema.shape.name,
    description: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .refine((s) => !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(s)),
    triggers: z
      .object({ keywords: strings, regex: strings })
      .strict()
      .refine(({ keywords, regex }) => keywords.length + regex.length > 0),
    "allowed-tools": z
      .union([
        z
          .string()
          .trim()
          .transform((value) => (value ? value.split(/\s+/u) : [])),
        z.array(z.string()),
      ])
      .default([]),
  })
  .strict();

function parseSkill(folder: string, content: string) {
  const text = content.replaceAll("\r\n", "\n");
  const end = text.indexOf("\n---\n", 4);
  if (!text.startsWith("---\n") || end < 0) throw Error();
  const doc = parseDocument(text.slice(4, end), { schema: "core", prettyErrors: false });
  if (doc.errors.length || doc.warnings.length) throw Error();
  const info = metadata.parse(doc.toJS({ maxAliasCount: 0 }));
  if (info.name !== folder) throw Error();
  for (const pattern of info.triggers.regex) new RegExp(pattern, "iu");
  const skill = SkillPreferenceSchema.parse({
    name: info.name,
    instructions: text.slice(end + 5).trim(),
    tools: info["allowed-tools"],
  });
  Object.freeze(skill.tools);
  return Object.freeze({
    name: info.name,
    description: info.description,
    triggers: info.triggers,
    skill: Object.freeze(skill),
  });
}
type Skill = ReturnType<typeof parseSkill>;
export async function loadSkills(root: string): Promise<readonly Skill[]> {
  try {
    const folders = (await listDirectory(root, "skills")).filter((entry) => entry.endsWith("/"));
    if (folders.length > 16) throw Error();
    const result: Skill[] = [];
    for (const folder of folders) {
      const file = await readText(root, "skills/" + folder + "SKILL.md");
      if (file.truncated) throw Error();
      result.push(parseSkill(folder.slice(0, -1), file.content));
    }
    return Object.freeze(result);
  } catch {
    throw Error("INVALID_SKILLS");
  }
}

// One bounded worker per enabled turn. A timeout cannot leave a regex running on the terminal thread.
export async function matchSkill(
  skills: readonly Skill[],
  text: string,
  signal?: AbortSignal,
): Promise<SkillPreference | undefined> {
  signal?.throwIfAborted();
  if (!skills.length) return;
  const worker = new Worker(new URL("./skill-match.mjs", import.meta.url), {
    workerData: { rules: skills.map((s) => s.triggers), text },
    execArgv: [],
    env: {},
    resourceLimits: { maxOldGenerationSizeMb: 32, stackSizeMb: 2 },
  });
  try {
    return await new Promise((resolve, reject) => {
      const fail = () => reject(Error("SKILL_MATCH_FAILED"));
      const timer = setTimeout(fail, 500);
      signal?.addEventListener("abort", fail, { once: true });
      worker.once("error", fail);
      worker.once("message", (index: number) => resolve(skills[index]?.skill));
      worker.once("exit", () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", fail);
        fail();
      });
    });
  } finally {
    await worker.terminate();
  }
}
