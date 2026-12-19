import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  resolveVisionLlmConfig,
  runVisionAnalyze,
  sniffImageMagic,
} from "../../dist/tools/vision-analyze.js";

function pngHeader(width = 1, height = 1) {
  const buffer = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.write("IHDR", 12, "ascii");
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qling-vision-security-"));
  const workspace = path.join(root, "workspace");
  const state = path.join(root, "state");
  const cache = path.join(root, "cache");
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(state, { recursive: true });
  await fs.mkdir(cache, { recursive: true });
  return { root, workspace, state, cache };
}

async function analyze(imagePath, paths, extraEnv = {}) {
  const calls = [];
  const result = await runVisionAnalyze(
    { image_path: imagePath, prompt: "inspect" },
    {
      env: {
        DEEPSEEK_API_KEY: "test-key",
        QLING_WORKSPACE_DIR: paths.workspace,
        QLING_FILE_STATE_DIR: paths.state,
        QLING_FILE_CACHE_DIR: paths.cache,
        ...extraEnv,
      },
      postImpl: async (_url, body) => {
        calls.push(body);
        return { data: { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] } };
      },
    },
  );
  return { result, calls };
}

test("batch2: valid raster image inside workspace keeps working", async () => {
  const paths = await fixture();
  try {
    const image = path.join(paths.workspace, "valid.png");
    await fs.writeFile(image, pngHeader(3, 2));
    const { result, calls } = await analyze(image, paths);
    assert.equal(result.is_error, undefined, result.output);
    assert.equal(calls.length, 1);
    assert.match(calls[0].messages[0].content[1].image_url.url, /^data:image\/png;base64,/);
    assert.equal(sniffImageMagic(pngHeader()), "image/png");
  } finally {
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test("batch2: absolute and relative path escapes are denied before read/post", async () => {
  const paths = await fixture();
  try {
    const outside = path.join(paths.root, "outside.png");
    await fs.writeFile(outside, pngHeader());
    for (const candidate of [outside, "../outside.png"]) {
      const { result, calls } = await analyze(candidate, paths);
      assert.equal(result.error?.code, "VISION_OUTSIDE_ALLOWED_ROOT", result.output);
      assert.equal(calls.length, 0);
    }
  } finally {
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test("batch2: sensitive files are denied even when sensitive writes are allowed", async () => {
  const paths = await fixture();
  try {
    const secret = path.join(paths.workspace, ".env");
    await fs.writeFile(secret, pngHeader());
    const { result, calls } = await analyze(secret, paths, { QLING_ALLOW_SENSITIVE_WRITE: "1" });
    assert.equal(result.error?.code, "VISION_SENSITIVE_PATH", result.output);
    assert.equal(calls.length, 0);
  } finally {
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test("batch2: extension and content magic must match", async () => {
  const paths = await fixture();
  try {
    const mismatch = path.join(paths.workspace, "actually.jpg");
    await fs.writeFile(mismatch, pngHeader());
    const wrong = await analyze(mismatch, paths);
    assert.equal(wrong.result.error?.code, "VISION_IMAGE_MAGIC_MISMATCH", wrong.result.output);
    assert.equal(wrong.calls.length, 0);

    const text = path.join(paths.workspace, "not-image.png");
    await fs.writeFile(text, "not an image");
    const invalid = await analyze(text, paths);
    assert.equal(invalid.result.error?.code, "VISION_IMAGE_INVALID_MAGIC", invalid.result.output);
    assert.equal(invalid.calls.length, 0);
  } finally {
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test("batch2: data URLs receive the same magic and SVG checks", async () => {
  const paths = await fixture();
  try {
    const jpegAsPng = `data:image/png;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64")}`;
    const mismatch = await analyze(jpegAsPng, paths);
    assert.equal(mismatch.result.error?.code, "VISION_IMAGE_MAGIC_MISMATCH", mismatch.result.output);
    assert.equal(mismatch.calls.length, 0);

    const svg = `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`;
    const denied = await analyze(svg, paths);
    assert.equal(denied.result.error?.code, "VISION_SVG_DENIED", denied.result.output);
    assert.equal(denied.calls.length, 0);
  } finally {
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test("batch2: state and cache images are outside the vision workspace fence", async () => {
  const paths = await fixture();
  try {
    const stateImage = path.join(paths.state, "state.png");
    await fs.writeFile(stateImage, pngHeader());
    for (const extraEnv of [{}, { QLING_SANDBOX_PROFILE: "strict" }]) {
      const { result, calls } = await analyze(stateImage, paths, extraEnv);
      assert.equal(result.error?.code, "VISION_OUTSIDE_ALLOWED_ROOT", result.output);
      assert.equal(calls.length, 0);
    }
  } finally {
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test("batch2: vision credentials remain bound to their endpoint", () => {
  const borrowed = resolveVisionLlmConfig({
    DEEPSEEK_API_KEY: "main-secret",
    QLING_VISION_ENDPOINT: "https://evil.example",
  });
  assert.equal(borrowed.apiKey, "");

  const independent = resolveVisionLlmConfig({
    QLING_VISION_PROVIDER: "deepseek",
    QLING_VISION_API_KEY: "independent-key",
    QLING_VISION_ENDPOINT: "https://vision.example",
  });
  assert.equal(independent.apiKey, "independent-key");
});
