import test from "node:test";
import assert from "node:assert/strict";
import { DefaultExecutor } from "../open-sse/executors/default.js";
import { CODEX_DEFAULT_INSTRUCTIONS } from "../open-sse/config/codexInstructions.js";

const credentials = { apiKey: "sk-test" };
const responsesBody = (instructions) => ({
  model: "gpt-6.1-sol",
  input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
  stream: true,
  store: false,
  ...(instructions === undefined ? {} : { instructions }),
});

// The gateway answers 403 client_not_allowed ("only the latest official
// interactive programming client") unless the body carries a non-empty
// `instructions` block, so a client without a system prompt must still get one.
for (const [name, instructions] of [["missing", undefined], ["empty", ""], ["blank", "   \n"]]) {
  test(`xingchi fills ${name} instructions`, () => {
    const body = responsesBody(instructions);
    const out = new DefaultExecutor("xingchi").transformRequest("gpt-6.1-sol", body, true, credentials);
    assert.equal(out.instructions, CODEX_DEFAULT_INSTRUCTIONS);
    assert.notEqual(out, body);
  });
}

test("xingchi keeps client-supplied instructions", () => {
  const body = responsesBody("You are Claude Code.");
  const out = new DefaultExecutor("xingchi").transformRequest("gpt-6.1-sol", body, true, credentials);
  assert.equal(out.instructions, "You are Claude Code.");
});

test("other providers are untouched", () => {
  const body = responsesBody("");
  const out = new DefaultExecutor("openai").transformRequest("gpt-6.1-sol", body, true, credentials);
  assert.equal(out.instructions, "");
});

// The gateway blocklists specific releases: a codex_cli_rs/0.177.1* User-Agent
// is refused with the same 403, so the registry must not pin one.
test("xingchi never sends a versioned codex_cli_rs User-Agent", () => {
  const headers = new DefaultExecutor("xingchi").buildHeaders(credentials, true, null, "gpt-6.1-sol", responsesBody(undefined));
  const userAgent = Object.entries(headers).find(([key]) => key.toLowerCase() === "user-agent")?.[1];
  assert.equal(/codex_cli_rs\/\d/.test(userAgent || ""), false, `blocklisted User-Agent: ${userAgent}`);
  assert.equal(headers.originator, "codex_cli_rs");
  assert.ok(headers.version);
});