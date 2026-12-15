import { flushPromises, mount } from "@vue/test-utils";
import { expect, it, vi } from "vitest";
import Setup from "../src/LocalSetup.vue";
const project = { id: "0192af7d-b792-7a41-90f8-9f0b2d6c6d8a", name: "demo" };
it("creates a project, saves missing slots only and sends only on explicit submit", async () => {
  const slot = { model: "ready" };
  const api = {
    commitConversation: vi.fn(),
    localProjects: vi.fn().mockResolvedValue([]),
    createLocalProject: vi.fn().mockResolvedValue(project),
    getConfig: vi
      .fn()
      .mockResolvedValueOnce({ slots: { chat: slot, extraction: slot, embedding: null } })
      .mockResolvedValueOnce({ slots: { chat: slot, extraction: slot, embedding: null } })
      .mockResolvedValue({ slots: { chat: slot, extraction: slot, embedding: slot } }),
    createLocalProvider: vi.fn(),
    createConversation: vi.fn().mockResolvedValue({ id: project.id, project_id: project.id }),
    sendMessage: vi.fn().mockResolvedValue({ answer: "answer" }),
  };
  const w = mount(Setup, { props: { api } });
  await flushPromises();
  await w.get('[aria-label="新项目名称"]').setValue("demo");
  await w.get("form").trigger("submit");
  await flushPromises();
  expect(api.createLocalProject).toHaveBeenCalledWith("demo");
  expect(w.findAll("input[type=password]")).toHaveLength(1);
  await w.get("input[type=password]").setValue("offline-secret");
  await w.get("form").trigger("submit");
  await flushPromises();
  expect(api.createLocalProvider).toHaveBeenCalledOnce();
  expect(api.createLocalProvider).toHaveBeenCalledWith(
    expect.objectContaining({
      models: { embedding: "text-embedding-v4" },
      api_key: "offline-secret",
    }),
  );
  expect(w.html()).not.toContain("offline-secret");
  expect(api.sendMessage).not.toHaveBeenCalled();
  await w.get("textarea").setValue("hello");
  await w.get("form").trigger("submit");
  await flushPromises();
  expect(api.sendMessage).toHaveBeenCalledWith(project.id, project.id, "hello");
  expect(w.text()).toContain("answer");
});
it("selects an existing project and keeps server errors out of the page", async () => {
  const api = {
    commitConversation: vi.fn(),
    createLocalProject: vi.fn(),
    createConversation: vi.fn(),
    sendMessage: vi.fn(),
    createLocalProvider: vi.fn(),
    localProjects: vi.fn().mockResolvedValue([project]),
    getConfig: vi.fn().mockRejectedValue(Error("SECRET")),
  };
  const w = mount(Setup, { props: { api } });
  await flushPromises();
  await w.get("[data-project]").trigger("click");
  await flushPromises();
  expect(w.text()).not.toContain("SECRET");
  expect(w.get("[role=alert]").text()).toBeTruthy();
});
it("recovers from a partial save without sending a second copy of the text key", async () => {
  const slots: {
    chat: null | { model: string };
    extraction: null | { model: string };
    embedding: null | { model: string };
  } = { chat: null, extraction: null, embedding: null };
  const api = {
    commitConversation: vi.fn(),
    localProjects: vi.fn().mockResolvedValue([project]),
    createLocalProject: vi.fn(),
    getConfig: vi.fn().mockImplementation(async () => ({ slots: { ...slots } })),
    createLocalProvider: vi
      .fn()
      .mockImplementationOnce(async () => {
        slots.chat = slots.extraction = { model: "text" };
      })
      .mockRejectedValueOnce(Error("SECRET"))
      .mockImplementationOnce(async () => {
        slots.embedding = { model: "vector" };
      }),
    createConversation: vi.fn(),
    sendMessage: vi.fn(),
  };
  const w = mount(Setup, { props: { api } });
  await flushPromises();
  await w.get("[data-project]").trigger("click");
  await flushPromises();
  for (const field of w.findAll("input[type=password]")) await field.setValue("offline-secret");
  await w.get("form").trigger("submit");
  await flushPromises();
  expect(w.get("[role=alert]").text()).not.toContain("SECRET");
  expect(w.findAll("input[type=password]")).toHaveLength(1);
  expect((w.get("input[type=password]").element as HTMLInputElement).value).toBe("");
  await w.get("input[type=password]").setValue("new-vector");
  await w.get("form").trigger("submit");
  await flushPromises();
  expect(api.createLocalProvider.mock.calls.map(([data]) => data.name)).toEqual([
    "local-deepseek",
    "local-dashscope",
    "local-dashscope",
  ]);
  expect(w.find("textarea").exists()).toBe(true);
});
