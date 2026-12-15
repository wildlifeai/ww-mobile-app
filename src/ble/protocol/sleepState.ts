import { bleEventBus, BleEvent } from './eventBus';
import { DeviceSignal } from './deviceSignals';

/**
 * Whether each device is currently in Deep Power Down, tracked from the Sleep
 * and Wake signals it broadcasts.
 *
 * `waitForSleep` exists so a capture does not race the device's inactivity
 * timer, and it waits for a Sleep signal to arrive. That is correct only while
 * something has just woken the device. Once the op cache stopped the capture
 * path from reading parameters it already had, the device was usually asleep
 * before the wait even started, so the signal had already been and gone and the
 * wait ran to its full 5000ms timeout.
 *
 * Measured on the bench, 2 September: `startCapture` to `capture` went from
 * 2.03s to 5.03s, three times in a row, purely from waiting for something that
 * had already happened. The cache had removed one wake and added a longer wait.
 *
 * `unknown` is deliberately not the same as `awake`: before any signal has been
 * seen this reports false, so `waitForSleep` behaves exactly as it did before
 * and waits. Only a Sleep we actually observed short-circuits the wait.
 */
class SleepState {
    private asleep: Map<string, boolean> = new Map();
    /**
     * Devices sent a write the firmware has not applied yet. It reads most
     * parameters once, at wake (op8 in the FatFS task at boot, the flash LED
     * in `setupLEDFlash()`), so a write applies at the first wake after the
     * sleep that follows it. `written` until that Sleep is seen, `slept` until
     * the Wake after it. No entry means applied: but a device starts as
     * `written`, see `appliedSinceWrite`.
     */
    private writes: Map<string, 'written' | 'slept' | 'applied'> = new Map();

    constructor() {
        bleEventBus.on('deviceSignal', (event: BleEvent & { type: 'DEVICE_SIGNAL' }) => {
            if (event.signal === DeviceSignal.SLEEP) {
                this.asleep.set(event.deviceId, true);
                if (this.writes.get(event.deviceId) !== 'applied') this.writes.set(event.deviceId, 'slept');
            } else if (event.signal === DeviceSignal.WAKE) {
                this.asleep.set(event.deviceId, false);
                if (this.writes.get(event.deviceId) === 'slept') this.writes.set(event.deviceId, 'applied');
            } else if (event.signal === DeviceSignal.DISCONNECT) {
                // The next connection starts with no idea what state it is in.
                this.asleep.delete(event.deviceId);
                // Writes are not forgotten: what was sent and never applied
                // still waits for a sleep and a wake on the next connection.
            }
        });
    }

    /** True only when a Sleep was observed and no Wake has followed it. */
    public isAsleep(deviceId: string): boolean {
        return this.asleep.get(deviceId) === true;
    }

    /**
     * Record a command that changes what the device does at its next wake.
     * Called by the command pipeline as the command goes out, so a write whose
     * reply is lost still counts.
     */
    public noteWrite(deviceId: string) {
        this.writes.set(deviceId, 'written');
    }

    /**
     * True when a Sleep and then a Wake have been seen since the last write,
     * so the device is running with everything the app sent it. Conservative
     * the other way from `isAsleep`: a device nothing has been seen of yet may
     * hold writes from before this connection, so it counts as unapplied until
     * it has slept and woken once in front of the app.
     */
    public appliedSinceWrite(deviceId: string): boolean {
        return this.writes.get(deviceId) === 'applied';
    }

    /** Forget everything. Used by tests and on a transport reset. */
    public clear() {
        this.asleep.clear();
        this.writes.clear();
    }
}

/** Module-level singleton, shared by every session. */
export const sleepState = new SleepState();
