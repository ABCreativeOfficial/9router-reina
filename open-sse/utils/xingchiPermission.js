// A provider client-policy refusal is neither a quota failure nor a bad key.
// Match the structured upstream code, including the router's [403]: prefix.
export function isXingchiClientNotAllowed(provider, status, error) {
  if (provider !== "xingchi" || status !== 403) return false;
  let payload = error;
  if (typeof payload === "string") {
    try { payload = JSON.parse(payload.replace(/^\s*\[403\]:\s*/, "")); }
    catch { return false; }
  }
  return payload?.error?.code === "client_not_allowed" || payload?.code === "client_not_allowed";
}
