/**
 * selfTestAck: tell the BLE processor that the person at the camera has seen
 * self-test bit 12, so it stops reporting it (#589).
 *
 * From BLE 0.30.64 (ww-hardware #92) the BLE processor keeps bit 12, "Settings
 * file damaged", set in every reading until it has been reported: by a LoRaWAN
 * uplink carrying it that the network acknowledged, or by `selftest ack <bits>`
 * from the app. With LoRaWAN off or out of range, only the app can clear it,
 * and until it does the warning comes back on every connection and every wake.
 *
 * Decided by Victor on 29 November 2026: the app acknowledges once it has shown
 * the warning, and the server is not told. A working LoRaWAN link reports the
 * bit anyway; without one, the person at the camera has seen it. And on 30
 * November: the ack goes in the background and the warning stays on screen
 * for the rest of the visit. The next connection's reading has no bit 12.
 *
 * Start Monitoring and the Device Check call this through `useSelfTestAck`,
 * once per reading they have shown. The reply, `Error bits = 0x....` after the
 * clear, goes to the log; the selfTestCache records it as it records every
 * `Error bits` line, and no screen takes a warning off for it.
 */
import { CommandContext, commandRegistry, compareBleFirmwareVersions, parseBleFirmwareVersion } from '../protocol/commandRegistry'
import { formatSelfTestBits, isBootPreset, SelfTestBit } from '../../utils/deviceSelfTest'
import { log, logWarn } from '../../utils/logger'

/** The first BLE firmware with `selftest ack` and the latch it clears (ww-hardware #92). */
export const MIN_BLE_FIRMWARE_FOR_SELFTEST_ACK = '0.30.64'

/**
 * The bits the BLE processor keeps until they are reported, its
 * `SELF_TEST_LATCHED_BITS` (ww-hardware `WildlifeWatcher_1/selfTest.h`). Bit 12
 * only for now; bit 14 may join it, and then it joins here too.
 */
// eslint-disable-next-line no-bitwise
export const SELF_TEST_LATCHED_BITS = 1 << SelfTestBit.AI_CONFIG_DAMAGED

/**
 * True when a reading carries a bit the BLE processor keeps until it is
 * acknowledged. Never the boot preset (every AI bit set), which says the AI
 * processor has not reported yet, so its bit 12 means nothing.
 */
export const needsSelfTestAck = (bits: number | null | undefined): bits is number =>
    // eslint-disable-next-line no-bitwise
    typeof bits === 'number' && (bits & SELF_TEST_LATCHED_BITS) !== 0 && !isBootPreset(bits)

/**
 * What came of it:
 * - `not_needed`: the reading has no latched bit, so nothing was sent.
 * - `firmware_too_old`: below MIN_BLE_FIRMWARE_FOR_SELFTEST_ACK, nothing sent.
 * - `firmware_unknown`: the version could not be read, nothing sent.
 * - `acknowledged`: the reply, the camera's reading after the clear.
 * - `unrecognised`: the firmware does not know the command. Counts as done:
 *   firmware without the command keeps nothing to clear.
 * - `no_answer`: sent, and no reply came. Not sent again for this reading;
 *   the next connection's reading carries the bit and is acknowledged then.
 */
export type SelfTestAckResult =
    | { outcome: 'not_needed' }
    | { outcome: 'firmware_too_old'; version: string }
    | { outcome: 'firmware_unknown' }
    | { outcome: 'acknowledged'; bits: number }
    | { outcome: 'unrecognised' }
    | { outcome: 'no_answer'; error: string }

/** The part of a BLE session this needs. `createBleSession` satisfies it. */
export interface SelfTestAckSession {
    execute: <T>(commandConstructor: () => CommandContext<T>) => Promise<T>
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** True when the reading is MIN_BLE_FIRMWARE_FOR_SELFTEST_ACK or newer, null when it does not parse. */
const supportsAck = (reading: string | null | undefined): boolean | null => {
    const version = parseBleFirmwareVersion(reading)
    const floor = parseBleFirmwareVersion(MIN_BLE_FIRMWARE_FOR_SELFTEST_ACK)
    if (!version || !floor) return null
    return compareBleFirmwareVersions(version, floor) >= 0
}

/**
 * Send `selftest ack <shown>` when the shown reading carries a latched bit and
 * the camera's BLE firmware takes the command. `bleVersion` is the caller's
 * `ver` reading; without one that parses, this sends one `ver` (answered by
 * the BLE processor, no wake). Never throws.
 */
export async function acknowledgeSelfTest(
    session: SelfTestAckSession,
    shown: number,
    bleVersion: string | null | undefined,
): Promise<SelfTestAckResult> {
    if (!needsSelfTestAck(shown)) return { outcome: 'not_needed' }
    const code = formatSelfTestBits(shown)

    let version = bleVersion
    let supported = supportsAck(version)
    if (supported === null) {
        try {
            version = await session.execute(commandRegistry.version)
            supported = supportsAck(version)
        } catch (e) {
            logWarn(`[SelfTestAck] No answer to ver: ${messageOf(e)}`)
        }
    }
    if (supported === null) {
        log(`[SelfTestAck] ${code} shown, BLE firmware unknown: not acknowledged`)
        return { outcome: 'firmware_unknown' }
    }
    if (!supported) {
        log(`[SelfTestAck] ${code} shown, BLE firmware ${version} is below ${MIN_BLE_FIRMWARE_FOR_SELFTEST_ACK}: not acknowledged`)
        return { outcome: 'firmware_too_old', version: String(version) }
    }

    try {
        const fresh = await session.execute(() => commandRegistry.selftestAck(shown))
        if (fresh === null) {
            log(`[SelfTestAck] ${code} shown, the camera does not know selftest ack: counted as done`)
            return { outcome: 'unrecognised' }
        }
        log(`[SelfTestAck] ${code} shown and acknowledged, the camera now reports ${formatSelfTestBits(fresh)}`)
        return { outcome: 'acknowledged', bits: fresh }
    } catch (e) {
        logWarn(`[SelfTestAck] ${code} shown, no answer to selftest ack: ${messageOf(e)}`)
        return { outcome: 'no_answer', error: messageOf(e) }
    }
}
