import { bleEventBus, BleEvent } from './eventBus';
import { ExtendedPeripheral } from '../../redux/slices/devicesSlice';
import {
  AI_REPLY_BACKSTOP_MS,
  BleFirmwareVersion,
  CommandContext,
  compareBleFirmwareVersions,
  isAiNoAnswerTimeout,
  isAiNotResponding,
  isCameraBusy,
  isSleepRefusal,
  parseBleFirmwareVersion,
} from './commandRegistry';
import { logWarn } from '../../utils/logger';
import { BLE_PROTOCOL_RETRIES, BLE_PROTOCOL_TIMINGS } from './protocolConstants';
import { bleTransport } from './bleTransportController';
import { writeToDevice } from '../transport';
import { DeviceSignal } from './deviceSignals';
import { opCache } from './opCache';
import { sleepState } from './sleepState';
import { refreshFastInterval } from './connectionPriority';
import { bleVersionCache } from './bleVersionCache';
import { SLEEP_REFUSAL_WAIT_MS, sleepRefusalResends } from './deviceSleep';

export { SLEEP_REFUSAL_WAIT_MS };

/**
 * Execute a single BLE command: subscribe → send → resolve/reject.
 *
 * Subscribes to `bleEventBus.textLine` and `bleEventBus.deviceSignal`
 * BEFORE writing to the transport, so the response listener is always
 * registered before the device can reply.
 *
 * Resolution:
 *   - `successMatcher(line)` → `collect(line)` → `isComplete()` → `parser()` → resolve
 *   - `failureMatcher(line)` → reject
 *   - `DEVICE_DISCONNECTED` signal → reject (non-retryable)
 *   - timeout → reject (retried by the pipeline if eligible)
 *   - `signal` aborted → reject with COMMAND_CANCELLED (non-retryable). The
 *     transport aborts it whenever it cancels the task, so the listeners and
 *     the timeout come off at once instead of outliving the caller (#257).
 */
function runCommand<T>(
  peripheral: ExtendedPeripheral,
  commandConstructor: () => CommandContext<T>,
  signal?: AbortSignal
): Promise<T> {
  const context = commandConstructor();

  return new Promise((resolve, reject) => {
    // Cancelled before it started, for example between two retries: send nothing.
    if (signal?.aborted) {
      reject(new Error('COMMAND_CANCELLED'));
      return;
    }

    let isResolved = false;
    let timeoutHandle: NodeJS.Timeout;

    const onAbort = () => idempotentReject(new Error('COMMAND_CANCELLED'));

    const cleanup = () => {
      bleEventBus.removeListener('textLine', handleEvent);
      bleEventBus.removeListener('deviceSignal', handleDeviceSignal);
      signal?.removeEventListener('abort', onAbort);
      clearTimeout(timeoutHandle);
    };

    // Idempotency: Protect against duplicated parse/match triggers
    const idempotentResolve = (result: T) => {
      if (isResolved) return;
      isResolved = true;
      cleanup();
      resolve(result);
    };

    const idempotentReject = (error: Error) => {
      if (isResolved) return;
      isResolved = true;
      cleanup();
      reject(error);
    };

    const handleEvent = (event: BleEvent & { type: 'TEXT_LINE' }) => {
      if (event.deviceId !== peripheral.id) return;

      // Defense: Ignore unmatched lines safely without mutating context state
      if (!context.match(event.line)) {
        context.onUnexpected?.(event.line);
        return;
      }

      try {
        context.collect(event.line);

        // Authority: isComplete holds absolute authority over context lifecycle
        if (context.isComplete()) {
          idempotentResolve(context.getResult());
        }
      } catch (err: any) {
        idempotentReject(err);
      }
    };

    const handleDeviceSignal = (event: BleEvent & { type: 'DEVICE_SIGNAL' }) => {
      if (event.deviceId !== peripheral.id) return;
      if (event.signal === DeviceSignal.CONFIG_ERROR) {
        // Non-retryable: device is in an invalid state (e.g. camera disabled).
        // Retrying would just waste an attempt on something that requires
        // user/app intervention to fix.
        idempotentReject(new Error('CONFIG_ERROR: Camera system not enabled'));
      } else if (event.signal === DeviceSignal.DISCONNECT) {
        idempotentReject(new Error('DEVICE_DISCONNECTED'));
      }
    };

    // 1. REGISTER BEFORE ACT: Listeners must attach before bytes are placed on the transport
    bleEventBus.on('textLine', handleEvent);
    bleEventBus.on('deviceSignal', handleDeviceSignal);
    signal?.addEventListener('abort', onAbort);

    // 2. TIMEOUT PROTECTION
    const timeoutThreshold = context.timeoutMs ?? BLE_PROTOCOL_TIMINGS.DEFAULT_RESPONSE_TIMEOUT_MS;
    timeoutHandle = setTimeout(() => {
      const timeoutError = new Error('TIMEOUT');
      if (context.onTimeout) {
         try {
           context.onTimeout();
           if (context.isComplete()) idempotentResolve(context.getResult());
           else idempotentReject(timeoutError);
         } catch(e: any) {
           idempotentReject(e);
         }
      } else {
         idempotentReject(timeoutError);
      }
    }, timeoutThreshold);

    // 3. ACT: Send bytes
    writeToDevice(peripheral, context.build()).catch(idempotentReject);
  });
}

