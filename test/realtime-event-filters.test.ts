import assert from "node:assert";
import {
  shouldEmitPresence,
  shouldEmitTyping
} from "../src/domains/realtime/event-filters";

assert.strictEqual(shouldEmitTyping({}), false);
assert.strictEqual(shouldEmitTyping({ listenTyping: false }), false);
assert.strictEqual(shouldEmitTyping({ listenTyping: true }), true);

assert.strictEqual(shouldEmitPresence({}), false);
assert.strictEqual(shouldEmitPresence({ updatePresence: false }), false);
assert.strictEqual(shouldEmitPresence({ updatePresence: true }), true);

console.log("ALL REALTIME EVENT FILTER TESTS PASSED");
