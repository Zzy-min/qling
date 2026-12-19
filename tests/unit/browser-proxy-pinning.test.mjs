import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";

import { PinnedBrowserProxy } from "../../dist/guard/browser-proxy.js";

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server.address().port;
}

async function closeServer(server) {
  if (!server.listening) return;
  await new Promise((resolve) => server.close(() => resolve()));
}

function readUntil(socket, marker) {
  const needle = Buffer.from(marker);
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for ${JSON.stringify(marker)}`));
    }, 3000);
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("readable", onReadable);
      socket.off("error", onError);
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const onReadable = () => {
      let chunk;
      while ((chunk = socket.read()) !== null) {
        buffer = Buffer.concat([buffer, chunk]);
        const index = buffer.indexOf(needle);
        if (index < 0) continue;
        const rest = buffer.subarray(index + needle.length);
        cleanup();
        if (rest.length > 0) socket.unshift(rest);
        resolve(buffer.subarray(0, index + needle.length).toString());
        return;
      }
    };
    socket.on("readable", onReadable);
    socket.once("error", onError);
  });
}

async function openClient(port) {
  const socket = net.connect({ host: "127.0.0.1", port });
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  return socket;
}

test("browser proxy: HTTP forwarding preserves the original Host and path", async () => {
  let captured = null;
  const upstream = http.createServer((req, res) => {
    captured = { url: req.url, host: req.headers.host };
    res.end("proxied");
  });
  const upstreamPort = await listen(upstream);
  const proxy = new PinnedBrowserProxy({
    authorize: async () => ({ allowed: true, allowLoopback: true, allowPrivateNetwork: true }),
  });
  await proxy.start();
  try {
    const response = await new Promise((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1",
        port: proxy.port,
        method: "GET",
        path: `http://localhost:${upstreamPort}/hello?x=1`,
        headers: { host: `localhost:${upstreamPort}` },
      }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, body }));
      });
      req.once("error", reject);
      req.end();
    });
    assert.deepEqual(response, { status: 200, body: "proxied" });
    assert.deepEqual(captured, { url: "/hello?x=1", host: `localhost:${upstreamPort}` });
  } finally {
    await proxy.stop();
    await closeServer(upstream);
  }
});

test("browser proxy: CONNECT tunnels only to the validated pinned address", async () => {
  const echo = net.createServer((socket) => socket.pipe(socket));
  const echoPort = await listen(echo);
  const connectCalls = [];
  const proxy = new PinnedBrowserProxy({
    lookupFn: async () => [{ address: "203.0.113.10", family: 4 }],
    authorize: async () => ({ allowed: true }),
    connectFn: (options) => {
      connectCalls.push(options);
      return net.connect({ host: "127.0.0.1", port: echoPort });
    },
  });
  await proxy.start();
  let client;
  try {
    client = await openClient(proxy.port);
    const headerPromise = readUntil(client, "\r\n\r\n");
    client.write("CONNECT rebind.test:443 HTTP/1.1\r\nHost: rebind.test:443\r\n\r\n");
    const header = await headerPromise;
    assert.match(header, /^HTTP\/1\.1 200 Connection Established/);
    assert.equal(connectCalls.length, 1);
    assert.equal(connectCalls[0].host, "203.0.113.10");
    assert.equal(connectCalls[0].port, 443);
    assert.equal(connectCalls[0].family, 4);

    const echoPromise = readUntil(client, "ping");
    client.write("ping");
    assert.equal(await echoPromise, "ping");
  } finally {
    client?.destroy();
    await proxy.stop();
    await closeServer(echo);
  }
});

test("browser proxy: a client abandoned during authorization is never dialed", async () => {
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let connectCalls = 0;
  const proxy = new PinnedBrowserProxy({
    lookupFn: async () => [{ address: "203.0.113.10", family: 4 }],
    authorize: async () => {
      markStarted();
      await gate;
      return { allowed: true };
    },
    connectFn: () => {
      connectCalls += 1;
      throw new Error("must not connect");
    },
  });
  await proxy.start();
  const serverClientPromise = new Promise((resolve) => proxy.server.once("connection", resolve));
  const client = await openClient(proxy.port);
  const serverClient = await serverClientPromise;
  const serverClosed = new Promise((resolve) => serverClient.once("end", resolve));
  try {
    client.write("CONNECT slow.test:443 HTTP/1.1\r\nHost: slow.test:443\r\n\r\n");
    await started;
    client.destroy();
    await serverClosed;
    release();
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(connectCalls, 0);
  } finally {
    client.destroy();
    await proxy.stop();
  }
});

test("browser proxy: a private second DNS answer is blocked before CONNECT", async () => {
  let lookups = 0;
  let connectCalls = 0;
  const lookupFn = async () => {
    lookups += 1;
    return [{ address: lookups === 1 ? "203.0.113.10" : "127.0.0.1", family: 4 }];
  };
  const proxy = new PinnedBrowserProxy({
    lookupFn,
    authorize: async () => {
      // Model the outer policy check resolving a public address first.
      await lookupFn();
      return { allowed: true };
    },
    connectFn: () => {
      connectCalls += 1;
      throw new Error("must not connect");
    },
  });
  await proxy.start();
  let client;
  try {
    client = await openClient(proxy.port);
    const headerPromise = readUntil(client, "\r\n\r\n");
    client.write("CONNECT rebind.test:443 HTTP/1.1\r\nHost: rebind.test:443\r\n\r\n");
    const header = await headerPromise;
    assert.match(header, /^HTTP\/1\.1 403 Forbidden/);
    assert.equal(lookups, 2);
    assert.equal(connectCalls, 0);
  } finally {
    client?.destroy();
    await proxy.stop();
  }
});
