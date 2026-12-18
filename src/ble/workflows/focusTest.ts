/**
 * focusTest: a photo from the colour camera at each focus lens position, all
 * of them shown, so a person can see whether the lens moves and which position
 * suits their subject (#614).
 *
 * It runs on the colour (RP3) image, switching to it when the black & white
 * one is running and back at the end; a unit with no colour image is told so
 * before anything is written. The lens position is lost when the AI processor
 * sleeps, so the device is held awake (op8 at 3 s, through keepAwake) and each
 * `AI vcm` is followed at once by its photo, then that photo's transfer, which
 * keeps the processor busy until the next position. Each photo's size comes
 * from its `txfile` reply and the sizes are judged by the Device Check's rule
 * (`utils/deviceCheck/lensSweep.ts`, which also holds the lens codes and why).
 *
 * What it changes goes back on every way out, a stop or a failure included:
 * the camera image it started on, op8 through its hold, op10 and op18 when
 * the capture pre-flight had to change them, and op7 and op11, motion
 * detection and time-lapse, off for the sweep (`capturePause`, #684), which
 * the next scanner connection puts back if the link drops. The chosen
 * position cannot be kept for monitoring yet, since the lens forgets it at
 * every sleep (Seeed issue 309).
 *
 * Speed (bench, WILD-RKDD, 15 December 2026, 1 min 58 s before): the fast
 * link is held for the whole test (`holdFastInterval`), as the camera drops
 * to 195 ms after every download; and the sleep that applies the test's
 * settings, or ends the colour image's first boot, is brought forward with
 * `AI dpd` instead of waiting out the timer. A capture sent before that first
 * sleep is refused (`no captures until after the first sleep`), which cost
 * 7 s.
 */
import type { CommandContext } from '../protocol/commandRegistry'
import { commandRegistry } from '../protocol/commandRegistry'
import { keepAwake, DEFAULT_HOLD_MS } from '../session/keepAwake'
import { withCapturePause } from '../session/capturePause'
import { downloadPhoto } from './downloadPhoto'
import { holdFastInterval } from '../protocol/connectionPriority'
import { OP_PARAMETER } from '../../hooks/useDeviceSettings'
import { CAMERA_VARIANT_LABELS, CameraVariant, parseVariant } from '../../utils/cameraVariant'
import { FOCUS_POSITIONS, FocusVerdict, focusVerdict } from '../../utils/deviceCheck/lensSweep'
import { log, logWarn } from '../../utils/logger'

/** The subset of a BLE session the test needs. `createBleSession` satisfies it. */
export interface FocusTestSession {
    execute: <T>(commandConstructor: () => CommandContext<T>, options?: { signal?: AbortSignal }) => Promise<T>
    getOps: (options?: { force?: boolean }) => Promise<string[]>
    waitForSleep: (timeoutMs?: number) => Promise<boolean>
}

/** One photo of the sweep, as it arrived. */
export interface FocusPhoto {
    /** The lens code it was taken at, as sent with `AI vcm`; `FOCUS_POSITIONS` says why each */
    position: number
    uri: string
    /** From the camera's `txfile` reply; null when that was not seen */
    bytes: number | null
}

export interface FocusTestDeps {
    session: FocusTestSession
    deviceId: string
    /** Boot the other firmware image; true once the device is running `target` */
    switchCamera: (target: 'RP3' | 'HM0360') => Promise<boolean>
    /** What the test is doing now, or null when nothing */
    instruct: (text: string | null) => void
    /** Each photo as soon as it has arrived */
    onPhoto: (photo: FocusPhoto) => void
    /** True once the person has stopped the test or left the screen */
    cancelled: () => boolean
}

export interface FocusTestReport {
    /** Every photo that arrived, in lens order */
    photos: FocusPhoto[]
    /** The verdict once every photo is in; null when the test ended early */
    verdict: FocusVerdict | null
    /** Why the test ended early, in the person's words; null when it finished */
    stopped: string | null
    /** What could not be put back, in the person's words; null when everything was */
    notPutBack: string | null
}

/** The device's sleep timer for the test, the same 3 s as the Device Check's */
export const FOCUS_KEEP_AWAKE_MS = DEFAULT_HOLD_MS
/** Photos taken before the sweep, so the colour camera's exposure has settled, as the Device Check does */
const WARM_UPS = 3
const CAPTURE_INTERVAL_MS = 500
const SLEEP_WAIT_MS = FOCUS_KEEP_AWAKE_MS + 5000

