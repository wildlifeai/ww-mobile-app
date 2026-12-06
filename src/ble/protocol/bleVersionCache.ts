import { bleEventBus, BleEvent } from './eventBus';
import { DeviceSignal } from './deviceSignals';
import { BleFirmwareVersion, parseBleFirmwareVersion } from './commandRegistry';

/**
 * The BLE (nRF) firmware version each connected camera last reported, so a
 * decision that depends on it costs no command of its own (#644).
 *
 * runCommandPipeline records the result of every `version` command (`ver` on
 * the wire) at its choke point, beside the op cache, whichever flow sent it:
 * Start Monitoring's checks, the Device Check, Firmware Status, a firmware
 * update, the file transfer's floor and `selftest ack` all read it. Nothing is
 * sent to fill it, so a camera no flow has asked yet is unknown, and whoever
 * reads it treats unknown as the older firmware. The Engineer Console's typed
 * `ver` goes around the pipeline and is not recorded.
 *
 * Read by runCommandPipeline to decide whether a command that ended on "AI
 * processor not responding" is sent again
 * (MIN_BLE_FIRMWARE_NOT_RESPONDING_IS_HANG).
 *
 * ## Lifetime
 *
 * - **A reading that does not parse drops the entry**, never a guess.
 * - **Disconnect clears it.** A BLE firmware update ends the connection, and
 *   the next connection may be to the same camera on another build.
 * - **Wake keeps it.** The AI processor's sleep does not change the BLE build.
 */
class BleVersionCache {
    private versions: Map<string, BleFirmwareVersion> = new Map();

    private readonly onSignal = (event: BleEvent & { type: 'DEVICE_SIGNAL' }) => {
        if (event.signal === DeviceSignal.DISCONNECT) {
            this.versions.delete(event.deviceId);
        }
    };

    constructor() {
        this.attach();
    }

    /**
     * Put the disconnect listener in place. Called from every public method as
     * well as the constructor, as selfTestCache does: after a
     * `bleEventBus.removeAllListeners()` a deaf cache would keep a version past
     * the disconnect, and a camera taken back to older firmware would lose its
     * resend.
     */
    private attach() {
        if (!bleEventBus.listeners('deviceSignal').includes(this.onSignal)) {
            bleEventBus.on('deviceSignal', this.onSignal);
        }
    }

    /** Record what a `version` command returned. One that does not parse drops what was held. */
    public record(deviceId: string, reading: string | null | undefined) {
        this.attach();
        const version = parseBleFirmwareVersion(reading);
        if (version) {
            this.versions.set(deviceId, version);
        } else {
            this.versions.delete(deviceId);
        }
    }

    /** The version this camera last reported on this connection, or null when it is unknown. */
    public get(deviceId: string): BleFirmwareVersion | null {
        this.attach();
        const version = this.versions.get(deviceId);
        return version ? { ...version } : null;
    }

    /** Forget everything. Used by tests. */
    public clear() {
        this.attach();
        this.versions.clear();
    }
}

/** Module-level singleton, shared by every session. */
export const bleVersionCache = new BleVersionCache();
