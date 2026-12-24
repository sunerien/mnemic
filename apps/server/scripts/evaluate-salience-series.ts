import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { runEvaluation } from "./evaluation-cli.js";
import { parseSeries, runSalienceSeries, seriesCsv } from "./salience-series.js";

await runEvaluation(
  async (value) => {
    const input = parseSeries(value);
    const raw = process.env.MNEMIC_SALIENCE_TEST_URL;
    if (!raw || raw.includes("?") || raw.includes("#")) throw Error("TEST_DATABASE_REQUIRED");
    const url = new URL(raw);
    if (
      !["postgres:", "postgresql:"].includes(url.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      !/^\/(?:test|mnemic_test|mnemic_isolated_[a-f0-9]{32})$/.test(url.pathname) ||
      url.port === "0" ||
      !url.username
    )
      throw Error("INVALID_TEST_DATABASE");

    const client = postgres({
      // Keep IPv6 literal and port together. The scalar driver path splits hosts on colons.
      host: [url.hostname === "[::1]" ? "::1" : url.hostname],
      port: [Number(url.port || 5432)],
      database: url.pathname.slice(1),
      username: decodeURIComponent(url.username),
      password: () => decodeURIComponent(url.password),
      max: 1,
      connect_timeout: 5,
      connection: { statement_timeout: 10000 },
      onnotice: () => {},
    });
    try {
      return await runSalienceSeries(drizzle(client), input);
    } finally {
      await client.end({ timeout: 5 });
    }
  },
  "SALIENCE_SERIES_FAILED",
  seriesCsv,
);
