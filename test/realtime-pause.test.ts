import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRealtimeListener } from "../src/domains/realtime/listener";

function createFixture() {
  let schedulerDestroyCount = 0;
  let autoSaveIntervalClearCount = 0;
  let userInfoIntervalClearCount = 0;

  const sessionScheduler = {
    destroy() {
      schedulerDestroyCount += 1;
    }
  };

  const client = {
    connected: true,
    unsubscribe(_topic: string, callback: () => void) {
      callback();
    },
    publish() {},
    end(_force: boolean, callback?: () => void) {
      this.connected = false;
      callback?.();
    },
    removeAllListeners() {}
  };

  const ctx: Record<string, any> = {
    mqttClient: client,
    globalOptions: { autoReconnect: false, pageID: undefined },
    options: {},
    firstListen: true,
    lastSeqId: 123,
    tasks: new Map(),
    _scheduler: sessionScheduler,
    _userInfoIntervals: [{ id: "user-info" }],
    _autoSaveInterval: [{ id: "auto-save" }],
    _mqttOpt: { cycleMs: 0, autoReconnect: false }
  };

  const api: Record<string, any> = {};
  const defaultFuncs = { post: async () => ({}) };

  const attach = createRealtimeListener({
    EventEmitter,
    logger: () => {},
    emitAuth: () => {},
    createMiddlewareSystem: () => ({
      use: () => undefined,
      remove: () => false,
      clear: () => {},
      list: () => [],
      setEnabled: () => false,
      wrapCallback: (callback: (...args: any[]) => void) => callback,
      count: 0
    }),
    topics: [],
    listenMqttCore: () => {},
    getSeqIDFactory: async () => {}
  });

  const listenRealtime = attach(defaultFuncs, api, ctx);
  listenRealtime(() => {});

  return {
    api,
    ctx,
    sessionScheduler,
    get schedulerDestroyCount() {
      return schedulerDestroyCount;
    },
    get autoSaveIntervalClearCount() {
      return autoSaveIntervalClearCount;
    },
    get userInfoIntervalClearCount() {
      return userInfoIntervalClearCount;
    }
  };
}

async function testPausePreservesSessionResources() {
  const fixture = createFixture();
  const userIntervals = fixture.ctx._userInfoIntervals;
  const saveIntervals = fixture.ctx._autoSaveInterval;
  const scheduler = fixture.ctx._scheduler;

  assert.strictEqual(typeof fixture.api.pauseListeningAsync, "function");
  await fixture.api.pauseListeningAsync();

  assert.strictEqual(fixture.ctx.mqttClient, undefined);
  assert.strictEqual(fixture.ctx._ending, false);
  assert.strictEqual(fixture.ctx._scheduler, scheduler);
  assert.strictEqual(fixture.schedulerDestroyCount, 0);
  assert.strictEqual(fixture.ctx._userInfoIntervals, userIntervals);
  assert.strictEqual(fixture.ctx._autoSaveInterval, saveIntervals);
  assert.strictEqual(userIntervals.length, 1);
  assert.strictEqual(saveIntervals.length, 1);
}

async function testFullStopStillDestroysSessionResources() {
  const fixture = createFixture();
  await fixture.api.stopListeningAsync();

  assert.strictEqual(fixture.ctx.mqttClient, undefined);
  assert.strictEqual(fixture.ctx._scheduler, undefined);
  assert.strictEqual(fixture.schedulerDestroyCount, 1);
  assert.deepStrictEqual(fixture.ctx._userInfoIntervals, []);
  assert.deepStrictEqual(fixture.ctx._autoSaveInterval, []);
}

async function run() {
  await testPausePreservesSessionResources();
  await testFullStopStillDestroysSessionResources();
  console.log("ALL MQTT PAUSE LIFECYCLE TESTS PASSED");
}

void run().catch(error => {
  console.error("MQTT PAUSE LIFECYCLE TEST FAILED", error);
  process.exitCode = 1;
});
