import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";
import { prepareAgentsDocument } from "@mnemic/shared";
import ProfileView from "../src/views/ProfileView.vue";
import type { ProjectProfile, ProfileHistory } from "@mnemic/shared";

const p = "0192af7d-b792-7a41-90f8-9f0b2d6c6d8a",
  other = "0192af91-0000-7000-8000-000000000200";
const time = "2026-10-01T00:00:00Z";
function page(revision = 2, project_id = p): ProjectProfile {
  return {
    project_id,
    revision,
    compiled_at: time,
    unavailable_count: 1,
    entries: [
      {
        section: "stack",
        subject: "app",
        attribute: "database",
        belief_id: p,
        version_id: other,
        value: revision === 2 ? "SQLite" : "PostgreSQL",
      },
    ],
  };
}
function api() {
  return {
    downloadAgentsDocument: vi.fn(
      async (id: string) => (await prepareAgentsDocument("", id, page(2, id))).text,
    ),
    getProjectProfile: vi.fn(async (id: string, r?: number) => page(r, id)),
    listProfileVersions: vi.fn(async (id: string, _before?: number): Promise<ProfileHistory> => ({
      project_id: id,
      versions: [{ revision: 1, compiled_at: time }],
      next_before: null,
    })),
  };
}
function view(client = api()) {
  return mount(ProfileView, {
    props: { projectId: p, api: client },
    global: { stubs: { RouterLink: true } },
  });
}
it("shows the latest facts and switches to a read-only historical version with unavailable sources", async () => {
  const client = api(),
    v = view(client);
  await flushPromises();
  expect(v.text()).toContain("SQLite");
  expect(v.text()).toContain("技术栈");
  expect(v.text()).toContain("1 条来源");
  await v.get('button[aria-label="查看版本 1"]').trigger("click");
  await flushPromises();
  expect(client.getProjectProfile).toHaveBeenLastCalledWith(p, 1);
  expect(v.text()).toContain("PostgreSQL");
  expect(v.text()).not.toContain("下载 AGENTS.md");
  expect(v.text()).not.toContain("SQLite");
  expect(v.find("form").exists()).toBe(false);
  await v.get('button[aria-label="刷新画像"]').trigger("click");
  await flushPromises();
  expect(v.text()).toContain("SQLite");
});
it("ignores a late page from a previous project", async () => {
  const client = api();
  let release!: (value: ProjectProfile) => void;
  client.getProjectProfile.mockImplementationOnce(
    () =>
      new Promise((r) => {
        release = r;
      }),
  );
  const v = view(client);
  await v.setProps({ projectId: other });
  await flushPromises();
  release(page(1));
  await flushPromises();
  expect(v.text()).toContain("SQLite");
  expect(v.text()).not.toContain("PostgreSQL");
});
it("refuses mis-scoped content and does not display internal failures", async () => {
  const client = api();
  client.getProjectProfile
    .mockResolvedValueOnce(page(1, other))
    .mockRejectedValueOnce(Error("private-message"));
  const v = view(client);
  await flushPromises();
  expect(v.get('[role="alert"]').text()).toContain("无法加载");
  expect(v.text()).not.toContain("PostgreSQL");
  await v.get('button[aria-label="刷新画像"]').trigger("click");
  await flushPromises();
  expect(v.text()).not.toContain("private-message");
});
it("shows an empty project before its first background compilation", async () => {
  const client = api();
  client.getProjectProfile.mockResolvedValueOnce({
    ...page(),
    revision: 0,
    compiled_at: null,
    entries: [],
    unavailable_count: 0,
  });
  const v = view(client);
  await flushPromises();
  expect(v.text()).toContain("暂无项目画像");
  expect(v.text()).not.toContain("下载 AGENTS.md");
  expect(client.listProfileVersions).not.toHaveBeenCalled();
});

it("keeps the selected revision while retrying a mis-scoped history page", async () => {
  const client = api();
  client.getProjectProfile.mockResolvedValueOnce(page(3));
  client.listProfileVersions
    .mockResolvedValueOnce({
      project_id: p,
      versions: [{ revision: 2, compiled_at: time }],
      next_before: 2,
    })
    .mockResolvedValueOnce({
      project_id: other,
      versions: [{ revision: 1, compiled_at: time }],
      next_before: null,
    });
  const v = view(client);
  await flushPromises();
  await v.get('button[aria-label="查看版本 2"]').trigger("click");
  await flushPromises();
  const more = () => v.findAll("button").find((b) => b.text().includes("加载"))!;
  await more().trigger("click");
  await flushPromises();
  expect(v.find('button[aria-label="查看版本 1"]').exists()).toBe(false);
  await more().trigger("click");
  await flushPromises();
  expect(v.find('button[aria-label="查看版本 1"]').exists()).toBe(true);
  expect(client.listProfileVersions.mock.calls).toEqual([
    [p, 3],
    [p, 2],
    [p, 2],
  ]);
  expect(v.text()).toContain("SQLite");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function captureDownload() {
  vi.stubGlobal("crypto", webcrypto);
  const createObjectURL = vi.fn(() => "blob:test");
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
  const clicked = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  return { createObjectURL, revokeObjectURL, clicked };
}
const download = 'button[aria-label="下载 AGENTS.md"]';
it("downloads only the displayed latest revision once and releases the file URL", async () => {
  const { clicked, createObjectURL, revokeObjectURL } = captureDownload();
  const client = api(),
    v = view(client);
  await flushPromises();
  await v.get(download).trigger("click");
  await vi.waitFor(() => expect(clicked).toHaveBeenCalledTimes(1));
  expect(clicked.mock.instances[0]).toMatchObject({ download: "AGENTS.md", href: "blob:test" });
  expect(client.downloadAgentsDocument.mock.calls).toEqual([[p]]);
  expect(createObjectURL).toHaveBeenCalledWith(expect.any(Blob));
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:test");
});
it("refuses a stale export without reflecting its contents", async () => {
  const { createObjectURL } = captureDownload();
  const client = api(),
    v = view(client);
  client.downloadAgentsDocument.mockResolvedValueOnce("private-message");
  await flushPromises();
  await v.get(download).trigger("click");
  await vi.waitFor(() => expect(v.get('[role="alert"]').text()).toContain("下载失败"));
  expect(v.text()).not.toContain("private-message");
  expect(createObjectURL).not.toHaveBeenCalled();
});
it("discards pending downloads when switching projects", async () => {
  const { createObjectURL } = captureDownload();
  let release!: (s: string) => void;
  const client = api(),
    v = view(client);
  const first = (await prepareAgentsDocument("", p, page())).text;
  client.downloadAgentsDocument.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  await flushPromises();
  await v.get(download).trigger("click");
  expect(v.get(download).attributes("disabled")).toBeDefined();
  await v.setProps({ projectId: other });
  release(first);
  await flushPromises();
  expect(createObjectURL).not.toHaveBeenCalled();
  expect(v.find('[role="alert"]').exists()).toBe(false);
});
