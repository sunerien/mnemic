import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { strict as assert } from "node:assert";
const client = new Client({ name: "offline-mcp-test", version: "1.0.0" });
const env = {
  MNEMIC_PROJECT_ID: process.env.MNEMIC_PROJECT_ID!,
  MNEMIC_SERVER_URL: process.env.MNEMIC_SERVER_URL!,
  MNEMIC_AUTH_TOKEN: process.env.MNEMIC_AUTH_TOKEN!,
};
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["--import", "tsx", "src/index.ts"],
  env,
});
try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    "delete_memory",
    "get_memory",
    "list_memories",
    "list_pending",
    "recall",
    "retain",
  ]);
  for (const t of tools) {
    assert.equal(t.inputSchema.additionalProperties, false);
    if (t.name === "retain" || t.name === "delete_memory")
      assert.ok(t.inputSchema.required?.includes("confirm"));
  }
  const call = async (name: string, args: Record<string, unknown>, error = false) => {
    const response = await client.callTool({ name, arguments: args });
    assert.equal(Boolean(response.isError), error, name + " result");
    assert.ok(!JSON.stringify(response).includes(env.MNEMIC_AUTH_TOKEN));
    const item = Array.isArray(response.content) ? response.content[0] : null;
    assert.equal(item?.type, "text");
    return error ? item.text : JSON.parse(item.text);
  };
  const text = "Our queue-project database is PostgreSQL.";
  await call("retain", { text }, true);
  await call("retain", { text, confirm: "true" }, true);
  const receipt = await call("retain", { text, confirm: true });
  const id = receipt.decisions[0].belief_id;
  assert.equal(receipt.decisions[0].decision, "WRITE");
  assert.equal(receipt.decisions[1].decision, "PENDING");
  assert.equal((await call("list_pending", {}))[0].id, receipt.decisions[1].pending_id);
  assert.equal((await call("list_memories", { q: "database" }))[0].id, id);
  assert.equal((await call("get_memory", { id })).current_value, "PostgreSQL");
  // Keyword retrieval searches the value before the asynchronous embedding is available.
  const context = await call("recall", { query: "PostgreSQL" });
  assert.equal(context.abstained, false);
  assert.equal(context.memories[0].value, "PostgreSQL");
  await call("delete_memory", { id }, true);
  assert.equal((await call("list_memories", {})).length, 1);
  assert.equal((await call("delete_memory", { id, confirm: true })).status, "deleted");
  assert.deepEqual(await call("list_memories", {}), []);
  assert.equal((await call("recall", { query: "PostgreSQL" })).abstained, true);
  console.log(JSON.stringify({ id, context: context.memories[0].value }));
} finally {
  await client.close();
}
