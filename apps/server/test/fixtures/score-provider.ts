import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { QWEN_RERANKER_MODEL } from "@mnemic/shared/management";
import { createRerankerProvider } from "../../src/providers/reranker.js";
import { TEST_MASTER_KEY } from "../test-keys.js";
import type { TestDb } from "../db-helper.js";

export async function withScore(
  t: TestDb,
  test: (id: string, requests: string[][]) => Promise<void>,
  fail = false,
) {
  const requests: string[][] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const { text_2: docs } = JSON.parse(body) as { text_2: string[] };
    requests.push(docs);
    res.writeHead(fail ? 503 : 200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        object: "list",
        model: QWEN_RERANKER_MODEL,
        data: docs.map((_, index) => ({
          object: "score",
          index,
          score: (1 + index) / (1 + docs.length),
        })),
        usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
      }),
    );
  });
  await new Promise<void>((resolve, reject) =>
    server.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Expected TCP");
    const stored = await createRerankerProvider(t.db, TEST_MASTER_KEY, {
      name: randomUUID(),
      base_url: "http://127.0.0.1:" + address.port,
      api_key: "offline-score-private",
      config: { endpoint_path: "/score", timeout_ms: 5000 },
    });
    await test(stored.provider_id, requests);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
