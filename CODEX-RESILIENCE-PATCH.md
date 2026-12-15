# Codex Resilience — replace-only patch

Target: uploaded `9router-reina-custom (3).zip` (9Router app 0.6.2). This is an overlay, not a standalone installation.

## Apply on Windows

1. Stop 9Router. Back up the existing project (including your current configuration and data directory). If using Git, commit or stash existing work before applying the overlay.
2. Extract this ZIP directly into the project root containing `package.json`, `open-sse` and `src`. Allow replacement of existing files. Do not extract into a second nested project directory.
3. Restart using your existing workflow. For a development server, run `pnpm dev`; for a production deployment, rebuild using `pnpm build` before starting the production server. No new dependencies or environment variables are required.
4. Test a normal Codex request, then inspect Request Details and the terminal if an upstream failure occurs. Check that partial tool calls are not presented as a successful completed turn.

## Behavior

- Detect structured Codex SSE failures, including those received under HTTP 200. Preserve real terminal failure semantics for Claude, OpenAI Chat Completions and Responses clients. Incomplete streams are not reported as completed; partial output is not automatically replayed.
- Before output is committed, preserve the bounded existing retry/failover path. Respect a positive explicit upstream retry-after by returning the error/hint rather than immediately re-requesting the same account. Existing account cooldown/fallback logic remains in charge of account availability.
- Record one stream completion outcome, including upstream error code and retry hint when available. Do not clear account errors or produce a successful DONE summary for failed Codex streams. Do not estimate billable usage for a failed partial stream.
- Preserve the existing continuity implementation and other provider settings. No configuration or lockfile changes.

## Verification

Targeted tests passed: 28/28 under Node 22.16.0, including a production-mode run. Existing continuity tests passed: 41/41. The targeted test loader mocks unavailable DB/external dependencies and excludes unrelated translator registrations; the tests exercise the actual patched stream/retry implementations and the relevant response translators. They do not exercise real OAuth accounts, a production Next.js build, or a live Codex service.

To reproduce targeted offline tests with Node 22.16 or compatible newer Node:

```powershell
node --import ./tests/codex-resilience/offline-loader.mjs --test tests/codex-resilience/*.test.mjs
pnpm test:continuity
```

The loader is test-only. Do not load it for normal application startup. A live upstream can still return overload or rate-limit errors; this patch makes the router handle/report them correctly and does not bypass quotas or increase upstream capacity.

## Rollback

Restore the files listed as `replaced` in `CODEX-RESILIENCE-MANIFEST.json` from your original backup and remove the listed `added` files if desired. Restart/rebuild as above. Do not delete your account data or credentials.
