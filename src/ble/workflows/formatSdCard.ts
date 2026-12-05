import { BleSession } from '../session/createBleSession'
import { commandRegistry } from '../protocol/commandRegistry'
import { selfTestCache } from '../protocol/selfTestCache'
import { formatSelfTestBits, reportsNoSdCard } from '../../utils/deviceSelfTest'
import { log, logWarn } from '../../utils/logger'

/**
 * Formatting the camera's SD card, from the Engineer Console's `format` and
 * from Start Monitoring when the camera cannot read its card (#630). The
 * replies are matched in commandRegistry.ts (`formatArm`, `format`, `sdused`).
 */

/**
 * How long the check after a format waits for the camera to sleep. A safety
 * net: the Sleep is the trigger. It sleeps about 2 s after `Formatted OK`; one
 * the AI watchdog resets first (Seeed #313) sleeps up to 30 s after the format
 * started (bench, 4 December 2026).
 */
const FORMAT_SLEEP_WAIT_MS = 30_000

/**
 * How long the check waits for the final self-test of the wake it causes. A
 * safety net: it comes before the `sdused` reply, about 0.7 s after `Wake`
 * when the card does not mount.
 */
const CHECK_SELF_TEST_WAIT_MS = 10_000

/** A dropped link or a cancel, which says nothing about the card. */
const isLinkLost = (error: unknown) => error instanceof Error && /DISCONNECTED|CANCELLED/i.test(error.message)

/**
 * `AI format` twice in one wake: the first arms the format and the camera asks
 * again, the second formats. Resolves on `Formatted OK`, 12.5 to 16 s after
 * the second on the bench; throws when the camera does not confirm. Never holds the camera
 * awake: the AI watchdog resets a processor still awake 16 to 20 s after a
 * format started (Seeed #313).
 */
export async function formatSdCard(session: BleSession): Promise<void> {
    await session.execute(commandRegistry.formatArm)
    await session.execute(commandRegistry.format)
}

interface SdCardCheck {
    /** The final self-test of the next wake has no bit 11, and `sdused` gave a number. */
    readable: boolean
    bits: number | null
    sdUsedPercent: number | null
}

/**
 * Whether the camera can read its card after a format. The camera mounts it
 * at its next wake, with no power cycle ("SD card initialised" on the wake
 * after the format, WILD-JEI5, 4 December 2026), so this waits for the Sleep
 * that ends the format's wake, then wakes it with `AI sdused`. That wake brings
 * its self-test unasked.
 */
async function checkSdCardAfterFormat(session: BleSession, deviceId: string): Promise<SdCardCheck> {
    if (!await session.waitForSleep(FORMAT_SLEEP_WAIT_MS)) {
        logWarn('[FormatSdCard] No Sleep after the format: the card is mounted only at the next wake')
    }
    const since = Date.now()
    // Listening before the wake, so its self-test cannot pass unheard
    const finalReading = selfTestCache.waitForFresh(deviceId, since, CHECK_SELF_TEST_WAIT_MS)
    let sdUsedPercent: number | null = null
    try {
        sdUsedPercent = await session.execute(commandRegistry.sdused)
    } catch (error) {
        if (isLinkLost(error)) throw error
        logWarn('[FormatSdCard] sdused failed:', error)
    }
    const bits = (await finalReading)?.bits ?? null
    const readable = bits !== null && !reportsNoSdCard(bits) && sdUsedPercent !== null
    log(`[FormatSdCard] After the format: self-test ${bits === null ? 'not heard' : formatSelfTestBits(bits)}, sdused ${sdUsedPercent ?? 'unknown'}`)
    return { readable, bits, sdUsedPercent }
}

export type FormatOutcome =
    /** Formatted, and the camera reads the card. `bits` is the next wake's final self-test. */
    | { kind: 'readable'; bits: number }
    /** Formatted, and the camera still cannot read the card. */
    | { kind: 'unreadable' }
    /** The camera did not confirm the format. */
    | { kind: 'not_formatted'; error: unknown }

/** Format the card, then check it. Throws only when the link is lost. */
export async function formatAndCheckSdCard(session: BleSession, deviceId: string): Promise<FormatOutcome> {
    try {
        await formatSdCard(session)
    } catch (error) {
        if (isLinkLost(error)) throw error
        logWarn('[FormatSdCard] Not formatted:', error)
        return { kind: 'not_formatted', error }
    }
    const check = await checkSdCardAfterFormat(session, deviceId)
    return check.readable && check.bits !== null ? { kind: 'readable', bits: check.bits } : { kind: 'unreadable' }
}