/**
 * Classifies if an error is eligible for a retry.
 * Only transport-level and device-state failures are retried.
 * Protocol parsing failures and hard hardware errors skip the retry loop.
 */
function isRetryable(error: Error): boolean {
  const msg = error.message.toUpperCase();
  
  // Non-retryable protocol/parse failures
  if (msg.includes('PARSE') || msg.includes('UNEXPECTED') || msg.includes('MALFORMED')) {
    return false;
  }
  
  // Explicit device errors that won't resolve on retry
  if (msg.includes('I2C ERROR') || msg.includes('I2C_ERROR')) {
    return false;
  }

  // Connection lost — no point retrying on a dead link
  if (msg.includes('DEVICE_DISCONNECTED') || msg.includes('DISCONNECTED')) {
    return false;
  }

  // Cancelled by the transport or the caller. A retry here is exactly the
  // write after cancellation that the abort exists to prevent.
  if (msg.includes('CANCELLED')) {
    return false;
  }

  // Configuration errors — device is in an invalid state that won't self-resolve
  if (msg.includes('CONFIG_ERROR')) {
    return false;
  }

  // The firmware does not have this command, so a second attempt cannot succeed.
  // Matters for capability probes, where the app tries a newer command and falls
  // back when the device is on older firmware: retrying only delays the fallback.
  if (msg.includes('UNRECOGNISED')) {
    return false;
  }

  // Same reasoning one level down: the command exists but the operational
  // parameter index does not on this firmware. The app runs ahead of the
  // device on op indices by design, so this is a capability answer, not a
  // transient fault, and it reads identically on every attempt.
  if (msg.includes('MUST BE BETWEEN')) {
    return false;
  }

  // The firmware refused a value for an op it has (op17 and op33 since Seeed
  // PR #276) and saved nothing. The same write is refused the same way again.
  if (msg.includes('NOT A VALID VALUE')) {
    return false;
  }

  // The camera abandoned a capture and said why (#476). Its photos up to then
  // are saved, and a retry would be another capture, not this one again.
  if (msg.includes('CAPTURE FAILED AFTER')) {
    return false;
  }

  // `Busy`: the BLE processor did not take the write. Ended there and not
  // sent again, as agreed on ww-hardware issue 98 (5 December 2026).
  if (isCameraBusy(error)) {
    return false;
  }

  // Refused on the way to sleep: sent again only after a Sleep, never on the
  // retry budget's immediate resend, and the refusal stands once
  // sleepRefusalResends has none left or no Sleep came.
  if (isSleepRefusal(error)) {
    return false;
  }

  // Allowed to retry
  if (msg.includes('TIMEOUT') || msg.includes('DEVICE_SLEEP')) {
    return true;
  }

  // Default to allowing transport drops or GATT errors to retry
  return true;
}

