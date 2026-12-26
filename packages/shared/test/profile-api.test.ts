import { expect, it, vi } from "vitest";
import { createApiClient } from "../src/api.js";

it("reads profile revisions and history using only authenticated GET requests", async () => {
  const fetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response("{}"));
  const api = createApiClient({ baseUrl: "https://example.invalid", token: "fixture", fetch });
  await api.getProjectProfile("p");
  await api.getProjectProfile("p", 2);
  await api.listProfileVersions("p", 9);
  expect(
    fetch.mock.calls.map(([url]) => new URL(String(url)).pathname + new URL(String(url)).search),
  ).toEqual([
    "/v1/projects/p/profile",
    "/v1/projects/p/profile?revision=2",
    "/v1/projects/p/profile/versions?before=9",
  ]);
  for (const [, init] of fetch.mock.calls) {
    expect(init?.method ?? "GET").toBe("GET");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture");
  }
});
