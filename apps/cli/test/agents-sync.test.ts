import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectProfile, ToolEvent } from "@mnemic/shared";
import { ApprovalController } from "../src/approval-controller.js";
import { ApprovalStore } from "../src/approval-store.js";
import { syncAgents } from "../src/agents-sync.js";

const project = randomUUID(),
  conversation = randomUUID();
let root: string, path: string, controller: ApprovalController, profile: ProjectProfile;
const preview = vi.fn<(text: string) => void>();
const getProjectProfile = vi.fn(async (_id: string) => profile);
const recordToolEvent = vi.fn(async (_id: string, event: ToolEvent) => event);
const audit = vi.fn(async () => {});
const sync = () =>
  syncAgents(controller, { getProjectProfile, recordToolEvent }, project, conversation, preview);
async function respond(choice: "once" | "deny") {
  await vi.waitFor(() => expect(controller.pending?.evaluation.allowed_scopes).toEqual(["once"]));
  await controller.answer(controller.pending!.id, choice);
}
beforeEach(async () => {
  vi.clearAllMocks();
  root = await realpath(await mkdtemp(join(tmpdir(), "agents-sync-")));
  path = join(root, "AGENTS.md");
  controller = await ApprovalController.create({
    root,
    projectId: project,
    mode: "auto",
    audit,
    store: new ApprovalStore(join(root, "grants")),
  });
  controller.setSession(conversation);
  profile = {
    project_id: project,
    revision: 1,
    compiled_at: new Date().toISOString(),
    unavailable_count: 0,
    entries: [
      {
        section: "stack",
        subject: "demo",
        attribute: "db",
        value: "PostgreSQL",
        version_id: randomUUID(),
        belief_id: randomUUID(),
      },
    ],
  };
});
afterEach(async () => {
  controller.dispose();
  await rm(root, { recursive: true, force: true });
});
it("requires explicit confirmation even for a generated file in auto, and syncs only the managed block", async () => {
  let task = sync();
  await respond("deny");
  expect((await task).status).toBe("denied");
  await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
  task = sync();
  await respond("once");
  expect((await task).status).toBe("succeeded");
  expect(preview.mock.lastCall?.[0]).toContain("PostgreSQL");
  expect(getProjectProfile.mock.calls[0]).toEqual([project]);
  const old = await readFile(path, "utf8");
  const notes = "\ufeffManual instructions\r\n";
  const tail = "\r\n\r\n## Private\r\nmy-unique-manual-line  ";
  await writeFile(path, notes + old + tail);
  profile = { ...profile, revision: 2, entries: [{ ...profile.entries[0]!, value: "SQLite" }] };
  task = sync();
  await respond("once");
  expect((await task).status).toBe("succeeded");
  const updated = await readFile(path, "utf8");
  expect(updated.startsWith(notes)).toBe(true);
  expect(updated.endsWith(tail)).toBe(true);
  expect(updated).toContain("SQLite");
  expect(updated).not.toContain("PostgreSQL");
  expect(preview.mock.lastCall?.[0]).not.toContain("my-unique-manual-line");
  expect((await sync()).status).toBe("unchanged");
  expect(await readFile(path, "utf8")).toBe(updated);
  expect(audit).toHaveBeenCalledTimes(3);
  expect(recordToolEvent.mock.calls.map(([, e]) => e.tool_name + " " + e.result_status)).toEqual([
    "write_file denied",
    "write_file started",
    "write_file succeeded",
    "read_file started",
    "read_file succeeded",
    "write_file started",
    "write_file succeeded",
    "read_file started",
    "read_file succeeded",
  ]);
  expect(JSON.stringify([audit.mock.calls, recordToolEvent.mock.calls])).not.toMatch(
    /my-unique-manual-line|PostgreSQL|SQLite|AGENTS\.md/,
  );
});
it("rejects stale edits during the read receipt or confirmation", async () => {
  await writeFile(path, "original");
  recordToolEvent
    .mockImplementationOnce(async (_id, e) => e)
    .mockImplementationOnce(async (_id, e) => {
      await writeFile(path, "late edit");
      return e;
    });
  expect((await sync()).status).not.toBe("succeeded");
  expect(controller.pending).toBeNull();
  expect(await readFile(path, "utf8")).toBe("late edit");
  const task = sync();
  await vi.waitFor(() => expect(controller.pending).not.toBeNull());
  await writeFile(path, "concurrent");
  await respond("once");
  expect((await task).status).not.toBe("succeeded");
  expect(await readFile(path, "utf8")).toBe("concurrent");
});
it("refuses symlinks, oversize or non-text input, and read-only access never writes", async () => {
  await symlink(join(root, "other"), path);
  expect((await sync()).status).not.toBe("succeeded");
  await rm(path);
  for (const bytes of [
    Buffer.alloc(17000, 65),
    Buffer.from([0xff]),
    Buffer.from("<!-- mnemic:profile END -->"),
  ]) {
    await writeFile(path, bytes);
    expect((await sync()).status).not.toBe("succeeded");
    expect(await readFile(path)).toEqual(bytes);
  }
  controller.setMode("read-only");
  await writeFile(path, "keep");
  expect((await sync()).status).toBe("denied");
  expect(await readFile(path, "utf8")).toBe("keep");
  expect(preview).not.toHaveBeenCalled();
});
it("never falls back to memories or writes after scope switch, invalid response or lost audit", async () => {
  getProjectProfile.mockRejectedValueOnce(Error("private"));
  expect(JSON.stringify(await sync())).not.toContain("private");
  getProjectProfile.mockResolvedValueOnce({ ...profile, project_id: randomUUID() });
  expect((await sync()).status).toBe("failed");
  getProjectProfile.mockResolvedValueOnce({
    ...profile,
    revision: 0,
    compiled_at: null,
    entries: [],
  });
  expect((await sync()).status).toBe("failed");
  expect(recordToolEvent).not.toHaveBeenCalled();
  recordToolEvent.mockRejectedValueOnce(Error("private"));
  const task = sync();
  await respond("once");
  expect((await task).status).toBe("audit_error");
  getProjectProfile.mockImplementationOnce(async () => {
    controller.setSession(randomUUID());
    return profile;
  });
  expect((await sync()).status).not.toBe("succeeded");
  await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
});
