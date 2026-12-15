// Responses SSE failures must never become assistant text or successful tool turns.
// This helper deliberately handles only provider error envelopes, not words in model output.
export function retryAfterMs(value, now = Date.now()) {
  if (value == null || (typeof value !== 'string' && typeof value !== 'number')) return null;
  const text = String(value).trim();
  if (!text || /^[-+]?\d+(?:\.\d+)?$/.test(text) && !/^\d+(?:\.\d+)?$/.test(text)) return null;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const ms = Math.ceil(Number(text) * 1000);
    return Number.isSafeInteger(ms) && ms >= 0 ? ms : null;
  }
  const date = Date.parse(text);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

export function codexRetryHint(payload, headers) {
  const error = payload?.error || payload?.response?.error || payload || {};
  const candidates = [retryAfterMs(headers?.get?.('retry-after')), retryAfterMs(error.retry_after), retryAfterMs(error.retry_after_seconds), retryAfterMs(payload?.retry_after), retryAfterMs(payload?.retry_after_seconds)];
  for (const raw of [error.retry_after_ms, payload?.retry_after_ms]) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) candidates.push(Math.ceil(raw));
  }
  const hints = candidates.filter(v => v !== null && Number.isSafeInteger(v));
  return hints.length ? Math.max(...hints) : null;
}

const clean = (v, limit) => typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, limit) : '';
const safeCode = value => typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(value) ? value : '';
export function classifyCodexStreamFailure(payload, eventName, headers) {
  const type = payload?.type || eventName;
  const status = payload?.response?.status;
  const incomplete = type === 'response.incomplete' || status === 'incomplete';
  if (incomplete && !payload?.error && !payload?.response?.error && payload?.response?.incomplete_details?.reason === 'max_output_tokens') return null;
  if (type !== 'error' && type !== 'response.failed' && eventName !== 'error' && eventName !== 'response.failed' && status !== 'failed' && !incomplete && !payload?.error) return null;
  const raw = payload?.error || payload?.response?.error || payload || {};
  const message = clean(typeof raw === 'string' ? raw : raw.message, 600) || (incomplete ? 'Upstream response incomplete' : 'Upstream Responses stream failed');
  const code = safeCode(raw.code) || safeCode(raw.type) || (incomplete ? 'response_incomplete' : 'upstream_stream_error');
  const combined = `${code} ${raw.type || ''} ${message}`.toLowerCase();
  const overload = /server_is_overloaded|service_unavailable|overloaded|model_at_capacity|at capacity/.test(combined);
  const rate = /rate_limit|usage_limit_reached|rate limit/.test(combined);
  const invalid = /invalid_request|invalid_value|context_length_exceeded/.test(combined);
  const httpStatus = overload ? 503 : rate ? 429 : invalid ? 400 : 502;
  return { code, message, status: httpStatus, retryAfterMs: codexRetryHint(payload, headers), transient: overload || rate };
}

export function disconnectedCodexFailure() {
  return { code: 'stream_disconnected', message: 'Upstream stream closed before response.completed; partial output was not replayed.', status: 502, retryAfterMs: null, transient: false };
}

export function codexFailureSse(failure, format) {
  const { status, code, message } = failure;
  const retryText = failure.retryAfterMs > 0 ? ` (retry after ${Math.ceil(failure.retryAfterMs / 1000)}s)` : '';
  const type = status === 503 ? (format === 'claude' ? 'overloaded_error' : 'server_error') : status === 429 ? 'rate_limit_error' : status === 400 ? 'invalid_request_error' : (format === 'claude' ? 'api_error' : 'server_error');
  const error = { type, message: message + retryText };
  if (format === 'claude') return `event: error\ndata: ${JSON.stringify({ type: 'error', error })}\n\n`;
  if (format === 'openai-responses') return `event: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', response: { status: 'failed', error: { ...error, code } } })}\n\ndata: [DONE]\n\n`;
  return `data: ${JSON.stringify({ error: { ...error, code } })}\n\ndata: [DONE]\n\n`;
}

// Incremental SSE framing; preserve split UTF-8 via caller's TextDecoder. Normalize
// multiline data into one JSON line for the existing line-based translator.
export class CodexSseFrames {
  pending = '';
  *push(text, eof = false) {
    this.pending += text;
    for (;;) {
      const boundary = /(?:\r\n|\r(?!\n)|\n)(?:\r\n|\r(?!\n)|\n)/.exec(this.pending);
      if (boundary && !eof && boundary.index + boundary[0].length === this.pending.length && this.pending.endsWith('\r')) break;
      if (!boundary && !eof) break;
      if (!this.pending) break;
      const frame = boundary ? this.pending.slice(0, boundary.index) : this.pending;
      this.pending = boundary ? this.pending.slice(boundary.index + boundary[0].length) : '';
      const lines = frame.split(/\r\n|\r|\n/);
      const event = lines.find(l => l.startsWith('event:'))?.slice(6).trim();
      const data = lines.filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n');
      if (!data) { if (frame) yield { text: frame + '\n\n', event, payload: null }; continue; }
      let payload = null;
      try { payload = JSON.parse(data); } catch { /* [DONE] or malformed */ }
      if (payload && typeof payload === 'object' && !Array.isArray(payload) && !payload.type && event) payload.type = event;
      yield { event, payload, done: data.trim() === '[DONE]', text: (event ? `event: ${event}\n` : '') + `data: ${payload === null ? data : JSON.stringify(payload)}\n\n` };
    }
    if (this.pending.length > 16 * 1024 * 1024) throw new Error('Codex SSE frame exceeds 16 MiB');
  }
}
