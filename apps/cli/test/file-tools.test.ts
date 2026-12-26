import { randomUUID, createHash } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
  link,
  readdir,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ToolEvent } from "@mnemic/shared";
import type { ApprovalAuditEvent } from "@mnemic/shared/approval-audit";
import { ApprovalController } from "../src/approval-controller.js";
import { ApprovalStore } from "../src/approval-store.js";
import { fileToolRegistry, runFileTool, scopeFileTools } from "../src/file-tools.js";
import { readText, listDirectory } from "../src/file-context.js";
const project = randomUUID(),
  conversation = randomUUID();
let base: string, root: string, controller: ApprovalController;
const approval = vi.fn(async (_e: ApprovalAuditEvent) => {});
const recordToolEvent = vi.fn(async (_p: string, e: ToolEvent) => e);
const call = (tool: string, input: unknown) =>
  runFileTool(controller, { recordToolEvent }, project, conversation, tool, input);
const write = (path = "src/new.txt", content = "demo\n") => call("write_file", { path, content });
const target = () => join(root, "src/new.txt");
async function choose(decision: "once" | "deny" | "session") {
  await vi.waitFor(() => expect(controller.pending).not.toBeNull());
  await controller.answer(controller.pending!.id, decision);
}
beforeEach(async () => {
  approval.mockClear();
  recordToolEvent.mockClear();
  base = await realpath(await mkdtemp(join(tmpdir(), "file-tools-")));
  root = join(base, "repo");
  await mkdir(join(root, "src"), { recursive: true });
  controller = await ApprovalController.create({
    projectId: project,
    root,
    audit: approval,
    store: new ApprovalStore(join(root, "grants")),
  });
  controller.setSession(conversation);
});
afterEach(async () => {
  controller.dispose();
  await rm(base, { recursive: true, force: true });
});
it("hides undeclared tools and denies direct calls even in auto mode", async () => {
  controller.setMode("auto");
  const allow = ["list_dir"];
  const scoped = scopeFileTools(allow);
  allow.push("write_file");
  expect(scoped.registry.map((t) => t.name)).toEqual(["list_dir"]);
  expect(scopeFileTools([]).registry).toEqual([]);
  const invoke = (tool: string, input: unknown) =>
    scoped.run(controller, { recordToolEvent }, project, conversation, tool, input);
  expect((await invoke("write_file", { path: "src/new.txt", content: "no" })).status).toBe(
    "denied",
  );
  await expect(readFile(target())).rejects.toMatchObject({ code: "ENOENT" });
  expect((await invoke("list_dir", { path: "." })).status).toBe("succeeded");
  expect((await invoke("read_file", { path: "src/new.txt" })).status).toBe("denied");
  expect(recordToolEvent.mock.calls.map(([, e]) => e.result_status)).toEqual([
    "denied",
    "started",
    "succeeded",
    "denied",
  ]);
  controller.setMode("read-only");
  expect(
    (
      await scopeFileTools(["write_file"]).run(
        controller,
        { recordToolEvent },
        project,
        conversation,
        "write_file",
        { path: "src/new.txt", content: "no" },
      )
    ).status,
  ).toBe("denied");
});
it("blocks noncanonical paths even at the low-level reader and hides approval data", async () => {
  await writeFile(target(), "text");
  await mkdir(join(root, ".mnemic-approvals"));
  await expect(readText(root, "src/../src/new.txt")).rejects.toMatchObject({
    code: "invalid_path",
  });
  await expect(listDirectory(root, "src/..")).rejects.toMatchObject({ code: "invalid_path" });
  expect(await call("list_dir", { path: "." })).toMatchObject({ output: "src/" });
  expect((await call("list_dir", { path: ".mnemic-approvals" })).status).toBe("denied");
});
it("publishes permissions and runs bounded read/list without sending contents", async () => {
  expect(fileToolRegistry.map((t) => [t.name, t.permission])).toEqual([
    ["read_file", "read"],
    ["list_dir", "read"],
    ["write_file", "write"],
  ]);
  await writeFile(target(), "local-content");
  await writeFile(join(root, "src/.env"), "secret");
  expect(await call("list_dir", { path: "src" })).toMatchObject({
    status: "succeeded",
    output: "new.txt",
  });
  expect(await call("read_file", { path: "src/new.txt" })).toMatchObject({
    status: "succeeded",
    output: "local-content",
  });
  expect(recordToolEvent.mock.calls.map(([, e]) => e.result_status)).toEqual([
    "started",
    "succeeded",
    "started",
    "succeeded",
  ]);
  expect(JSON.stringify(recordToolEvent.mock.calls)).not.toMatch(/new.txt|local-content|secret/);
  await writeFile(target(), "x".repeat(18000));
  const result = await call("read_file", { path: "src/new.txt" });
  expect(result.output).toContain("已截断");
  expect(result.output.length).toBeLessThan(17000);
});
it("does not execute writes by default, during a prompt or after refusal", async () => {
  expect((await write()).status).toBe("denied");
  controller.setMode("confirm");
  const task = write();
  await vi.waitFor(() => expect(controller.pending).not.toBeNull());
  expect(await readdir(join(root, "src"))).toEqual([]);
  await choose("deny");
  expect((await task).status).toBe("denied");
  expect(await readdir(join(root, "src"))).toEqual([]);
  expect(recordToolEvent.mock.calls.map(([, e]) => e.result_status)).toEqual(["denied", "denied"]);
});
it("audits an existing target as overwrite even when the user refuses", async () => {
  await writeFile(target(), "original");
  controller.setMode("auto");
  const task = write();
  await choose("deny");
  expect((await task).status).toBe("denied");
  expect(await readFile(target(), "utf8")).toBe("original");
  expect(approval.mock.calls[0]![0]).toMatchObject({
    operation: "file.overwrite",
    decision: "deny",
    request_id: recordToolEvent.mock.calls[0]![1].call_id,
  });
});
it("binds the exact input, scope, approval and audit IDs before waiting", async () => {
  controller.setMode("confirm");
  const input = { path: "src/new.txt", content: "original" };
  const task = call("write_file", input);
  input.path = "changed";
  input.content = "changed";
  await choose("once");
  expect((await task).status).toBe("succeeded");
  expect(await readFile(target(), "utf8")).toBe("original");
  expect(await readdir(join(root, "src"))).toEqual(["new.txt"]);
  const e = approval.mock.calls[0]![0];
  expect(e.target_hash).toBe(createHash("sha256").update(target()).digest("hex"));
  for (const [, event] of recordToolEvent.mock.calls)
    expect(event).toMatchObject({
      project_id: project,
      conversation_id: conversation,
      call_id: e.request_id,
      target_path_hash: e.target_hash,
    });
});
it("auto creates only, an overwrite requires once even with a session grant", async () => {
  controller.setMode("confirm");
  const first = write();
  await choose("session");
  await first;
  await rm(target());
  expect((await write()).status).toBe("succeeded");
  controller.setMode("auto");
  const overwrite = write("src/new.txt", "overwritten");
  await vi.waitFor(() => expect(controller.pending?.evaluation.allowed_scopes).toEqual(["once"]));
  expect(await readFile(target(), "utf8")).toBe("demo\n");
  await choose("once");
  expect((await overwrite).status).toBe("succeeded");
  expect(await readFile(target(), "utf8")).toBe("overwritten");
});
it.each([
  "../bad",
  "/tmp/bad",
  "./.git/config",
  ".env",
  "src/../.ssh/key",
  "grants/evil",
  "bad\\file",
  "bad\u202epath",
  ".",
  "src/",
])("refuses unsafe targets %s", async (path) => {
  controller.setMode("auto");
  expect((await write(path)).status).toBe("denied");
  expect(await readdir(join(root, "src"))).toEqual([]);
});
it("refuses unsupported names, invalid schemas, grants and forged context", async () => {
  controller.setMode("auto");
  for (const args of [
    { path: "new", content: "safe", confirm: true },
    { path: "new", content: "x".repeat(65537) },
    { path: "new", content: "\ud800" },
  ])
    expect((await call("write_file", args)).status).toBe("denied");
  for (const name of ["toString", "shell", "__proto__"])
    expect((await call(name, {})).status).toBe("denied");
  expect(
    (
      await runFileTool(controller, { recordToolEvent }, project, randomUUID(), "write_file", {
        path: "new",
        content: "bad",
      })
    ).status,
  ).toBe("denied");
  expect(await readdir(root)).toEqual(["src"]);
});
it("rejects symlinks, hard links, and special targets", async () => {
  controller.setMode("auto");
  await writeFile(join(base, "file"), "outside");
  await symlink(join(base, "file"), target());
  await symlink(base, join(root, "external"));
  await link(join(base, "file"), join(root, "alias"));
  for (const path of ["src/new.txt", "external/file", "alias", "src"]) {
    expect((await write(path)).status).toBe("denied");
    expect((await call("read_file", { path })).status).not.toBe("succeeded");
  }
  expect(await readFile(join(base, "file"), "utf8")).toBe("outside");
});
it.each(["create", "overwrite", "directory", "cancel"] as const)(
  "refuses a %s race during the audit wait",
  async (kind) => {
    controller.setMode("auto");
    if (kind === "overwrite") await writeFile(target(), "previous");
    recordToolEvent.mockImplementationOnce(async (_p, event) => {
      if (kind === "directory") {
        await rename(join(root, "src"), join(root, "old"));
        await symlink(base, join(root, "src"));
      } else if (kind === "cancel") controller.cancelRequest();
      else await writeFile(target(), "concurrent");
      return event;
    });
    const task = write();
    if (kind === "overwrite") await choose("once");
    expect((await task).status).not.toBe("succeeded");
    if (kind === "directory" || kind === "cancel")
      await expect(readFile(target())).rejects.toMatchObject({ code: "ENOENT" });
    else expect(await readFile(target(), "utf8")).toBe("concurrent");
    expect(recordToolEvent.mock.calls.at(-1)![1].result_status).toBe("failed");
  },
);
it("fails closed on a missing or mismatched start receipt, reports a lost final receipt without replay", async () => {
  controller.setMode("auto");
  approval.mockRejectedValueOnce(Error("private"));
  expect((await write()).status).toBe("denied");
  recordToolEvent.mockImplementationOnce(async (_p, e) => ({ ...e, call_id: randomUUID() }));
  expect((await write()).status).toBe("audit_error");
  await expect(readFile(target())).rejects.toMatchObject({ code: "ENOENT" });
  recordToolEvent
    .mockImplementationOnce(async (_p, e) => e)
    .mockRejectedValueOnce(Error("private"));
  const result = await write();
  expect(result.status).toBe("audit_error");
  expect(result.output).toContain("已写入");
  expect(result.output).not.toContain("private");
  expect(await readFile(target(), "utf8")).toBe("demo\n");
});
