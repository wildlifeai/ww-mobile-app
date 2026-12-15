import AsyncStorage from '@react-native-async-storage/async-storage'

import type { CommandContext } from '../protocol/commandRegistry'
import { commandRegistry } from '../protocol/commandRegistry'
import { OP_PARAMETER } from '../../hooks/useDeviceSettings'
import { log, logWarn } from '../../utils/logger'

/**
 * capturePause: the camera's own photos off around the app's, and back on
 * after them (#684).
 *
 * The AI firmware does not take an `AI capture` that arrives while the camera
 * is taking its own photos, the burst of a motion or time-lapse wake: it
 * answers `About to capture ...` and drops it (Seeed issue 321, closed as not
 * planned on 7 December 2026). Charles Palmer's answer there is that the app
 * turns motion detection and time-lapse off before a capture and back on
 * after. With continuous motion the camera woke again 40 to 100 ms after
 * every Sleep, so the resend after Sleep alone lost every photo (WILD-DKOB,
 * op11 = 500, 6 December 2026). A flow that captures runs inside
 * `withCapturePause`:
 *
 * 1. Read op7 `TIMELAPSE_INTERVAL` and op11 `MD_INTERVAL`.
 * 2. When either is not 0, keep its value on disk, then write 0 to it. Both
 *    when both are on. The record goes to disk before the writes, as
 *    `mdIntervalHold` does, since a write whose reply is lost may have landed.
 * 3. Run the flow. The camera programs op11 into the HM0360 on the way into a
 *    sleep, so the next Sleep is the one that leaves the detector off.
 *    A burst already running still drops the first send, so `capture` and
 *    `captureBurst` keep their resend after that burst's Sleep
 *    (CAPTURE_DROPPED_LINE in commandRegistry.ts); with op11 at 0 no motion
 *    wake follows the Sleep, and the resend is taken. Nothing here waits.
 * 4. Write the saved values back, failures and a screen left included, and
 *    drop the record.
 *
 * A write back that does not get through, over a dropped link or from a
 * killed app, leaves the record on disk, per camera. A deployed camera left
 * with motion detection off takes no photos, so the scanner pays it on the
 * next connection to that camera, before anything else
 * (`restoreCapturePauseOnConnect`), the second write a connection makes beside
 * the GPS one (#601). It writes an op only while the camera still reads 0, so
 * a value set since stands. A pause taken first pays it too, under the same
 * rule: it keeps the owed value as the one to go back to.
 *
 * A 0 written as a setting looks the same as the pause's, so a flow that
 * writes op7 or op11 for good calls `forgetCapturePause` first: a deployment,
 * Stop Monitoring's quiesce, Reset to Defaults and the Device Check's reset.
 *
 * Not around the motion detection test, which needs motion detection on. The
 * Device Check's motion step raises op11 for its burst through
 * `mdIntervalHold` inside the check's pause, and that hold puts it back to 0.
 */

const STORAGE_PREFIX = 'capturePause:op7op11:'

/**
 * The camera's own triggers: the time-lapse timer and the motion detector.
 * A function, because useDeviceSettings imports this module too, and at load
 * one of the two finds the other's exports not there yet.
 */
const triggerOps = (): number[] => [OP_PARAMETER.TIMELAPSE_INTERVAL, OP_PARAMETER.MD_INTERVAL]

/** The subset of a BLE session this module needs. `createBleSession` satisfies it. */
export interface CapturePauseSession {
    getOps: (options?: { force?: boolean }) => Promise<string[]>
    execute: <T>(commandConstructor: () => CommandContext<T>) => Promise<T>
}

/** An op a pause wrote 0 to, and the value it goes back to. */
interface PausedOp {
    index: number
    original: number
}

/** The ops each pause under way has saved, by device. A pause inside one is part of it. */
const pauses = new Map<string, PausedOp[]>()

const opValue = (ops: string[] | undefined, index: number): number => parseInt(ops?.[index] ?? '', 10)

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * Run `run` with motion detection and time-lapse off, and put them back after
 * it, whether it resolved or threw. Resolves or rejects as `run` does.
 *
 * A pause that cannot be taken (the op table unreadable, a write that did not
 * get through) is logged and the flow runs anyway, as before #684: the flow's
 * own commands meet whatever stopped it and say so in its words. What was
 * saved before a failure is still written back.
 */
export async function withCapturePause<T>(session: CapturePauseSession, deviceId: string, run: () => Promise<T>): Promise<T> {
    if (pauses.has(deviceId)) return run()
    const paused: PausedOp[] = []
    pauses.set(deviceId, paused)
    try {
        await pause(session, deviceId, paused)
        return await run()
    } finally {
        // Not when `forgetCapturePause` dropped this pause while it ran: a
        // flow has written op7 or op11 for good since.
        if (pauses.get(deviceId) === paused) {
            pauses.delete(deviceId)
            if (paused.length > 0) await writeBack(session, deviceId, paused, 'after the photos')
        }
    }
}

