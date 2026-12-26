import { drizzle } from "drizzle-orm/postgres-js";
import { openEvaluationDb } from "./local-evaluation-db.js";
import { runEvaluation } from "./evaluation-cli.js";
import { parseSeries, runSalienceSeries, seriesCsv } from "./salience-series.js";

await runEvaluation(
  async (value) => {
    const input = parseSeries(value);
    const raw = process.env.MNEMIC_SALIENCE_TEST_URL;
    const client = openEvaluationDb(raw, "mnemic_test");
    try {
      return await runSalienceSeries(drizzle(client), input);
    } finally {
      await client.end({ timeout: 5 });
    }
  },
  "SALIENCE_SERIES_FAILED",
  seriesCsv,
);