export const NO_COLOUR_CAMERA = 'This unit has no colour camera: both of its camera images are for the black & white camera.'

/** Where the colour camera is, from `AI slots`, before anything is written. */
export type ColourCameraPlan =
    | { action: 'run' }
    | { action: 'switch'; otherLabelled: boolean }
    | { action: 'none' }

/**
 * Run on the image that is running when it is the colour one, or when it is
 * unlabelled (the first `AI vcm` then says whether it has a lens); switch when
 * the black & white one is running and the other slot may hold the colour
 * image; stop when both slots hold the black & white image.
 */
export const colourCameraPlan = (slots: { activeSlot: number; running: string; slotA: string; slotB: string }): ColourCameraPlan => {
    const running = parseVariant(slots.running)
    if (running !== 'HM0360') return { action: 'run' }
    const other = parseVariant(slots.activeSlot === 0 ? slots.slotB : slots.slotA)
    if (other === 'HM0360') return { action: 'none' }
    return { action: 'switch', otherLabelled: other === 'RP3' }
}

/** Ends the test with a message for the person. */
class Stop extends Error {}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** A failure in the person's words. */
const explain = (e: unknown): string => {
    const message = messageOf(e)
    if (e instanceof Stop) return message
    if (/Unrecogni[sz]ed/i.test(message)) return 'This camera image cannot move the focus lens: it is not the colour camera, or its firmware is too old.'
    const lens = /VCM (?:write failed|not detected).*/i.exec(message)
    if (lens) return `The focus lens did not answer (${lens[0].trim()}). Its driver or cable may be faulty.`
    if (/DISCONNECTED/i.test(message)) return 'The camera disconnected.'
    if (message === 'TIMEOUT') return 'The camera did not answer in time.'
    return message
}

/**
 * Run the test. Resolves once every photo is in, or the test stopped, and the
 * device has been put back as it was.
 */
