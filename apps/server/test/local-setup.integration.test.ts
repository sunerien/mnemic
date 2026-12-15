import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { localSession, localSettings } from "../src/local-setup.js";
import { setupTestDb, type TestDb } from "./db-helper.js";
import { parseEnv } from "node:util";
import { randomUUID } from "node:crypto";

const token = "T".repeat(48);
const origin = "http://127.0.0.1:5173";
let t: TestDb;
beforeAll(async () => {
  t = await setupTestDb();
});
afterAll(async () => {
  await t?.close();
});
it("fills only blank settings and preserves existing secrets and unrelated values", () => {
  const text = localSettings(
    "OTHER=unchanged\nMNEMIC_AUTH_TOKEN=" + token + "\nMNEMIC_MASTER_KEY=  # empty\n",
    false,
  );
  expect(parseEnv(text)).toEqual({
    OTHER: "unchanged",
    MNEMIC_AUTH_TOKEN: token,
    MNEMIC_MASTER_KEY: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(localSettings(text, true)).toBe(text);
  expect(parseEnv(localSettings("", false)).MNEMIC_AUTH_TOKEN).toMatch(/^[a-f0-9]{64}$/);
});
it("never replaces a missing key over saved providers or ambiguous settings", () => {
  expect(() => localSettings("", true)).toThrow();
  for (const bad of [
    "MNEMIC_AUTH_TOKEN=short",
    "MNEMIC_MASTER_KEY=invalid",
    "MNEMIC_MASTER_KEY=\nMNEMIC_MASTER_KEY=",
  ])
    expect(() => localSettings(bad, false)).toThrow();
});
it("keeps local endpoints off on normal instances", async () => {
  const app = buildApp({ db: t.db, authToken: token });
  try {
    expect(
      (await app.inject({ url: "/local/projects", headers: { authorization: "Bearer " + token } }))
        .statusCode,
    ).toBe(404);
  } finally {
    await app.close();
  }
});
it("exchanges a one-use ticket for an origin-bound session, not the server token", async () => {
  let now = 0;
  const local = localSession(() => now);
  const app = buildApp({ authToken: token, db: t.db, corsOrigin: origin, local });
  const auth = (value: string) => ({ origin, authorization: "Bearer " + value });
  const ticket = auth(local.ticket);
  const url = "/local/projects";
  const name = randomUUID();
  const exchange = { method: "POST" as const, url: "/local/session", headers: ticket };
  try {
    expect((await app.inject({ url, headers: ticket })).statusCode).toBe(401);
    expect(
      (await app.inject({ ...exchange, headers: { ...ticket, origin: "https://example.org" } }))
        .statusCode,
    ).toBe(401);
    expect((await app.inject({ ...exchange, remoteAddress: "192.0.2.1" })).statusCode).toBe(401);
    const res = await app.inject(exchange);
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).not.toContain(token);
    expect((await app.inject(exchange)).statusCode).toBe(401);
    const headers = auth(res.json().session);
    expect((await app.inject({ url, headers: { ...headers, origin: "null" } })).statusCode).toBe(
      401,
    );
    expect((await app.inject({ url, method: "POST", payload: { name } })).statusCode).toBe(401);
    for (const payload of [{ name: "  " }, { name, id: randomUUID() }, { name: "x".repeat(81) }])
      expect((await app.inject({ method: "POST", url, headers, payload })).statusCode).toBe(400);
    const create = () =>
      app.inject({ method: "POST", url, headers, payload: { name: " " + name + " " } });
    const [a, b] = await Promise.all([create(), create()]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 409]);
    const project = (a.statusCode === 201 ? a : b).json();
    expect(project).toEqual({ id: expect.any(String), name });
    const list = await app.inject({ url, headers });
    expect(list.json()).toContainEqual(project);
    expect(list.headers["cache-control"]).toBe("no-store");
    now = 12 * 3600000;
    expect((await app.inject({ url, headers })).statusCode).toBe(401);
  } finally {
    try {
      await app.close();
    } finally {
      // The unique fixture name also covers failures before a response ID is read.
      await t.sql`delete from projects where name = ${name}`;
    }
  }
});
it("rejects stale launch tickets", async () => {
  let wall = 0;
  const local = localSession(() => wall);
  const app = buildApp({ authToken: token, db: t.db, corsOrigin: origin, local });
  try {
    const post = {
      method: "POST" as const,
      url: "/local/session",
      headers: { origin, authorization: "Bearer " + local.ticket },
    };
    wall = 60000;
    expect((await app.inject(post)).statusCode).toBe(401);
  } finally {
    await app.close();
  }
});
it("only issues the session through the bootstrap ticket", async () => {
  const app = buildApp({ authToken: token, db: t.db, corsOrigin: origin, local: localSession() });
  try {
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/local/session",
          headers: { origin, authorization: "Bearer " + token },
        })
      ).statusCode,
    ).toBe(401);
  } finally {
    await app.close();
  }
});
