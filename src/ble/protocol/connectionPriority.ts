import { Platform } from 'react-native'
import BleManager from 'react-native-ble-manager'
import { log } from '../../utils/logger'

/**
 * Android only: ask for the shortest connection interval while a photo comes
 * off the camera, and give it back after.
 *
 * Since BLE 0.30.57 (ww-hardware #34) the camera asks for 15 to 30 ms for the
 * length of a download, the widest range iPhones accept, and Android takes the
 * top of it: a 22 KB photo took 3.8 s at 30 ms (bench, 9 October 2026) and
 * 2.3 s at 15 ms (8 October), when the app's own request at connect still held.
 * High priority gets Android to the bottom of the range. iOS has no such call,
 * so there the camera's request is the only lever.
 *
 * Whichever request Android applies last wins, and the camera sends its own
 * when `txfile` arrives. Asked only before `txfile`, the link went to 15 ms and
 * then back to 30 ms (bench, 10 October 2026, 19.5 KB in 3.2 s). Asked only
 * after the camera's `N bytes in FILE` reply, 15 ms landed too late for a small
 * photo (3.5 s). Asked both early and again after that reply, the photo took
 * 2.0 s at 15 ms, twice. So callers ask early and again on the reply.
 *
 * Uploads make the same two calls in `runFileTransferPipeline`. A refused
 * request is not fatal: the photo still comes, only slower.
 */
export const requestFastInterval = async (deviceId: string): Promise<void> => {
    if (Platform.OS !== 'android') return
    try {
        await BleManager.requestConnectionPriority(deviceId, 1)
        log('[connectionPriority] Requested high connection priority for a download')
    } catch (e: any) {
        log(`[connectionPriority] requestConnectionPriority failed (non-fatal): ${e?.message ?? e}`)
    }
}

/** Flows holding the fast link, by device: a count, as two may overlap */
const holds = new Map<string, number>()

/** Back to balanced, unless a flow holds the fast link. Fire and forget: it rejects if the device already disconnected. */
export const releaseFastInterval = (deviceId: string): void => {
    if (Platform.OS !== 'android') return
    if (fastIntervalHeld(deviceId)) return
    BleManager.requestConnectionPriority(deviceId, 0).catch(() => {})
}

export const fastIntervalHeld = (deviceId: string): boolean => (holds.get(deviceId) ?? 0) > 0

/**
 * Keep the fast link for a whole flow of many commands and photos, such as
 * the Focus Test or the Device Check, and return the call that ends the hold.
 *
 * One request is not enough. When a photo download ends the camera asks for
 * its standard 100 to 200 ms interval, and Android applies it: on the bench
 * every command between two downloads then took about 0.55 s, and one
 * download ran at 195 ms, 9.4 s for 52 KB against 6 to 7 s (WILD-RKDD, 15
 * December 2026). So while a hold is on, every command the pipeline sends asks
 * again first (`refreshFastInterval`), and `releaseFastInterval` leaves the
 * link fast. The camera's request lands a few hundred ms after the download
 * ends, after the next command at the earliest, so the command after that
 * asks again over it.
 */
export const holdFastInterval = (deviceId: string): (() => void) => {
    holds.set(deviceId, (holds.get(deviceId) ?? 0) + 1)
    requestFastInterval(deviceId).catch(() => {})
    let ended = false
    return () => {
        if (ended) return
        ended = true
        const left = (holds.get(deviceId) ?? 1) - 1
        if (left > 0) holds.set(deviceId, left)
        else {
            holds.delete(deviceId)
            releaseFastInterval(deviceId)
        }
    }
}

/** Ask for the fast link again if a flow holds it; quiet, and never waited on. */
export const refreshFastInterval = (deviceId: string): void => {
    if (Platform.OS !== 'android' || !fastIntervalHeld(deviceId)) return
    BleManager.requestConnectionPriority(deviceId, 1).catch(() => {})
}

/** Tests only */
export const clearFastIntervalHolds = (): void => holds.clear()
