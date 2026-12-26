import { z } from "zod";
import { FileToolName } from "./tool-event.js";

const utf8 = (text: string) => new TextEncoder().encode(text);
const privateNames = new Set([
  ".git",
  ".ssh",
  ".aws",
  ".gnupg",
  "node_modules",
  "dist",
  "coverage",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
]);
/** Common sensitive/generated names only; not complete secret detection or a gitignore engine. */
export function isBlockedProjectPath(path: string): boolean {
  return path.split("/").some((part) => {
    const name = part.toLowerCase();
    return (
      privateNames.has(name) ||
      name === ".env" ||
      name.startsWith(".env.") ||
      /\.(pem|key|p12|pfx)$/i.test(name)
    );
  });
}
/** Canonical relative paths only. This validates client declarations, never reads server paths. */
const Path = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (path) =>
      !/[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069\\]/u.test(path) &&
      !path.startsWith("/") &&
      !path.startsWith("~") &&
      !/^[a-z]:/i.test(path) &&
      !isBlockedProjectPath(path) &&
      (path === "." ||
        path.split("/").every((part) => part !== "" && part !== "." && part !== "..")),
    "非法项目相对路径",
  );
/** CLI-only restriction. Keep the persisted attachment contract backward compatible. */
export function isApprovalStorePath(path: string): boolean {
  return path.split("/").some((part) => part.toLowerCase() === ".mnemic-approvals");
}
const ToolPath = Path.refine((path) => !isApprovalStorePath(path));
export const ToolReadSchema = z.object({ path: ToolPath.refine((p) => p !== ".") }).strict();
export const ToolListSchema = z.object({ path: ToolPath }).strict();
export const ToolWriteSchema = ToolReadSchema.extend({
  content: z
    .string()
    .max(65536)
    .refine((s) => !s.includes("\0") && !/\p{Cs}/u.test(s) && utf8(s).length <= 65536),
});
const fields = {
  kind: z.enum(["file", "directory"]),
  path: Path,
  truncated: z.boolean(),
};
const validKind = (value: { kind: string; path: string }) =>
  value.path !== "." || value.kind === "directory";
export const ProjectAttachmentSchema = z
  .object({
    ...fields,
    content: z
      .string()
      .max(16_384)
      .refine(
        (text) =>
          utf8(text).length <= 16_384 &&
          new TextDecoder("utf-8", { ignoreBOM: true }).decode(utf8(text)) === text &&
          !Array.from(text).some((char) => {
            const code = char.codePointAt(0)!;
            return code === 127 || (code < 32 && code !== 9 && code !== 10 && code !== 13);
          }),
        "文件须为合法 Unicode 且不超过 16 KiB",
      ),
  })
  .strict()
  .refine(validKind, "根路径只能表示目录");
export const FileEvidenceMetadataSchema = z
  .object({
    ...fields,
    version: z.literal(1),
    parent_message_id: z.string().uuid().toLowerCase(),
    source_type: z.literal("PROJECT_FILE"),
  })
  .strict()
  .refine(validKind, "根路径只能表示目录");
/** A user formatting preference for this turn, never an authorization or an Evidence source. */
export const SkillPreferenceSchema = z
  .object({
    name: z
      .string()
      .max(64)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    instructions: z
      .string()
      .min(1)
      .max(8192)
      .refine(
        (s) =>
          s.trim().length > 0 &&
          utf8(s).length <= 8192 &&
          !/[\p{Cs}\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(s.replace(/[\n\t]/g, "")),
      ),
    tools: z
      .array(FileToolName)
      .max(3)
      .refine((names) => new Set(names).size === names.length),
  })
  .strict();
export type SkillPreference = z.infer<typeof SkillPreferenceSchema>;
export const ChatMessageInputSchema = z
  .object({
    text: z.string().min(1).max(8000),
    skill: SkillPreferenceSchema.optional(),
    attachments: z.array(ProjectAttachmentSchema).max(16).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const files = value.attachments ?? [];
    if (
      files.filter((f) => f.kind === "file").length > 8 ||
      files.filter((f) => f.kind === "directory").length > 8 ||
      files.reduce((n, file) => n + utf8(file.content).length, 0) > 65_536 ||
      new Set(files.map((file) => file.path)).size !== files.length
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["attachments"],
        message: "附件数量、总字节数或路径重复不合法",
      });
  });
export type ProjectAttachment = z.infer<typeof ProjectAttachmentSchema>;
export type FileEvidenceMetadata = z.infer<typeof FileEvidenceMetadataSchema>;

/** A data boundary, not protection against model prompt injection. */
export function renderFileEvidence(
  files: readonly (FileEvidenceMetadata & { content: string })[],
): string {
  if (!files.length) return "";
  const payload = JSON.stringify({ files }).replace(
    /[<>\u202a-\u202e\u2066-\u2069]/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return `<mnemic-file-context>\n${payload}\n</mnemic-file-context>`;
}
