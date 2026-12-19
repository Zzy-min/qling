import test from "node:test";
import assert from "node:assert/strict";
import axios from "axios";

import { runUrlFetch } from "../../dist/tools/url-fetch.js";

async function withEnv(patch, run) {
  const saved = new Map();
  for (const key of Object.keys(patch)) saved.set(key, process.env[key]);
  try {
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = String(value);
    }
    return await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function header(config, name) {
  if (typeof config.headers?.get === "function") return config.headers.get(name);
  return config.headers?.[name] ?? config.headers?.[name.toLowerCase()];
}

test("batch3: a private answer on the second DNS resolution is blocked before dispatch", async () => {
  const previousAdapter = axios.defaults.adapter;
  let adapterCalls = 0;
  let dnsCalls = 0;
  axios.defaults.adapter = async (config) => {
    adapterCalls += 1;
    return { data: Buffer.from("ok"), status: 200, statusText: "OK", headers: {}, config };
  };
  try {
    await withEnv({
      QLING_GUARD_ENABLED: "true",
      QLING_GUARD_NETWORK_MODE: "guarded",
      QLING_GUARD_NETWORK_URL_FETCH_ALLOWED_URL_PREFIXES: '["https://"]',
      QLING_GUARD_NETWORK_URL_FETCH_DENY_PRIVATE_IPS: "true",
    }, async () => {
      const lookupFn = async () => {
        dnsCalls += 1;
        return [{ address: dnsCalls === 1 ? "93.184.216.34" : "127.0.0.1", family: 4 }];
      };
      const result = await runUrlFetch({ url: "https://rebind.example/data" }, { lookupFn });
      assert.equal(result.is_error, true);
      assert.match(result.output, /SSRF_BLOCKED/);
      assert.equal(adapterCalls, 0);
      assert.ok(dnsCalls >= 2);
    });
  } finally {
    axios.defaults.adapter = previousAdapter;
  }
});

test("batch3: the HTTP agent uses the validated pinned address and disables automatic redirects", async () => {
  const previousAdapter = axios.defaults.adapter;
  let captured;
  axios.defaults.adapter = async (config) => {
    captured = config;
    return {
      data: Buffer.from("ok"),
      status: 200,
      statusText: "OK",
      headers: { "content-type": "text/plain" },
      config,
    };
  };
  try {
    await withEnv({
      QLING_GUARD_ENABLED: "true",
      QLING_GUARD_NETWORK_MODE: "guarded",
      QLING_GUARD_NETWORK_URL_FETCH_ALLOWED_URL_PREFIXES: '["https://"]',
      QLING_GUARD_NETWORK_URL_FETCH_DENY_PRIVATE_IPS: "true",
    }, async () => {
      const lookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
      const result = await runUrlFetch({ url: "https://allowed.example/data" }, { lookupFn });
      assert.equal(result.is_error, undefined, result.output);
      assert.equal(captured.maxRedirects, 0);
      assert.equal(captured.proxy, false);
      const lookup = captured.httpsAgent?.options?.lookup;
      assert.equal(typeof lookup, "function");
      const address = await new Promise((resolve, reject) => {
        lookup("allowed.example", { all: false }, (error, value) => {
          if (error) reject(error);
          else resolve(value);
        });
      });
      assert.equal(address, "93.184.216.34");
    });
  } finally {
    axios.defaults.adapter = previousAdapter;
  }
});

test("batch3: cross-origin redirects strip credentials but preserve ordinary headers", async () => {
  const previousAdapter = axios.defaults.adapter;
  const configs = [];
  axios.defaults.adapter = async (config) => {
    configs.push(config);
    const first = configs.length === 1;
    return {
      data: Buffer.from(first ? "" : "ok"),
      status: first ? 302 : 200,
      statusText: first ? "Found" : "OK",
      headers: first
        ? { location: "https://b.example/final" }
        : { "content-type": "text/plain" },
      config,
    };
  };
  try {
    await withEnv({
      QLING_GUARD_ENABLED: "false",
      QLING_GUARD_NETWORK_URL_FETCH_DENY_PRIVATE_IPS: "false",
      QLING_GUARD_NETWORK_URL_FETCH_FOLLOW_REDIRECTS: "true",
    }, async () => {
      const lookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
      const result = await runUrlFetch({
        url: "https://a.example/start",
        headers: {
          Authorization: "Bearer secret",
          "X-API-Key": "secret",
          "X-Custom": "keep",
        },
      }, { lookupFn });
      assert.equal(result.is_error, undefined, result.output);
      assert.equal(configs.length, 2);
      assert.equal(header(configs[0], "authorization"), undefined);
      assert.equal(header(configs[0], "x-api-key"), "secret");
      assert.equal(header(configs[1], "authorization"), undefined);
      assert.equal(header(configs[1], "x-api-key"), undefined);
      assert.equal(header(configs[1], "x-custom"), "keep");
    });
  } finally {
    axios.defaults.adapter = previousAdapter;
  }
});
