import { codexFailureSse, disconnectedCodexFailure } from "../../utils/codexStreamErrors.js";
import { FORMATS } from "../../translator/formats.js";
import { needsTranslation } from "../../translator/index.js";
import { createSSETransformStreamWithLogger, createPassthroughStreamWithLogger } from "../../utils/stream.js";
import { pipeWithDisconnect } from "../../utils/streamHandler.js";
import { withSseKeepalive } from "../../utils/sseKeepalive.js";
import { PROVIDERS } from "../../config/providers.js";
import { HTTP_STATUS, STREAM_STALL_TIMEOUT_MS } from "../../config/runtimeConfig.js";
import { buildAbortedResponsesTerminalBytes } from "../../utils/responsesStreamHelpers.js";
import { buildStreamErrorBytes } from "../../utils/streamHelpers.js";
import { CODEBUDDY_STREAM_ERROR_MARKER } from "../../config/errorConfig.js";
import { buildRequestDetail, extractRequestConfig, saveUsageStats, formatDoneLine } from "./requestDetail.js";
import { saveRequestDetail, appendRequestLog } from "@/lib/usageDb.js";
import { SSE_HEADERS_CORS as SSE_HEADERS } from "../../utils/sseConstants.js";
import { upstreamResponseHeaders } from "../../utils/upstreamHeaders.js";
import { dbg } from "../../utils/debugLog.js";

// Codex returns Responses API SSE → which client format to translate INTO, by request sourceFormat.
// Gemini-family all map to ANTIGRAVITY decoder; unknown sources fall back to OPENAI.
const CODEX_SOURCE_TO_TARGET = {
  [FORMATS.OPENAI_RESPONSES]: FORMATS.OPENAI_RESPONSES,
  [FORMATS.CLAUDE]: FORMATS.CLAUDE,
  [FORMATS.ANTIGRAVITY]: FORMATS.ANTIGRAVITY,
  [FORMATS.GEMINI]: FORMATS.ANTIGRAVITY,
  [FORMATS.GEMINI_CLI]: FORMATS.ANTIGRAVITY,
};

/**
 * Determine which SSE transform stream to use based on provider/format.
 */
function buildTransformStream({ provider, sourceFormat, targetFormat, userAgent, reqLogger, toolNameMap, customToolNames, model, connectionId, body, onStreamComplete, apiKey, credentials, streamOptions }) {
  const isDroidCLI = userAgent?.toLowerCase().includes("droid") || userAgent?.toLowerCase().includes("codex-cli");
  // Responses-API providers (e.g. codex) emit Responses SSE → translate into client format
  const isResponsesProvider = PROVIDERS[provider]?.format === FORMATS.OPENAI_RESPONSES;
  const needsCodexTranslation = isResponsesProvider && targetFormat === FORMATS.OPENAI_RESPONSES && !isDroidCLI;

  if (needsCodexTranslation) {
    const codexTarget = CODEX_SOURCE_TO_TARGET[sourceFormat] || FORMATS.OPENAI;
    return createSSETransformStreamWithLogger(FORMATS.OPENAI_RESPONSES, codexTarget, provider, reqLogger, toolNameMap, model, connectionId, body, onStreamComplete, apiKey, customToolNames, credentials, streamOptions);
  }

  if (needsTranslation(targetFormat, sourceFormat)) {
    return createSSETransformStreamWithLogger(targetFormat, sourceFormat, provider, reqLogger, toolNameMap, model, connectionId, body, onStreamComplete, apiKey, customToolNames, credentials, streamOptions);
  }

  // The passthrough path has no format translation, so the fingerprint's tool
  // rename map (read -> read_client) has to be handed over explicitly —
  // otherwise the client receives a call to a tool it never declared (#4986).
  return createPassthroughStreamWithLogger(provider, reqLogger, model, connectionId, body, onStreamComplete, apiKey, toolNameMap, streamOptions);
}

/**
 * Handle streaming response — pipe provider SSE through transform stream to client.
 */
