const TRUSTED_MQTT_HOST = "edge-chat.facebook.com";

/**
 * Build the Messenger WebSocket URL without trusting a host supplied by page
 * HTML or a caller-provided context. The MQTT handshake includes Facebook
 * cookies, so only the official WSS endpoint is allowed.
 */
export function buildFacebookMqttUrl(
  endpoint: unknown,
  region: unknown,
  sessionId: number,
  clientId: string
): string {
  let target = new URL("wss://edge-chat.facebook.com/chat");
  let acceptedPageEndpoint = false;

  if (typeof endpoint === "string" && endpoint.trim()) {
    try {
      const candidate = new URL(endpoint.trim());
      const trusted =
        candidate.protocol === "wss:" &&
        candidate.hostname === TRUSTED_MQTT_HOST &&
        candidate.pathname === "/chat" &&
        (candidate.port === "" || candidate.port === "443") &&
        !candidate.username &&
        !candidate.password &&
        !candidate.hash;

      if (trusted) {
        target = candidate;
        acceptedPageEndpoint = true;
      }
    } catch {
      // Invalid or untrusted endpoints fall back to the official host.
    }
  }

  if (
    !acceptedPageEndpoint &&
    typeof region === "string" &&
    /^[a-z0-9-]{1,16}$/i.test(region)
  ) {
    target.searchParams.set("region", region.toLowerCase());
  }

  target.searchParams.set("sid", String(sessionId));
  target.searchParams.set("cid", String(clientId));
  return target.toString();
}
