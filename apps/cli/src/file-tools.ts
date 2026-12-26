import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { ToolEventSchema, type ToolEvent, type ApiClient } from "@mnemic/shared";
import { ToolListSchema, ToolReadSchema, ToolWriteSchema } from "@mnemic/shared/file-context";
import type { ApprovalController } from "./approval-controller.js";
import { readText, listDirectory } from "./file-context.js";

export type ToolApi = Pick<ApiClient, "recordToolEvent">;
type Result = {
  status: Exclude<ToolEvent["result_status"], "started"> | "audit_error";
  output: string;
};
type Snapshot = { parent: string; directory: string; previous: string | null };
type Input = { path: string; content?: string };
type Tool = {
  name: ToolEvent["tool_name"];
  permission: "read" | "write" | "execute";
  schema: typeof ToolListSchema | typeof ToolReadSchema | typeof ToolWriteSchema;
  execute: (root: string, args: Input, original: Snapshot, exact: boolean) => Promise<string>;
};
const tools: Tool[] = [
  {
    name: "read_file",
    permission: "read",
    schema: ToolReadSchema,
    execute: async (root, { path }, _original, exact) => {
      const file = await readText(root, path, exact);
      return file.content + (file.truncated ? "\n[已截断]" : "");
    },
  },
  {
    name: "list_dir",
    permission: "read",
    schema: ToolListSchema,
    execute: async (root, { path }) => (await listDirectory(root, path)).join("\n") || "空目录",
  },
  {
    name: "write_file",
    permission: "write",
    schema: ToolWriteSchema,
    execute: async (_root, { path, content }, original) => {
      // No shell, interpolation, inherited credentials or project-local node options.
      const child = spawnSync(
        process.execPath,
        [fileURLToPath(new URL("./publish-file.mjs", import.meta.url))],
        {
          cwd: original.parent,
          env: {},
          stdio: ["pipe", "ignore", "ignore"],
          input: JSON.stringify({ ...original, name: basename(path), content }),
          timeout: 5000,
        },
      );
      if (child.status !== 0) throw Error("write unconfirmed");
      return "文件已写入。";
    },
  },
];
// Do not export callable executors. Dispatch and checks must stay together.
export const fileToolRegistry = Object.freeze(
  tools.map(({ name, permission }) => Object.freeze({ name, permission })),
);

function inspect(controller: ApprovalController, path: string, tool: Tool["name"]): Snapshot {
  const root = controller.root,
    absolute = join(root, path);
  const storage = resolve(controller.storageDirectory);
  if (absolute === storage || absolute.startsWith(storage + sep)) throw Error();
  // A canonical component path is required, even for links pointing inside the project.
  const parent = tool === "list_dir" ? absolute : dirname(absolute);
  if (realpathSync(parent) !== parent) throw Error();
  const dir = lstatSync(parent, { bigint: true });
  if (!dir.isDirectory()) throw Error();
  const snapshot = { parent, directory: [dir.dev, dir.ino].join(":") };
  if (tool === "list_dir") return { ...snapshot, previous: null };
  const old = lstatSync(absolute, { bigint: true, throwIfNoEntry: false });
  if (!old && tool === "write_file") return { ...snapshot, previous: null };
  if (!old?.isFile() || old.nlink !== 1n) throw Error();
  return {
    ...snapshot,
    previous: [old.dev, old.ino, old.size, old.mtimeNs, old.ctimeNs].join(":"),
  };
}

export function scopeFileTools(allowed?: readonly string[]) {
  const registry =
    allowed === undefined
      ? fileToolRegistry
      : Object.freeze(fileToolRegistry.filter((tool) => allowed.includes(tool.name)));
  return Object.freeze({ registry, run: dispatch.bind(null, registry) });
}
export const runFileTool = scopeFileTools().run;