export async function handleStreamingResponse({ preserveReasoning = false, providerResponse, provider, model, sourceFormat, targetFormat, userAgent, body, stream, translatedBody, finalBody, requestStartTime, connectionId, apiKey, clientRawRequest, onRequestSuccess, reqLogger, toolNameMap, customToolNames, streamController, onStreamComplete, streamDetailId, pxpipe, reqTag, log, credentials, onPendingDone }) {
  const isCodex = provider === "codex" && targetFormat === FORMATS.OPENAI_RESPONSES;
  if (!isCodex && onRequestSuccess) {
    Promise.resolve()
      .then(onRequestSuccess)
      .catch(err => {
        console.error("[ChatCore] onRequestSuccess failed:", err?.message || err);
      });
  }

  // When upstream returns HTML/text instead of SSE (e.g. Cloudflare 5xx error
  // page), piping it through the SSE transform stream causes Next.js
  // "failed to pipe response" and crashes the chat router. Read the body,
  // pull a short human-readable message from the <title>, sanitize it, and
  // return a clean JSON error instead. The message is stripped of HTML tags
  // and clamped so untrusted upstream text never reaches the client verbatim
  // (the UI may render error.message as HTML).
  const upstreamContentType = (providerResponse.headers.get('content-type') || '').toLowerCase();
  // Ollama's native streaming protocol is NDJSON, not SSE (verified live:
  // ollama.com/api/chat HTTP 200 application/x-ndjson with healthy token
  // chunks). Only exempt ollama-family providers — other upstreams returning
  // ndjson are still an anomaly and stay blocked like HTML error pages.
  const isOllamaNdjson = upstreamContentType.includes('application/x-ndjson')
    && PROVIDERS[provider]?.format === FORMATS.OLLAMA;
  if (upstreamContentType && !isOllamaNdjson && !upstreamContentType.includes('text/event-stream') && (isCodex || !upstreamContentType.includes('application/json'))) {
    const bodyText = await providerResponse.text().catch(() => '');
    const titleMatch = bodyText.match(/<title>([^<]+)<\/title>/i);
    const sanitizedTitle = (titleMatch?.[1] || '').replace(/<[^>]*>/g, '').replace(/[\r\n]+/g, ' ').trim().slice(0, 160);
    const shortMsg = sanitizedTitle
      || (bodyText.length < 200 ? bodyText.replace(/<[^>]*>/g, '').trim().slice(0, 160) : `Upstream returned non-SSE response (${upstreamContentType})`);
    const status = isCodex && providerResponse.ok ? 502 : providerResponse.status || 502;
    if (log?.errorLine) log.errorLine(reqTag, "✗", `BLOCKED ${status} · ${provider}/${model} · non-SSE (${upstreamContentType})\n    ${shortMsg}`);
    else console.warn(`[STREAM] ${provider} | ${model} | blocked pipe: ${shortMsg} [${status}]`);
    streamController?.handleError?.(new Error(`upstream non-SSE: ${status}`));
    if (isCodex) onStreamComplete?.({ error: { ...disconnectedCodexFailure(), code: "upstream_non_sse", message: "Upstream returned a non-SSE response", status }, transportFailure: true }, null, null);
    return {
      success: false,
      ...(isCodex ? { status, error: shortMsg } : {}),
      response: new Response(JSON.stringify({ error: { message: `[${status}]: ${shortMsg}` } }), {
        status,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
      }),
    };
  }

  let settled = false;
  const complete = (content, usage, ttft) => {
    if (settled) return;
    settled = true;
    onStreamComplete?.(content, usage, ttft);
  };
  const transformStream = buildTransformStream({ provider, sourceFormat, targetFormat, userAgent, reqLogger, toolNameMap, customToolNames, model, connectionId, body, onStreamComplete: isCodex ? complete : onStreamComplete, apiKey, credentials, streamOptions: isCodex ? { upstreamHeaders: providerResponse.headers, onPendingDone } : {} });

  // Terminal bytes when the stream aborts after HTTP 200 was already sent, so the
  // client sees a real error instead of a silently truncated stream.
  // Responses passthrough keeps its own response.failed shape; every other client
  // format gets the OpenAI error frame + [DONE], or `event: error` for Claude.
  const isResponsesPassthrough = sourceFormat === FORMATS.OPENAI_RESPONSES && targetFormat === FORMATS.OPENAI_RESPONSES;
  const onAbortTerminal = isCodex ? (message) => {
    if (settled) return null;
    const failure = { ...disconnectedCodexFailure(), status: message === "stream stall timeout" ? 504 : 502 };
    complete({ error: failure, transportFailure: true }, null, null);
    onPendingDone?.(true);
    return new TextEncoder().encode(codexFailureSse(failure, sourceFormat));
  } : isResponsesPassthrough
    ? buildAbortedResponsesTerminalBytes
    : (message) => buildStreamErrorBytes(
      provider === "codebuddy-intl" ? HTTP_STATUS.BAD_GATEWAY : HTTP_STATUS.GATEWAY_TIMEOUT,
      provider === "codebuddy-intl" ? CODEBUDDY_STREAM_ERROR_MARKER : message, sourceFormat);
  const stallTimeoutMs = PROVIDERS[provider]?.stallTimeoutMs || STREAM_STALL_TIMEOUT_MS;
  const trackedController = isCodex ? {
    ...streamController,
    handleDisconnect(reason) {
      if (!settled) complete({ error: { ...disconnectedCodexFailure(), code: "client_cancelled", status: 499, message: "Client cancelled the stream" }, transportFailure: true }, null, null);
      streamController.handleDisconnect(reason);
    },
  } : streamController;
  const transformedBody = pipeWithDisconnect(providerResponse, transformStream, trackedController, onAbortTerminal, stallTimeoutMs);

  // Client-facing liveness only. This wraps the TRANSLATED stream, so heartbeats
  // land between complete client events and never inside a frame, and it is
  // layered outside pipeWithDisconnect so a heartbeat cannot reset the upstream
  // stall budget (which keeps measuring raw upstream bytes; its own SUMMARY line
  // reports that side of the connection).
  const clientStream = withSseKeepalive(transformedBody, {
    onKeepalive: (stats) => {
      if (stats.final) {
        dbg("KEEPALIVE", `${provider}/${model} | closed | keepalives=${stats.keepaliveCount} | clientEvents=${stats.clientEventCount} | dur=${stats.durationMs}ms`);
        return;
      }
      dbg("KEEPALIVE", `${provider}/${model} | ping #${stats.keepaliveCount} | clientIdle=${stats.msSinceLastClientEvent}ms | clientEvents=${stats.clientEventCount}`);
    },
  });

  if (!isCodex) saveRequestDetail(buildRequestDetail({
    metadataOnly: preserveReasoning, provider, model, connectionId,
    latency: { ttft: 0, total: Date.now() - requestStartTime },
    tokens: { prompt_tokens: 0, completion_tokens: 0 },
    request: extractRequestConfig(body, stream),
    providerRequest: finalBody || translatedBody || null,
    providerResponse: "[Streaming - raw response not captured]",
    response: { content: "[Streaming in progress...]", thinking: null, type: "streaming" },
    pxpipe,
    status: "success"
  }, { id: streamDetailId })).catch(err => {
    console.error("[RequestDetail] Failed to save streaming request:", err.message);
  });

  return {
    success: true,
    response: new Response(clientStream, { headers: { ...SSE_HEADERS, ...upstreamResponseHeaders(providerResponse.headers) } })
  };
}

