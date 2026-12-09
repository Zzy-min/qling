import test from "node:test";
import assert from "node:assert/strict";

import { probeMcpServer } from "../../dist/desktop/mcp-probe.js";

test("probeMcpServer skips disabled servers without spawning anything", async () => {
  const result = await probeMcpServer({
    name: "disabled-server",
    command: "definitely-not-a-real-binary-qling",
    args: [],
    enabled: false,
  });
  assert.equal(result.status, "disabled");
  assert.equal(result.name, "disabled-server");
  assert.deepEqual(result.tools, []);
  assert.equal(result.toolCount, 0);
});

test("probeMcpServer reports spawn failures instead of throwing", async () => {
  const result = await probeMcpServer(
    {
      name: "broken-server",
      command: "definitely-not-a-real-binary-qling",
      args: ["--nope"],
      enabled: true,
    },
    { timeoutMs: 1500 }
  );
  assert.equal(result.name, "broken-server");
  assert.equal(result.status, "failed");
  assert.equal(result.toolCount, 0);
  assert.ok(typeof result.error === "string" && result.error.length > 0, "a failure must carry its reason");
  assert.ok(result.latencyMs >= 0);
});