/** Save and zero the triggers that are on. Fills `paused` before any write. Never throws. */
async function pause(session: CapturePauseSession, deviceId: string, paused: PausedOp[]): Promise<void> {
    try {
        const owed = await owedOn(deviceId)
        const ops = await session.getOps()
        for (const index of triggerOps()) {
            const current = opValue(ops, index)
            if (isNaN(current)) continue
            // A value owed from an earlier pause applies while the camera
            // still reads the 0 that pause wrote; anything else was set since.
            const before = owed?.find(o => o.index === index)
            const original = current === 0 && before ? before.original : current
            if (original !== 0) paused.push({ index, original })
        }
        if (paused.length === 0) {
            if (owed) await clearOwed(deviceId)
            return
        }
        await setOwed(deviceId, paused)
        for (const { index } of paused) {
            if (opValue(ops, index) !== 0) {
                await session.execute(() => commandRegistry.setop({ index, value: 0 }))
            }
        }
        log(`[CapturePause] ${deviceId}: ${paused.map(p => `op${p.index} ${p.original} -> 0`).join(', ')} for the photos`)
    } catch (e) {
        logWarn(`[CapturePause] could not turn motion detection and time-lapse off on ${deviceId}; taking the photos anyway:`, e)
    }
}

/**
 * What the connection did with a restore a dropped pause left owed:
 * - `none`: nothing was owed. Nothing sent.
 * - `restored`: the op table read, and the ops still at 0 written back.
 * - `set_since`: both had been set since. Nothing written, and nothing owed now.
 * - `failed`: a command did not get through; `reason` says which. Still owed.
 */
type CapturePauseRestore =
    | { outcome: 'none' }
    | { outcome: 'restored' }
    | { outcome: 'set_since' }
    | { outcome: 'failed'; reason: string }

/**
 * On a connection from the scanner, before anything else: write back what a
 * pause left owed on this camera, for each op the camera still reads as 0.
 * Sends nothing when nothing is owed, which is almost always. One attempt: a
 * failure stays owed for the next connection or the next pause. `onStep`
 * names it on the scanner's progress, only when it runs.
 */
export async function restoreCapturePauseOnConnect(
    session: CapturePauseSession,
    deviceId: string,
    { onStep }: { onStep?: (step: string) => unknown } = {},
): Promise<CapturePauseRestore> {
    if (pauses.has(deviceId)) return { outcome: 'none' }
    const owed = await owedOn(deviceId)
    if (!owed) return { outcome: 'none' }

    await onStep?.('Turning motion detection and time-lapse back on...')
    let ops: string[]
    try {
        ops = await session.getOps()
    } catch (e) {
        logWarn(`[CapturePause] could not read op7 and op11 on ${deviceId}; the restore stays owed:`, e)
        return { outcome: 'failed', reason: reasonOf(e) }
    }
    const stillPaused = owed.filter(o => opValue(ops, o.index) === 0)
    if (stillPaused.length === 0) {
        await clearOwed(deviceId)
        log(`[CapturePause] op7 and op11 on ${deviceId} have been set since the photos; nothing to put back`)
        return { outcome: 'set_since' }
    }
    const failure = await writeBack(session, deviceId, stillPaused, 'on connection')
    return failure === null ? { outcome: 'restored' } : { outcome: 'failed', reason: failure }
}

/** The activity log's line for what the connection did, or null when there is nothing to say */
export function capturePauseNote(restore: CapturePauseRestore): string | null {
    switch (restore.outcome) {
        case 'restored':
            return 'Motion detection and time-lapse put back after an interrupted photo'
        case 'failed':
            return `Motion detection and time-lapse not put back after an interrupted photo: ${restore.reason}`
        default:
            return null
    }
}

/**
 * Drop any pause under way and anything owed, writing nothing. For a flow
 * about to write op7 or op11 for good: its value is the one to keep.
 */
export async function forgetCapturePause(deviceId: string): Promise<void> {
    pauses.delete(deviceId)
    await clearOwed(deviceId)
}

/**
 * Write `entries` back, in order, stopping at the first that does not get
 * through: it and the ones after it stay owed. Resolves the failure's reason,
 * or null when every one was written. Never throws.
 */
async function writeBack(session: CapturePauseSession, deviceId: string, entries: PausedOp[], why: string): Promise<string | null> {
    for (const [i, entry] of entries.entries()) {
        try {
            await session.execute(() => commandRegistry.setop({ index: entry.index, value: entry.original }))
        } catch (e) {
            logWarn(`[CapturePause] could not put op${entry.index} on ${deviceId} back to ${entry.original} (${why}); still owed:`, e)
            await setOwed(deviceId, entries.slice(i))
            return reasonOf(e)
        }
    }
    await clearOwed(deviceId)
    log(`[CapturePause] ${deviceId}: ${entries.map(e => `op${e.index} back to ${e.original}`).join(', ')} (${why})`)
    return null
}

/** The restore owed on this camera, or null. A record that cannot be read is nothing owed. */
async function owedOn(deviceId: string): Promise<PausedOp[] | null> {
    try {
        const stored: unknown = JSON.parse((await AsyncStorage.getItem(STORAGE_PREFIX + deviceId)) ?? 'null')
        const valid = Array.isArray(stored)
            && stored.length > 0
            && stored.every(o => typeof o?.index === 'number' && typeof o?.original === 'number')
        return valid ? stored : null
    } catch (e) {
        logWarn('[CapturePause] could not read the stored restore:', e)
        return null
    }
}

async function setOwed(deviceId: string, owed: PausedOp[]): Promise<void> {
    try {
        await AsyncStorage.setItem(STORAGE_PREFIX + deviceId, JSON.stringify(owed))
    } catch (e) {
        logWarn('[CapturePause] could not store the restore:', e)
    }
}

async function clearOwed(deviceId: string): Promise<void> {
    try {
        await AsyncStorage.removeItem(STORAGE_PREFIX + deviceId)
    } catch (e) {
        logWarn('[CapturePause] could not clear the stored restore:', e)
    }
}