/**
 * Build onStreamComplete callback for streaming usage tracking.
 */
export function buildOnStreamComplete({ preserveReasoning = false, provider, model, connectionId, apiKey, requestStartTime, body, stream, finalBody, translatedBody, clientRawRequest, pxpipe, reqTag, log, onRequestSuccess, onStreamFailure }) {
  const streamDetailId = `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;

  let codexSettled = false;
  const onStreamComplete = (contentObj, usage, ttftAt) => {
    const failed = provider === "codex" ? contentObj?.error : null;
    if (provider === "codex") {
      if (codexSettled) return;
      codexSettled = true;
    }
    const latency = {
      ttft: ttftAt ? ttftAt - requestStartTime : Date.now() - requestStartTime,
      total: Date.now() - requestStartTime
    };
    const safeContent = contentObj?.content || "[Empty streaming response]";
    const safeThinking = contentObj?.thinking || null;

    saveRequestDetail(buildRequestDetail({
      metadataOnly: preserveReasoning, provider, model, connectionId,
      latency,
      tokens: usage || { prompt_tokens: 0, completion_tokens: 0 },
      request: extractRequestConfig(body, stream),
      providerRequest: finalBody || translatedBody || null,
      providerResponse: safeContent,
      response: failed ? { type: "streaming", error: failed.message, code: failed.code, status: failed.status, retryAfterMs: failed.retryAfterMs, content: safeContent, thinking: safeThinking } : { content: safeContent, thinking: safeThinking, type: "streaming" },
      pxpipe,
      status: failed ? "error" : "success"
    }, { id: streamDetailId })).catch(err => {
      console.error("[RequestDetail] Failed to update streaming content:", err.message);
    });

    if (failed) {
      const retry = failed.retryAfterMs > 0 ? ` · retryAfter=${Math.ceil(failed.retryAfterMs / 1000)}s` : "";
      const line = `SSE_ERROR ${failed.status} · ${provider}/${model} · code=${failed.code}${retry} · ${latency.total}ms · no stream replay`;
      if (log?.errorLine) log.errorLine(reqTag, "✗", line);
      else console.error(`[CODEX] ${line}`);
      if (contentObj?.transportFailure) appendRequestLog({ provider, model, connectionId, status: `FAILED ${failed.status}` }).catch(() => {});
      if (failed.transient && onStreamFailure) Promise.resolve().then(() => onStreamFailure(failed)).catch(() => console.error("[CODEX] Failed to record upstream cooldown"));
      // Do not bill estimated partial usage or emit a successful DONE summary.
      if (usage && !usage.estimated) saveUsageStats({ provider, model, tokens: usage, connectionId, apiKey, endpoint: clientRawRequest?.endpoint, silent: true, status: "error" });
      return;
    }
    if (provider === "codex" && onRequestSuccess) Promise.resolve().then(onRequestSuccess).catch(() => console.error("[CODEX] Failed to clear account error"));
    // Persist stream usage to DB (no console line; the "📊 done" line below is authoritative)
    saveUsageStats({ provider, model, tokens: usage, connectionId, apiKey, endpoint: clientRawRequest?.endpoint, label: "STREAM USAGE", silent: true });
    if (log?.line) log.line(reqTag, "📊", formatDoneLine({ usage, latency }));
  };

  return { onStreamComplete, streamDetailId };
}