async function dispatch(
  registry: typeof fileToolRegistry,
  controller: ApprovalController,
  api: ToolApi,
  projectId: string,
  conversationId: string,
  name: string,
  input: unknown,
  editBase?: Snapshot,
): Promise<Result> {
  const tool = tools.find((t) => t.name === name);
  const current = controller.captureScope(projectId, conversationId);
  const denied = { status: "denied", output: "工具调用已拒绝。" } as const;
  if (!tool || tool.permission === "execute" || !current() || controller.busy) return denied;
  const args = tool.schema.safeParse(input);
  const call_id = randomUUID();
  const target = args.success ? join(controller.root, args.data.path) : null;
  const target_path_hash = createHash("sha256")
    .update(target ?? "invalid")
    .digest("hex");
  async function record(result_status: ToolEvent["result_status"]) {
    const event = ToolEventSchema.parse({
      event_id: randomUUID(),
      call_id,
      project_id: projectId,
      conversation_id: conversationId,
      tool_name: name,
      target_path_hash,
      result_status,
    });
    try {
      const receipt = await api.recordToolEvent(projectId, Object.freeze(event));
      return isDeepStrictEqual(ToolEventSchema.parse(receipt), event);
    } catch {
      return false;
    }
  }
  const auditError = (output: string): Result => ({
    status: "audit_error",
    output: output + " 工具审计未确认，请检查记录，勿自动重试。",
  });
  const refuse = async () => ((await record("denied")) ? denied : auditError(denied.output));
  if (!registry.some((entry) => entry.name === name) || !args.success || target === null)
    return refuse();
  let original: Snapshot;
  try {
    original = inspect(controller, args.data.path, tool.name);
    if (editBase && !isDeepStrictEqual(original, editBase)) return refuse();
  } catch {
    return refuse();
  }
  if (tool.permission === "write") {
    const expected = original.previous === null ? "file.create" : "file.overwrite";
    // A refusal can precede a canonical evaluation. Audit the actual requested operation too.
    const decision = await controller.request({ kind: expected, target }, call_id, !!editBase);
    const check = decision.evaluation;
    if (
      !decision.approved ||
      !check ||
      check.decision === "deny" ||
      check.operation !== expected ||
      check.target !== target ||
      ((editBase || expected === "file.overwrite") &&
        (decision.scope !== "once" || decision.reason !== "confirmed"))
    )
      return refuse();
  }
  if (!(await record("started"))) return auditError("未执行。");
  let result: { status: "succeeded" | "failed"; output: string };
  try {
    if (!current() || !isDeepStrictEqual(inspect(controller, args.data.path, tool.name), original))
      throw Error();
    const output = await tool.execute(controller.root, args.data, original, !!editBase);
    result = { status: "succeeded", output };
  } catch {
    result = { status: "failed", output: "工具执行失败，请核对文件状态。" };
  }
  return (await record(result.status))
    ? result
    : auditError(tool.permission === "write" ? result.output : "未展示读取结果。");
}

/** Bind the read and write to one filesystem snapshot, including the missing-file case. */
export async function updateTextFile(
  controller: ApprovalController,
  api: ToolApi,
  projectId: string,
  conversationId: string,
  path: string,
  prepare: (source: string) => Promise<string>,
): Promise<Result | { status: "unchanged"; output: string }> {
  const current = controller.captureScope(projectId, conversationId);
  const args = ToolReadSchema.parse({ path });
  const base = inspect(controller, args.path, "write_file");
  let source = "";
  if (base.previous !== null) {
    const read = await runFileTool(
      controller,
      api,
      projectId,
      conversationId,
      "read_file",
      args,
      base,
    );
    if (read.status !== "succeeded") return read;
    source = read.output;
  }
  if (!current() || !isDeepStrictEqual(base, inspect(controller, path, "write_file")))
    throw Error("STALE_EDIT");
  const content = await prepare(source);
  if (!current() || !isDeepStrictEqual(base, inspect(controller, path, "write_file")))
    throw Error("STALE_EDIT");
  if (content === source) return { status: "unchanged", output: "文件已同步，无需修改。" };
  return runFileTool(
    controller,
    api,
    projectId,
    conversationId,
    "write_file",
    { path, content },
    base,
  );
}
