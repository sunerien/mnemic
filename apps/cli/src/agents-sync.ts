import { prepareAgentsDocument, ProjectProfileSchema, type ApiClient } from "@mnemic/shared";
import type { ApprovalController } from "./approval-controller.js";
import { updateTextFile, type ToolApi } from "./file-tools.js";

export type AgentsApi = ToolApi & Pick<ApiClient, "getProjectProfile">;
export async function syncAgents(
  controller: ApprovalController,
  api: AgentsApi,
  projectId: string,
  conversationId: string,
  preview: (text: string) => void,
) {
  const current = controller.captureScope(projectId, conversationId);
  if (controller.mode === "read-only")
    return {
      status: "denied",
      output: "当前只读。请先用 /permissions confirm 允许审批。",
    } as const;
  try {
    if (!current() || controller.busy) throw Error();
    const profile = ProjectProfileSchema.parse(await api.getProjectProfile(projectId));
    if (!current() || profile.project_id.toLowerCase() !== projectId.toLowerCase()) throw Error();
    if (!profile.revision || !profile.compiled_at)
      return { status: "failed", output: "项目画像尚未发布，请稍后重试。" } as const;
    return await updateTextFile(
      controller,
      api,
      projectId,
      conversationId,
      "AGENTS.md",
      async (source) => {
        const next = await prepareAgentsDocument(source, projectId, profile);
        if (source !== next.text)
          preview("画像 v" + profile.revision + " · AGENTS.md\n" + next.preview);
        return next.text;
      },
    );
  } catch {
    return {
      status: "failed",
      output: "未同步 AGENTS.md。请检查画像、权限、文件大小、维护标记及并发编辑。",
    } as const;
  }
}