/**
 * The first BLE (nRF) firmware on which "AI processor not responding" means
 * the AI processor is hung, so a command that ends on it is not sent again
 * (#644, decided 6 December 2026). ww-hardware issue 98 (BLE 0.30.65): every
 * app write ends with exactly one line, and the BLE processor's own `sdused`
 * no longer sends the line. ww-hardware issue 99 (BLE 0.30.66, with Seeed PR
 * 317 on the AI side): an AI reply is told from an unprompted line by its I2C
 * message type, and a reply that comes after the line is dropped. Change the
 * floor here and nowhere else.
 */
export const MIN_BLE_FIRMWARE_NOT_RESPONDING_IS_HANG = '0.30.66';

const NOT_RESPONDING_IS_HANG_FLOOR = parseBleFirmwareVersion(MIN_BLE_FIRMWARE_NOT_RESPONDING_IS_HANG) as BleFirmwareVersion;

/** `0.30.66`, whatever padding the camera's `ver` reply used. */
/**
 * AI commands that change nothing the firmware reads at wake: reads, the
 * capture and transfer themselves, the clock, GPS and deployment ID it stamps
 * on files, and the light check and sleep that run at once. Everything else
 * (setop, switchslot, loadmodel and the rest) counts as a write that waits
 * for the next wake (`sleepState.noteWrite`). Listed this way round so a new
 * command is a write until someone shows it is not.
 */
const APPLIED_NOW = new Set([
  'dir', 'getgps', 'getutc', 'info', 'slots', 'ver', 'getop', 'sdused', 'crc',
  'txfile', 'capture', 'light', 'dpd', 'setutc', 'setgps', 'setdid',
]);

export const changesNextWake = (text: string): boolean => {
  const word = text.match(/^AI (\w+)/)?.[1];
  return word !== undefined && !APPLIED_NOW.has(word);
};

const formatBleVersion = (v: BleFirmwareVersion): string => `${v.major}.${v.minor}.${v.patch}`;