export const runFocusTest = async (deps: FocusTestDeps): Promise<FocusTestReport> => {
    const { session, deviceId } = deps
    const photos: FocusPhoto[] = []
    const report: FocusTestReport = { photos, verdict: null, stopped: null, notPutBack: null }
    const stopped = () => new Stop(`Stopped after ${photos.length} of ${FOCUS_POSITIONS.length} photos.`)

    // Read before anything is written, so a unit with no colour camera is told
    // so and left as it was.
    deps.instruct('Checking the cameras')
    let plan: ColourCameraPlan
    let startCamera: CameraVariant
    try {
        const slots = await session.execute(() => commandRegistry.slots())
        plan = colourCameraPlan(slots)
        startCamera = parseVariant(slots.running)
    } catch (e) {
        logWarn('[FocusTest] could not read the cameras:', e)
        report.stopped = explain(e)
        deps.instruct(null)
        return report
    }
    if (plan.action === 'none') {
        report.stopped = NO_COLOUR_CAMERA
        deps.instruct(null)
        return report
    }

    let currentCamera = startCamera
    /** The ops the pre-flight changed, with the values they go back to */
    const changedOps: { index: number; value: string }[] = []
    const notPutBack: string[] = []

    /** Take photos and return the last one's file name on the card. */
    const capture = async (count: number): Promise<string> => {
        const name = await session.execute(() => commandRegistry.capture(count, CAPTURE_INTERVAL_MS))
            .catch((e) => {
                if (messageOf(e) === 'TIMEOUT') throw new Stop('The camera started the photo but did not finish it.')
                throw e
            })
        if (typeof name !== 'string') throw new Stop('The camera took the photo but did not name the file.')
        return name.toUpperCase()
    }

    /**
     * Send the camera to sleep now and wait for its `Sleep`: what the test
     * wrote applies at the wake that follows, and a freshly booted image takes
     * photos only after its first sleep. Firmware without `AI dpd` sleeps on
     * its 3 s timer, so the wait still ends.
     */
    const sleepNow = async () => {
        await session.execute(() => commandRegistry.aidpd())
            .catch((e) => logWarn('[FocusTest] AI dpd failed, waiting for the sleep timer:', e))
        await session.waitForSleep(SLEEP_WAIT_MS)
    }

    const sweep = async () => {
        // The capture path's pre-flight (useCapturePreview): a camera a stopped
        // deployment turned off (op10), or a motion test's no-files bit left in
        // op18, spoils every photo. Each goes back at the end.
        const ops = await session.getOps()
        const wanted: [number, string][] = [[OP_PARAMETER.CAMERA_ENABLED, '1'], [OP_PARAMETER.TEST_MODE_BITS, '0']]
        for (const [index, value] of wanted) {
            const was = ops[index]
            if (was === undefined || was === value) continue
            await session.execute(() => commandRegistry.setop({ index, value }))
            changedOps.push({ index, value: was })
        }
        // Exactly 3 s, as the Device Check holds it: a unit left at a long
        // timer would otherwise hold the camera switch's sleep off.
        await keepAwake.acquire(session, deviceId, FOCUS_KEEP_AWAKE_MS, { exact: true })

        if (deps.cancelled()) throw stopped()
        if (plan.action === 'switch') {
            deps.instruct('Starting the colour camera')
            // Unknown until the switch is confirmed, so a failed one is still undone.
            currentCamera = 'unknown'
            if (!(await deps.switchCamera('RP3'))) {
                throw new Stop(plan.otherLabelled
                    ? 'Could not start the colour camera image.'
                    : 'No colour camera found: the other camera image did not start as the colour camera.')
            }
            currentCamera = 'RP3'
            // The new image refuses photos until its first sleep.
            deps.instruct('Getting the colour camera ready for photos')
            await sleepNow()
        } else {
            // op8 sets the timer of the next wake, and op10 is read at wake, so
            // both apply after a sleep.
            deps.instruct('Applying the test settings: the camera sleeps and wakes')
            await sleepNow()
        }

        if (deps.cancelled()) throw stopped()
        // The first `AI vcm` also tells an image without a lens apart before
        // any photo is taken. The warm-ups let the exposure settle, so the
        // sizes compared below differ by focus rather than by light.
        deps.instruct(`Taking ${WARM_UPS} photos to settle the exposure`)
        await session.execute(() => commandRegistry.vcm(FOCUS_POSITIONS[0]))
        await capture(WARM_UPS)

        for (const [i, position] of FOCUS_POSITIONS.entries()) {
            if (deps.cancelled()) throw stopped()
            const which = `${i + 1} of ${FOCUS_POSITIONS.length}`
            deps.instruct(`Lens at ${position}: taking photo ${which}`)
            await session.execute(() => commandRegistry.vcm(position))
            const file = await capture(1)
            if (deps.cancelled()) throw stopped()
            deps.instruct(`Lens at ${position}: downloading photo ${which}`)
            const { uri, bytes } = await downloadPhoto(session, deviceId, file)
            const photo: FocusPhoto = { position, uri, bytes }
            photos.push(photo)
            deps.onPhoto(photo)
        }
        report.verdict = focusVerdict(photos)
        log(`[FocusTest] ${photos.map(p => `${p.position}=${p.bytes}`).join(' ')}: ${report.verdict.status}`)
    }

    const endFastLink = holdFastInterval(deviceId)
    try {
        // Motion detection and time-lapse off for the sweep, so the camera's
        // own burst cannot take a photo's place, and back on after it, a stop
        // or a failure included (#684). The sleep or camera switch below is
        // the one that leaves the detector off.
        await withCapturePause(session, deviceId, sweep)
    } catch (e) {
        if (!(e instanceof Stop)) logWarn('[FocusTest] stopped:', e)
        report.stopped = explain(e)
    } finally {
        deps.instruct('Putting the camera back as it was')
        if (startCamera !== 'unknown' && currentCamera !== startCamera) {
            const back = await deps.switchCamera(startCamera).catch((e) => {
                logWarn('[FocusTest] could not switch back:', e)
                return false
            })
            if (!back) notPutBack.push(`the ${CAMERA_VARIANT_LABELS[startCamera].toLowerCase()} camera`)
        }
        for (const { index, value } of changedOps) {
            await session.execute(() => commandRegistry.setop({ index, value }))
                .catch((e) => {
                    logWarn(`[FocusTest] could not restore op${index}:`, e)
                    notPutBack.push(`op${index}`)
                })
        }
        // Its own restore failure stays owed and is paid on the next hold.
        await keepAwake.release(session, deviceId).catch((e) => logWarn('[FocusTest] could not restore op8:', e))
        endFastLink()
        deps.instruct(null)
    }
    if (notPutBack.length > 0) report.notPutBack = `Could not put back ${notPutBack.join(' and ')}.`
    return report
}
