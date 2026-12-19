import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";

import { runBrowserFetch } from "../../dist/tools/browser-fetch.js";

test("browser_fetch launches Chromium with the loopback pinned proxy", async (t) => {
  const previous = process.env.QLING_GUARD_ENABLED;
  process.env.QLING_GUARD_ENABLED = "false";
  let launchOptions;
  t.mock.method(chromium, "launch", async (options) => {
    launchOptions = options;
    throw new Error("stop after proxy capture");
  });
  try {
    const result = await runBrowserFetch({ url: "https://example.com/" });
    assert.equal(result.is_error, true);
    assert.match(result.output, /stop after proxy capture/);
    assert.match(launchOptions?.proxy?.server ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(launchOptions?.proxy?.bypass, "<-loopback>");
  } finally {
    if (previous === undefined) delete process.env.QLING_GUARD_ENABLED;
    else process.env.QLING_GUARD_ENABLED = previous;
  }
});
