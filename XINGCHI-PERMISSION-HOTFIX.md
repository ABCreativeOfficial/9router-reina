# Xingchi `client_not_allowed` — root cause and fix

## Root cause (measured against the live gateway)

The 403 is a **client-policy gate**, not a quota, key, or account failure. Prompts, models and auth are fine. The gateway refuses the request when either of two independent conditions is true:

1. **`instructions` is missing, empty or whitespace-only.** A bare `{"model","input":...}` body answers 403; the same body with any non-empty `instructions` answers 200.
2. **`User-Agent` is `codex_cli_rs/0.177.1*`.** The gateway blocklists that specific release — `0.177.0`, `0.176.1`, `0.177.2`, `0.180.0` and `codex_cli_rs` without a version all pass. `0.177.11` and `0.177.1.0` are refused, so the match is a version prefix, not a minimum-version check.

Condition 2 is the one that bit this fork: `open-sse/config/codexModels.js` pins `CODEX_CLI_VERSION = "0.177.1"` and the xingchi registry sent it as the User-Agent. The `originator`, `version` and `x-openai-actor-authorization` headers are accepted and were never the problem — `version: 0.177.1` passes on its own.

Full evidence matrix: 403 with the pinned UA and correct body; 200 with the same body and `originator`/`version`/`x-openai-actor-authorization` but no versioned `codex_cli_rs` UA.

## Changes

- `open-sse/providers/registry/xingchi.js` — dropped the versioned `User-Agent`; identity now rides on `originator` + `version`. Added the `ensureResponsesInstructions` quirk.
- `open-sse/executors/default.js` — when the quirk is set, a missing/blank `instructions` is filled with `CODEX_DEFAULT_INSTRUCTIONS`, mirroring the Codex executor. Provider-scoped: every other provider is untouched.
- `tests/xingchi-request-gate.test.mjs` — covers missing/empty/blank instructions, preservation of client instructions, non-xingchi isolation, and the absence of a versioned `codex_cli_rs` UA.

The earlier `client_not_allowed` handling (`open-sse/utils/xingchiPermission.js`, chatCore, accountFallback, error envelope) is kept as a safety net: a genuine refusal still returns 403 with `permission_error`, no account rotation, no cooldown, no retry.

## Verification

- Live `DefaultExecutor("xingchi").execute()` with a system-prompt-free request: HTTP 200, model replied `OK`.
- `node --test tests/xingchi-request-gate.test.mjs` — 6/6 pass.
- `node --test --experimental-default-type=module tests/xingchi-client-policy.test.mjs` — 10/10 pass.
- `node --check` clean on both changed sources.

Note: the existing pre-`user-agent` change is intentionally absent — do not re-add a pinned `codex_cli_rs/<version>` UA, any later blocklist entry breaks the provider again.

Rotate the API key that was pasted into `.sources/Pasted text(20261217-060603).txt`; it is in plaintext.