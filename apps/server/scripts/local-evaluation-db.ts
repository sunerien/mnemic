import postgres from "postgres";

// Each command has a dedicated local database. Testcontainers and the native
// isolated database helper supply the other two names during integration tests.
export function openEvaluationDb(raw: string | undefined, database: "mnemic_test" | "mnemic_eval") {
  if (!raw || raw.includes("?") || raw.includes("#")) throw Error("TEST_DATABASE_REQUIRED");
  const url = new URL(raw);
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    (url.pathname !== "/" + database &&
      !/^\/(?:test|mnemic_isolated_[a-f0-9]{32})$/.test(url.pathname)) ||
    url.port === "0" ||
    !url.username
  )
    throw Error("INVALID_TEST_DATABASE");

  const client = postgres({
    host: url.hostname === "[::1]" ? "localhost" : url.hostname,
    port: Number(url.port || 5432),
    debug: false,
    database: url.pathname.slice(1),
    username: decodeURIComponent(url.username),
    password: () => decodeURIComponent(url.password),
    max: 1,
    connect_timeout: 5,
    connection: { statement_timeout: 10000 },
    onnotice: () => {},
  });
  // The driver splits scalar host strings on colons. Pin the literal in the
  // parsed host list before the lazy connection opens, preserving the port.
  if (url.hostname === "[::1]") client.options.host[0] = "::1";
  return client;
}
