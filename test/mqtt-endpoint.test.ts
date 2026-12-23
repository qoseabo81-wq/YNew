import assert from "node:assert";
import { buildFacebookMqttUrl } from "../src/transport/realtime/mqtt-endpoint";

function testTrustedEndpointPreservesRegionAndAddsSession(): void {
  const result = new URL(
    buildFacebookMqttUrl(
      "wss://edge-chat.facebook.com/chat?region=prn",
      "vll",
      12345,
      "client-abc"
    )
  );

  assert.strictEqual(result.protocol, "wss:");
  assert.strictEqual(result.hostname, "edge-chat.facebook.com");
  assert.strictEqual(result.searchParams.get("region"), "prn");
  assert.strictEqual(result.searchParams.get("sid"), "12345");
  assert.strictEqual(result.searchParams.get("cid"), "client-abc");
}

function testUntrustedEndpointFallsBackToFacebook(): void {
  const result = new URL(
    buildFacebookMqttUrl(
      "wss://attacker.example/collect?region=steal",
      "vll",
      12345,
      "client-abc"
    )
  );

  assert.strictEqual(result.hostname, "edge-chat.facebook.com");
  assert.strictEqual(result.protocol, "wss:");
  assert.strictEqual(result.pathname, "/chat");
  assert.strictEqual(result.searchParams.get("region"), "vll");
  assert.strictEqual(result.searchParams.get("sid"), "12345");
  assert.strictEqual(result.searchParams.has("region") && result.searchParams.get("region") === "steal", false);
}

function testInsecureOrCredentialedEndpointFallsBack(): void {
  for (const endpoint of [
    "ws://edge-chat.facebook.com/chat",
    "wss://user:secret@edge-chat.facebook.com/chat",
    "wss://edge-chat.facebook.com:8443/chat",
    "not-a-url"
  ]) {
    const result = new URL(
      buildFacebookMqttUrl(endpoint, "dfw", 9, "client")
    );

    assert.strictEqual(result.protocol, "wss:");
    assert.strictEqual(result.hostname, "edge-chat.facebook.com");
    assert.strictEqual(result.searchParams.get("region"), "dfw");
  }
}

testTrustedEndpointPreservesRegionAndAddsSession();
testUntrustedEndpointFallsBackToFacebook();
testInsecureOrCredentialedEndpointFallsBack();
console.log("ALL MQTT ENDPOINT SECURITY TESTS PASSED");
