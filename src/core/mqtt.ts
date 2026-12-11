import type { FcaContext } from "./state";
import type {
  ListenMqttError,
  MqttEvent
} from "../types/events";

export type MqttStreamEvent =
  | MqttEvent
  | {
      type: "error";
      error: ListenMqttError;
    };

type Loose = Record<string, any>;

interface MqttCompatibilityOptions {
  logger?: (text: string, type?: string) => void;
  refreshIntervalMs?: number;
  context?: FcaContext;
}

interface MqttRefreshState {
  timer: ReturnType<typeof setInterval> | null;
  refreshing: boolean;
  stopped: boolean;
  disconnectHandler?: (...args: any[]) => void;
}

const refreshStates =
  new WeakMap<object, MqttRefreshState>();

/* -------------------------------------------------------------------------- */
/* Logging                                                                    */
/* -------------------------------------------------------------------------- */

function safeLog(
  logger: MqttCompatibilityOptions["logger"],
  message: string,
  type = "info"
): void {
  try {
    if (typeof logger === "function") {
      logger(message, type);
    }
  } catch {
    // Logging must never break MQTT.
  }
}

/* -------------------------------------------------------------------------- */
/* MQTT listener                                                              */
/* -------------------------------------------------------------------------- */

export const listenMqtt = (
  ctx: FcaContext,
  callback?: (event: MqttStreamEvent) => void
): Loose => {
  const context = ctx as Loose;
  const api = context.api;

  if (!api || typeof api.listenMqtt !== "function") {
    throw new Error(
      "listenMqtt is not available on current context"
    );
  }

  const listener = api.listenMqtt(
    (
      err: ListenMqttError | null,
      event: MqttEvent
    ) => {
      if (err) {
        callback?.({
          type: "error",
          error: err
        });
        return;
      }

      callback?.(event);
    }
  );

  context.mqttClient =
    context.mqttClient || api.mqttClient;

  return listener;
};

/* -------------------------------------------------------------------------- */
/* Cleanup                                                                    */
/* -------------------------------------------------------------------------- */

export function detachMqttCompatibility(
  api: Loose
): void {
  if (!api || typeof api !== "object") {
    return;
  }

  const state = refreshStates.get(api);

  if (!state) {
    return;
  }

  state.stopped = true;

  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }

  /*
   * Remove lifecycle listeners installed by this module.
   */
  const emitter = api.mqttClient;

  if (
    emitter &&
    typeof emitter.removeListener === "function" &&
    state.disconnectHandler
  ) {
    for (const event of [
      "close",
      "end",
      "disconnect"
    ]) {
      emitter.removeListener(
        event,
        state.disconnectHandler
      );
    }
  }

  refreshStates.delete(api);
}

/* -------------------------------------------------------------------------- */
/* Refresh fb_dtsg                                                            */
/* -------------------------------------------------------------------------- */

async function refreshDtsgSafely(
  api: Loose,
  state: MqttRefreshState,
  logger: MqttCompatibilityOptions["logger"]
): Promise<void> {
  if (
    state.stopped ||
    state.refreshing ||
    typeof api.refreshFb_dtsg !== "function"
  ) {
    return;
  }

  state.refreshing = true;

  try {
    await Promise.resolve(
      api.refreshFb_dtsg()
    );

    if (!state.stopped) {
      safeLog(
        logger,
        "Successfully refreshed fb_dtsg"
      );
    }
  } catch (error) {
    if (!state.stopped) {
      safeLog(
        logger,
        `Failed to refresh fb_dtsg: ${
          error instanceof Error
            ? error.message
            : String(error)
        }`,
        "error"
      );
    }
  } finally {
    state.refreshing = false;
  }
}

/* -------------------------------------------------------------------------- */
/* Compatibility attachment                                                   */
/* -------------------------------------------------------------------------- */

export function attachMqttCompatibility(
  api: Loose,
  options: MqttCompatibilityOptions = {}
): ReturnType<typeof setInterval> | null {
  if (!api || typeof api !== "object") {
    return null;
  }

  const logger = options.logger;

  const refreshIntervalMs = Math.max(
    60000,
    Number(options.refreshIntervalMs) || 86400000
  );

  /*
   * Keep the legacy listen alias.
   */
  if (
    typeof api.listenMqtt === "function" &&
    typeof api.listen !== "function"
  ) {
    api.listen = api.listenMqtt;
  }

  /*
   * Prevent duplicate timers if compatibility
   * is attached more than once.
   */
  detachMqttCompatibility(api);

  if (typeof api.refreshFb_dtsg !== "function") {
    return null;
  }

  const state: MqttRefreshState = {
    timer: null,
    refreshing: false,
    stopped: false
  };

  refreshStates.set(api, state);

  /*
   * Refresh immediately once, then periodically.
   */
  void refreshDtsgSafely(
    api,
    state,
    logger
  );

  state.timer = setInterval(() => {
    void refreshDtsgSafely(
      api,
      state,
      logger
    );
  }, refreshIntervalMs);

  /*
   * Do not keep Node alive solely because of this timer.
   */
  const timer = state.timer as Loose;

  if (typeof timer.unref === "function") {
    timer.unref();
  }

  /*
   * Stop when MQTT disconnects or closes.
   */
  const mqttClient =
    options.context
      ? (options.context as Loose).mqttClient
      : api.mqttClient;

  if (
    mqttClient &&
    typeof mqttClient.once === "function"
  ) {
    state.disconnectHandler = () => {
      detachMqttCompatibility(api);
    };

    for (const event of [
      "close",
      "end",
      "disconnect"
    ]) {
      mqttClient.once(
        event,
        state.disconnectHandler
      );
    }
  }

  return state.timer;
}
