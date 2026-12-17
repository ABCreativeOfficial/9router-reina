import test from "node:test";
import assert from "node:assert/strict";
import { isXingchiClientNotAllowed } from "../open-sse/utils/xingchiPermission.js";
import { checkFallbackError } from "../open-sse/services/accountFallback.js";
import { createErrorResult } from "../open-sse/utils/error.js";
const raw = JSON.stringify({ error: { code: "client_not_allowed", message: "本站 OpenAI 模型仅支持最新官方交互式编程客户端使用，请升级客户端至最新版本后重试", type: "permission_error" } });
const message = `[403]: ${raw}`;
for (const [name, payload] of [["raw", raw], ["router formatted", message], ["object", JSON.parse(raw)]]) {
  test(`recognizes ${name} client refusal; no rotation or cooldown`, () => {
    assert.equal(isXingchiClientNotAllowed("xingchi", 403, payload), true);
    assert.deepEqual(checkFallbackError(403, payload, 5, "xingchi"), { shouldFallback: false, cooldownMs: 0 });
  });
}
test("ordinary Xingchi 403 remains unchanged", () => {
  const result = checkFallbackError(403, '{"error":{"code":"other"}}', 0, "xingchi");
  assert.equal(result.shouldFallback, true); assert.equal(result.cooldownMs, 120000);
});
test("other provider 403 remains unchanged", () => {
  assert.equal(checkFallbackError(403, raw, 0, "openai").shouldFallback, true);
});
test("429 and 503 retain fallback", () => {
  for (const status of [429, 503]) assert.equal(checkFallbackError(status, raw, 0, "xingchi").shouldFallback, true);
});
test("mere textual mention is not structured denial", () => {
  assert.equal(isXingchiClientNotAllowed("xingchi", 403, "client_not_allowed"), false);
});
test("OpenAI error preserves HTTP 403, permission type, exact code and no retry", async () => {
  const result = createErrorResult(403, message, undefined, { "x-should-retry": "false" }, "openai", { upstreamErrorCode: "client_not_allowed", xingchiClientDenied: true });
  assert.equal(result.response.status, 403); assert.equal(result.response.headers.get("retry-after"), null);
  assert.equal(result.response.headers.get("x-should-retry"), "false");
  assert.deepEqual((await result.response.json()).error, { type: "permission_error", code: "client_not_allowed", message });
});
test("Anthropic error preserves HTTP 403 and native error envelope", async () => {
  const result = createErrorResult(403, message, undefined, { "x-should-retry": "false" }, "anthropic", { upstreamErrorCode: "client_not_allowed", xingchiClientDenied: true });
  assert.equal(result.response.status, 403); assert.deepEqual(await result.response.json(), { type: "error", error: { type: "permission_error", message } });
});
test("existing non-Xingchi error serialization remains unchanged", async () => {
  const result = createErrorResult(403, "ordinary forbidden");
  assert.equal((await result.response.json()).error.code, "insufficient_quota");
});
