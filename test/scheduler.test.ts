import assert from "node:assert";
import { createSchedulerDomain } from "../src/domains/scheduler";

let unrefCalled = false;
let clearCalled = false;

const scheduler = createSchedulerDomain({
  sendMessage: () => undefined,
  setIntervalFn: (() => ({
    unref() {
      unrefCalled = true;
    }
  }) as unknown as ReturnType<typeof setInterval>) as typeof setInterval,
  clearIntervalFn: (() => {
    clearCalled = true;
  }) as typeof clearInterval
});

assert.strictEqual(unrefCalled, true);
scheduler.destroy();
assert.strictEqual(clearCalled, true);

console.log("ALL SCHEDULER TIMER LIFECYCLE TESTS PASSED");
