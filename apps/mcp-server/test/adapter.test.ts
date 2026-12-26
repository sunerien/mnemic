import { DEFAULT_FEATURE_FLAGS } from "@mnemic/shared/flags";
import { it, expect, vi } from "vitest";
import { createAdapter } from "../src/adapter.js";
const p = "01900000-0000-7000-8000-000000000001",
  token = "t".repeat(40);
const env = { MNEMIC_PROJECT_ID: p, MNEMIC_AUTH_TOKEN: token };
it.each([
  { MNEMIC_AUTH_TOKEN: "" },
  { MNEMIC_PROJECT_ID: "../x" },
  { MNEMIC_SERVER_URL: "http://evil.invalid" },
  { MNEMIC_SERVER_URL: "https://u:p@evil.invalid" },
  { MNEMIC_SERVER_URL: "https://host.invalid?key=raw" },
])("rejects unsafe configuration without echoing it", (over) => {
  expect(() => createAdapter({ ...env, ...over })).toThrow(/^Invalid Mnemic configuration$/);
});
it("never follows redirects or forwards raw errors, even on ambiguous writes", async () => {
  const transport = vi.fn(
    async (_url: unknown, _init?: RequestInit) => new Response("SECRET" + token, { status: 500 }),
  );
  const call = createAdapter(
    { ...env, MNEMIC_SERVER_URL: "https://example.invalid/api/" },
    transport,
  );
  const r = await call("retain", { text: "keep", confirm: true });
  expect(r.isError).toBe(true);
  expect(JSON.stringify(r)).not.toContain("SECRET");
  expect(transport).toHaveBeenCalledTimes(1);
  const [url, req] = transport.mock.calls[0]!;
  expect(url).toBe("https://example.invalid/api/v1/projects/" + p + "/mcp/retain");
  expect(req?.redirect).toBe("error");
  expect(new Headers(req?.headers).get("authorization")).toBe("Bearer " + token);
});
it("rejects tool name and argument overrides before HTTP", async () => {
  const transport = vi.fn();
  const call = createAdapter(env, transport);
  for (const name of [
    "constructor",
    "toString",
    "get_memory",
    "list_pending",
    "list_memories",
    "recall",
    "delete_memory",
    "retain",
  ]) {
    expect((await call(name, { project_id: p, text: "body", confirm: true })).isError).toBe(true);
  }
  expect(transport).not.toHaveBeenCalled();
});
it("forwards only a denial for missing or string confirmation", async () => {
  const transport = vi.fn(async (_url: unknown, _init?: RequestInit) =>
    Response.json({}, { status: 400 }),
  );
  const call = createAdapter(env, transport);
  for (const confirm of [undefined, false, "true", 1]) {
    const r = await call("retain", { text: "secret", confirm });
    expect(r.isError).toBe(true);
    expect(transport.mock.calls.at(-1)?.[1]?.body).toBe('{"confirm":false}');
  }
});
it("rejects foreign pending data and mismatched deletion receipts", async () => {
  const other = p.slice(0, -1) + "2";
  const call = createAdapter(env, async (url) =>
    Response.json(
      String(url).includes("pending")
        ? [{ id: p, projectId: other, evidenceId: p, status: "pending", candidate: "SECRET" }]
        : { id: other, status: "deleted" },
    ),
  );
  expect((await call("list_pending", {})).isError).toBe(true);
  expect((await call("delete_memory", { id: p, confirm: true })).isError).toBe(true);
});
it("does not fall back to the anchor when replay has no memory", async () => {
  const candidate = {
    beliefVersionId: p,
    keywordScore: 1,
    vectorScore: null,
    fusedScore: 0.3,
    selected: true,
    reason: "top_k",
  };
  const call = createAdapter(env, async () =>
    Response.json({
      project_id: p,
      query: "db",
      abstained: false,
      candidates: [
        { ...candidate, subject: "project", attribute: "db", value: "OLD", beliefId: p },
      ],
      read_time_context: { abstained: true, memories: [] },
      trace: {
        id: p,
        flags_snapshot: {
          schema_version: 1,
          revision: 1,
          flags: { ...DEFAULT_FEATURE_FLAGS, read_time_resolution: true },
        },
        reinforce_enabled: false,
        candidate_count: 1,
        truncated: false,
        candidates: [candidate],
      },
    }),
  );
  const r = await call("recall", { query: "db" });
  expect(r.isError).toBeFalsy();
  expect(JSON.parse(r.content[0]!.text)).toEqual({ abstained: true, memories: [] });
});
it("fails closed for oversized replies", async () => {
  const call = createAdapter(env, async () => new Response(" ".repeat(2100000) + "[]"));
  expect((await call("list_pending", {})).isError).toBe(true);
});

it.each([
  [429, "MODEL_QUOTA_EXCEEDED", "MODEL_QUOTA_EXCEEDED"],
  [503, "MODEL_QUOTA_UNAVAILABLE", "MODEL_QUOTA_UNAVAILABLE"],
  [429, "RATE_LIMITED", "HTTP_429"],
  [503, "INTERNAL_ERROR", "WRITE_UNCONFIRMED_CHECK_BEFORE_RETRY"],
  [503, "MODEL_QUOTA_EXCEEDED", "WRITE_UNCONFIRMED_CHECK_BEFORE_RETRY"],
] as const)(
  "retain distinguishes %i %s without replaying the write",
  async (status, code, expected) => {
    const transport = vi.fn(async () =>
      Response.json({ status, code, detail: "private" }, { status }),
    );
    const r = await createAdapter(env, transport)("retain", { text: "keep", confirm: true });
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0]!.text)).toEqual({ error: expected });
    expect(transport).toHaveBeenCalledTimes(1);
  },
);