export async function runCommandPipeline<T>(
  peripheral: ExtendedPeripheral,
  commandConstructor: () => CommandContext<T>,
  options?: { maxRetries?: number; signal?: AbortSignal }
): Promise<T> {
  const context = commandConstructor();
  const maxRetries = options?.maxRetries ?? context.retryPolicy?.maxRetries ?? BLE_PROTOCOL_RETRIES.DEFAULT_MAX_RETRIES;
  let attempt = 0;
  const sleepRefusals = sleepRefusalResends(peripheral.id, options?.signal);

  let lockAcquired = false;
  let heartbeatsPaused = false;

  try {
    // ── Exclusive lock: Acquire first ──
    if (context.requiresExclusiveLock) {
      bleTransport.acquireLock(context.name);
      lockAcquired = true;
    }

    // ── Long-running: Pause heartbeats only after lock is secured ──
    if (context.isLongRunning) {
      bleEventBus.emitEvent({
        type: 'HEARTBEAT_PAUSE', isPaused: true, ts: Date.now()
      });
      heartbeatsPaused = true;
    }

    while (true) {
      try {
        sleepRefusals.sending();
        if (changesNextWake(context.build())) sleepState.noteWrite(peripheral.id);
        refreshFastInterval(peripheral.id);
        const result = await runCommand(peripheral, commandConstructor, options?.signal);
        // One choke point for the op cache and the BLE version, so every
        // caller benefits and no writer can forget them: `getops` fills the op
        // cache, `setop` patches the value the device has just confirmed (the
        // command only resolves on that confirmation), and anything
        // unparseable drops the array. `version` (`ver`) records the BLE
        // firmware the resend rule below reads, and a reading that does not
        // parse drops it.
        if (context.name === 'getops') {
          opCache.set(peripheral.id, result as unknown as string[]);
        } else if (context.name === 'setop') {
          const written = context.build().match(/^AI setop (\d+) (\S+)$/);
          if (written) {
            opCache.patch(peripheral.id, parseInt(written[1], 10), written[2]);
          } else {
            opCache.invalidate(peripheral.id);
          }
        } else if (context.name === 'version') {
          bleVersionCache.record(peripheral.id, result as unknown as string);
        }
        return result;
      } catch (error: any) {
        // Refused only because the processor was on its way to sleep, or had
        // not slept since a cold boot (isSleepRefusal: a capture or light
        // check, #476 and #535; a setting, setop, setdid, setgps or md, Seeed
        // #207; a `firmware` that cannot read its file). Once it has slept the
        // same command works. Sent again after each Sleep, up to
        // SLEEP_REFUSAL_MAX_RESENDS times, here rather than in every screen,
        // and outside the retry budget. Still inside this queue task, so
        // nothing else wakes the processor in between.
        if (sleepRefusals.mayResend(error)) {
          const slept = await sleepRefusals.waitForSleep();
          if (options?.signal?.aborted) throw new Error('COMMAND_CANCELLED');
          if (slept) continue;
        }

        // An `AI ` command the camera did not answer (#615, #644):
        // - "AI processor not responding", by the camera's BLE firmware, as
        //   this connection's last `ver` read it (bleVersionCache):
        //   - MIN_BLE_FIRMWARE_NOT_RESPONDING_IS_HANG (0.30.66) or later: the
        //     AI processor is hung. The command ends on the first line and is
        //     not sent again.
        //   - Older, or not read on this connection: the line is not always a
        //     hang. It also ends the BLE processor's own `sdused`, with ours
        //     queued behind it, an AI processor still booting after a reset,
        //     or an unprompted line taken as the reply. A command that retries
        //     at all is sent once more, and the second line ends it.
        // - Neither the reply nor the line by AI_REPLY_BACKSTOP_MS, on any
        //   firmware: the camera dropped the write without a word. Sent again
        //   once at most, if the command retries at all. BLE 0.30.64 and older
        //   drop a write that lands while they handle the one before (0.30.65
        //   answers it `Busy`), and 0.30.63 and older one that crosses Sleep.
        if (isCameraBusy(error)) {
          logWarn(`[BLE] ${context.name}: "Busy", the camera did not take it`);
        }
        const noAnswer = isAiNoAnswerTimeout(error);
        const notResponding = isAiNotResponding(error);
        const bleVersion = notResponding ? bleVersionCache.get(peripheral.id) : null;
        const lineIsHang = bleVersion !== null && compareBleFirmwareVersions(bleVersion, NOT_RESPONDING_IS_HANG_FLOOR) >= 0;
        let resendsAllowed = maxRetries;
        if (noAnswer) {
          resendsAllowed = Math.min(maxRetries, 1);
        } else if (notResponding) {
          resendsAllowed = lineIsHang ? 0 : Math.min(maxRetries, 1);
        }
        const willResend = attempt < resendsAllowed && isRetryable(error);
        if (noAnswer) {
          logWarn(`[BLE] ${context.name}: no reply and no "AI processor not responding" from the camera in ${AI_REPLY_BACKSTOP_MS / 1000} s`);
        } else if (notResponding) {
          const ble = bleVersion ? `BLE ${formatBleVersion(bleVersion)}` : 'BLE version unknown';
          const next = willResend ? ', sending it once more' : lineIsHang ? ', not sent again' : '';
          logWarn(`[BLE] ${context.name}: "AI processor not responding" (${ble})${next}`);
        }

        if (!willResend) {
          throw error;
        }

        attempt++;

        // If the error was DEVICE_SLEEP, the transport controller itself will be paused 
        // waiting for a WAKE signal. We just loop around, and the queue processor
        // won't let this run until the state machine transitions to RUNNING again.
      }
    }
  } finally {
    sleepRefusals.stop();
    // ── Only release what THIS instance acquired ──
    if (heartbeatsPaused) {
      bleEventBus.emitEvent({
        type: 'HEARTBEAT_PAUSE', isPaused: false, ts: Date.now()
      });
    }
    if (lockAcquired) {
      bleTransport.releaseLock(context.name);
    }
  }
}
