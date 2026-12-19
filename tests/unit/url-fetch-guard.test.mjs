import test from "node:test";
import assert from "node:assert/strict";
import axios from "axios";

import { runUrlFetch } from "../../dist/tools/url-fetch.js";
import { redactText } from "../../dist/guard.js";

async function withEnv(patch, fn) {
  const prev = {};
  for (const key of Object.keys(patch)) {
    prev[key] = process.env[key];
    const value = patch[key];
    if (value === undefined || value === null) delete process.env[key];
    else process.env[key] = String(value);
  }
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(patch)) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  }
}

test("url_fetch: missing url returns coded error", async () => {
  const result = await runUrlFetch({ url: "" });
  assert.equal(result.is_error, true);
  assert.match(result.output, /^Error: \[URL_FETCH_MISSING_URL\]/);
});

test("url_fetch: prefix policy denies non-allowlisted target", async () => {
  await withEnv(
    {
      QLING_GUARD_ENABLED: "true",
      QLING_GUARD_NETWORK_URL_FETCH_ALLOWED_URL_PREFIXES: JSON.stringify([
        "https://allowlisted.example/",
      ]),
      QLING_GUARD_NETWORK_URL_FETCH_DENY_PRIVATE_IPS: "true",
    },
    async () => {
      const result = await runUrlFetch({ url: "https://example.com/data" });
      assert.equal(result.is_error, true);
      assert.match(result.output, /^Error: \[URL_FETCH_GUARD_BLOCKED\]/);
    }
  );
});

test("url_fetch: private host is blocked before network call", async () => {
  await withEnv(
    {
      QLING_GUARD_ENABLED: "true",
      QLING_GUARD_NETWORK_URL_FETCH_ALLOWED_URL_PREFIXES: JSON.stringify(["http://"]),
      QLING_GUARD_NETWORK_URL_FETCH_DENY_PRIVATE_IPS: "true",
    },
    async () => {
      const result = await runUrlFetch({ url: "http://127.0.0.1:65535/ping" });
      assert.equal(result.is_error, true);
      assert.match(result.output, /^Error: \[URL_FETCH_GUARD_BLOCKED\]/);
      assert.match(result.output, /private ip host blocked/i);
    }
  );
});

test("guard redaction masks secrets", () => {
  const guard = {
    enabled: true,
    network: {
      url_fetch: {
        allowed_url_prefixes: ["https://"],
        deny_private_ips: true,
        follow_redirects: false,
      },
    },
    redaction: {
      enabled: true,
      patterns: ["SECRET_[A-Z0-9_]+"],
    },
    audit: {
      jsonl_path: "./tmp-guard-audit.jsonl",
    },
  };
  const redacted = redactText("token=sk-abcdef1234567890 SECRET_KEY_XYZ", guard);
  assert.doesNotMatch(redacted, /sk-abcdef/);
  assert.doesNotMatch(redacted, /SECRET_KEY_XYZ/);
  assert.match(redacted, /\[REDACTED\]/);
});

test("redirects are checked before following and oversized bodies are canceled", async () => {
  const previousAdapter = axios.defaults.adapter;
  try {
    await withEnv({ QLING_GUARD_ENABLED: "true", QLING_GUARD_NETWORK_MODE: "guarded", QLING_GUARD_NETWORK_URL_FETCH_ALLOWED_URL_PREFIXES: '["https://allowed.invalid/"]', QLING_GUARD_NETWORK_URL_FETCH_DENY_PRIVATE_IPS: "false", QLING_GUARD_NETWORK_URL_FETCH_FOLLOW_REDIRECTS: "true" }, async () => {
      const requested = [];
      const lookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
      axios.defaults.adapter = async (config) => {
        requested.push(String(config.url));
        return {
          data: Buffer.alloc(0),
          status: 302,
          statusText: "Found",
          headers: { location: "http://127.0.0.1/private" },
          config,
        };
      };
      const redirected = await runUrlFetch(
        { url: "https://allowed.invalid/start" },
        { lookupFn },
      );
      assert.equal(redirected.is_error, true);
      assert.match(redirected.output, /REDIRECT_BLOCKED/);
      assert.deepEqual(requested, ["https://allowed.invalid/start"]);

      axios.defaults.adapter = async (config) => ({
        data: Buffer.alloc(200_000 * 4 + 1, 1),
        status: 200,
        statusText: "OK",
        headers: { "content-type": "text/plain" },
        config,
      });
      const oversized = await runUrlFetch(
        { url: "https://allowed.invalid/large" },
        { lookupFn },
      );
      assert.equal(oversized.is_error, true);
      assert.match(oversized.output, /URL_FETCH_BODY_TOO_LARGE/);
    });
  } finally { axios.defaults.adapter = previousAdapter; }
});
