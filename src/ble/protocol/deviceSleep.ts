/**
 * Waiting for the AI processor's Sleep, the message that says a request it
 * refused can go again: the BLE processor wakes it for the next one.
 */
import { bleEventBus, BleEvent } from './eventBus';
import { DeviceSignal } from './deviceSignals';
import { isSleepRefusal } from './commandRegistry';
import { BLE_PROTOCOL_TIMINGS } from './protocolConstants';

/**
 * How long a request the AI processor refused until its next Sleep (a cold
 * boot, #476, or a Sleep under way, #535) waits for that Sleep before giving
 * up. The processor sleeps once its inactivity
 * period (op 8) has passed with nothing holding it awake; this allows for a
 * keep-awake hold on top. A safety net, not the trigger: the Sleep is.
 */
export const SLEEP_REFUSAL_WAIT_MS = 15000;

/**
 * How many times one request refused on the way to sleep (`isSleepRefusal`)
 * is sent again, each after a Sleep of its own. More than once, because the
 * resend wakes the processor and can meet the same window again (Charles
 * Palmer's update advice, Seeed `dev` 9a217a24; Victor, 4 December 2026).
 */
export const SLEEP_REFUSAL_MAX_RESENDS = 3;

/** Resolve true on this device's next Sleep, false on timeout or when `signal` aborts. */
function waitForNextSleep(deviceId: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (slept: boolean) => {
      clearTimeout(timer);
      bleEventBus.removeListener('deviceSignal', onSignal);
      signal?.removeEventListener('abort', onAbort);
      resolve(slept);
    };
    const onSignal = (event: BleEvent & { type: 'DEVICE_SIGNAL' }) => {
      if (event.deviceId === deviceId && event.signal === DeviceSignal.SLEEP) finish(true);
    };
    const onAbort = () => finish(false);
    bleEventBus.on('deviceSignal', onSignal);
    signal?.addEventListener('abort', onAbort);
    timer = setTimeout(() => finish(false), timeoutMs);
  });
}

/**
 * One request's resends after the AI processor refused it on its way to
 * sleep. The one rule for every such refusal, `isSleepRefusal` in
 * commandRegistry.ts: runCommandPipeline uses it for each command, and
 * runFileTransferPipeline for its FILE_START.
 *
 * - A refusal is sent again only after a Sleep: one heard since the request
 *   went out, which can arrive with the refusal itself, or else the next one
 *   within SLEEP_REFUSAL_WAIT_MS. Never on a timer; with no Sleep the refusal
 *   stands.
 * - After the Sleep, SLEEP_SETTLE_MS for the processor to enter DPD, as the
 *   transport waits before its next command. The resend then wakes it.
 * - At most SLEEP_REFUSAL_MAX_RESENDS times per request. The last refusal is
 *   the request's failure, and any other failure is the caller's, as before.
 *
 * Call `sending()` just before each send, `mayResend(error)` on a failure and,
 * when it says yes, `waitForSleep()`; `stop()` once the request is over. It
 * listens for Sleep from the start, and stops on `signal` as well, so a
 * cancelled request leaves no listener behind (#257).
 */
export function sleepRefusalResends(deviceId: string, signal?: AbortSignal) {
  let resends = 0;
  let sleptSinceSent = false;
  const onSignal = (event: BleEvent & { type: 'DEVICE_SIGNAL' }) => {
    if (event.deviceId === deviceId && event.signal === DeviceSignal.SLEEP) sleptSinceSent = true;
  };
  const stop = () => {
    bleEventBus.removeListener('deviceSignal', onSignal);
    signal?.removeEventListener('abort', stop);
  };
  bleEventBus.on('deviceSignal', onSignal);
  signal?.addEventListener('abort', stop);

  return {
    /** The request is about to go out: only a Sleep from now on answers its refusal. */
    sending(): void {
      sleptSinceSent = false;
    },
    /** True when `error` is a sleep refusal with a resend left, and takes that resend. */
    mayResend(error: unknown): boolean {
      if (!isSleepRefusal(error) || resends >= SLEEP_REFUSAL_MAX_RESENDS) return false;
      resends++;
      return true;
    },
    /** Resends taken so far, for the log. */
    resends: (): number => resends,
    /**
     * After `mayResend`: true once the processor has said Sleep and had time
     * to enter DPD, so the request can go again; false when no Sleep came
     * within SLEEP_REFUSAL_WAIT_MS or `signal` aborted.
     */
    async waitForSleep(): Promise<boolean> {
      const slept = sleptSinceSent || await waitForNextSleep(deviceId, SLEEP_REFUSAL_WAIT_MS, signal);
      if (!slept || signal?.aborted) return false;
      await new Promise(r => setTimeout(r, BLE_PROTOCOL_TIMINGS.SLEEP_SETTLE_MS));
      return !signal?.aborted;
    },
    stop,
  };
}
