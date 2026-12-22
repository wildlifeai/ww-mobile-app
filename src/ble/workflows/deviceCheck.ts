/**
 * deviceCheck: the ship check for a finished WW500, run from the app.
 *
 * One pass over everything a manufacturer can prove from outside the case:
 * the cameras' self-test after a restart (first, because a camera that does
 * not answer makes every photo step meaningless, and those steps are skipped
 * then), firmware and both camera images, the clocks, the SD card, the
 * LEDs, the light sensor, motion detection, both cameras' photos, the colour
 * camera's focus lens and both flashes. Each step reports pass, warn or fail and
 * the check carries on, so one run lists every fault on the unit.
 *
 * What only a person can judge is asked, not measured: whether the LEDs lit,
 * whether each flash photo is lit beside its plain one, and whether both
 * cameras show the test card framed alike. The app has no JPEG decoder, so the
 * photos are judged by what the camera reports (file size, and the HM0360's
 * own mean brightness) plus the operator's eye. See `utils/deviceCheck/` for
 * the rules and where their numbers came from.
 *
 * It starts by writing the factory defaults, as Reset to Defaults does but
 * keeping the AI model, the deployment ID and GPS, so no setting left by a
 * deployment or a bench session can change a step. What it changes after that
 * goes back to those defaults, so the unit leaves on them: op8 and op34
 * through their holds (which survive a dropped link), op12 after the LED test,
 * op18 and op11 after the motion step, op9 and op13 after each flash photo,
 * and the camera that was running when the check started. op7 and op11 are 0
 * from the reset; when it could not write them, the check turns them off for
 * its photos and back on at the end (`capturePause`, #684).
 *
 * The fast link is held for the whole check (`holdFastInterval`). The camera
 * asks for its 195 ms interval after every photo download, and the check sends
 * about 100 commands: at that interval each took about 0.55 s, and the white
 * flash photo took 9.4 s to download (WILD-RKDD, 15 December 2026, 2 min 51 s
 * in all).
 */
import type { CommandContext } from '../protocol/commandRegistry'
import { AI_NOT_ANSWERING_MSG, AI_REPLY_BACKSTOP_MS, commandRegistry, CAPTURE_DROPPED_MSG, CAPTURE_FAILED_LINE, isAiNotResponding } from '../protocol/commandRegistry'
import { bleEventBus, BleEvent } from '../protocol/eventBus'
import { awaitAeRegisters } from '../protocol/awaitAeRegisters'
import { selfTestCache } from '../protocol/selfTestCache'
import { keepAwake, DEFAULT_HOLD_MS } from '../session/keepAwake'
import { flashHold, FLASH_MODE_ALWAYS_ON } from '../session/flashHold'
import { mdIntervalHold } from '../session/mdIntervalHold'
import { forgetCapturePause, withCapturePause } from '../session/capturePause'
import { downloadPhoto } from './downloadPhoto'
import { holdFastInterval } from '../protocol/connectionPriority'
import { executeResetToDefaults } from './resetToDefaults'
import { OP_PARAMETER } from '../../hooks/useDeviceSettings'
import { decodeSelfTest, formatSelfTestBits, KNOWN_BITS_MASK, parseSelfTestBits, PROVISIONAL_BIT, SelfTestBit } from '../../utils/deviceSelfTest'
import { CAMERA_VARIANT_LABELS, CameraVariant, parseVariant } from '../../utils/cameraVariant'
import { SWEEP_UP, SWEEP_DOWN, SweepPoint, LensVerdict, lensVerdict, parseDirSizes } from '../../utils/deviceCheck/lensSweep'
import { photoProblem } from '../../utils/deviceCheck/photoStats'
import { log, logWarn } from '../../utils/logger'

export type CheckStepId =
    | 'cameras' | 'identity' | 'health' | 'clock' | 'storage' | 'leds' | 'light'
    | 'motion' | 'colour' | 'white' | 'mono' | 'ir' | 'framing'

export type CheckStatus = 'pending' | 'running' | 'pass' | 'warn' | 'fail' | 'skipped'

/** The photos the check shows: each camera's plain one, and each lit by its flash. */
export type CheckPhoto = 'RP3' | 'WHITE' | 'HM0360' | 'IR'

export interface CheckStepState {
    status: CheckStatus
    /** One line for the operator: the reading on a pass, what is wrong otherwise */
    summary: string
}

/**
 * The steps in the order they run: the name in the results, and what the
 * screen says while the step runs.
 */
export const CHECK_STEPS: { id: CheckStepId; title: string; doing: string }[] = [
    { id: 'cameras', title: 'Cameras connected (self-test after a restart)', doing: 'Checking the cameras are connected' },
    { id: 'identity', title: 'Firmware and camera images', doing: 'Reading the firmware and camera images' },
    { id: 'colour', title: 'Colour camera and focus lens', doing: 'Checking the colour camera and its focus lens' },
    { id: 'white', title: 'White flash', doing: 'Taking a colour photo with the white flash' },
    { id: 'health', title: 'Battery and temperature', doing: 'Reading the battery and temperature' },
    { id: 'clock', title: 'Clocks', doing: 'Reading the clocks' },
    { id: 'storage', title: 'SD card', doing: 'Checking the SD card' },
    { id: 'leds', title: 'LEDs', doing: 'Checking the LEDs' },
    { id: 'light', title: 'Light sensor', doing: 'Checking the light sensor' },
    { id: 'motion', title: 'Motion detection', doing: 'Checking motion detection' },
    { id: 'mono', title: 'Black & white camera', doing: 'Checking the black & white camera' },
    { id: 'ir', title: 'IR flash', doing: 'Taking a black & white photo with the IR flash' },
    { id: 'framing', title: 'Both cameras see the card', doing: 'Comparing the two cameras' },
]

/** The subset of a BLE session the check needs. `createBleSession` satisfies it. */
export interface DeviceCheckSession {
    execute: <T>(commandConstructor: () => CommandContext<T>, options?: { signal?: AbortSignal }) => Promise<T>
    getOps: (options?: { force?: boolean }) => Promise<string[]>
    waitForSleep: (timeoutMs?: number) => Promise<boolean>
    waitForWake: (timeoutMs?: number) => Promise<boolean>
}

export interface DeviceCheckDeps {
    session: DeviceCheckSession
    deviceId: string
    /** Lens position where the reference unit was sharpest, or null when none is recorded */
    referencePeak: number | null
    /** Boot the other firmware image; true once the device is running `target` */
    switchCamera: (target: 'RP3' | 'HM0360') => Promise<boolean>
    /** A yes/no question for the operator, with the photos it is about */
    ask: (question: string, photos?: CheckPhoto[]) => Promise<boolean>
    /** A prompt with one button: true when the operator taps it within `ms`, false otherwise */
    waitForTap: (text: string, button: string, ms: number) => Promise<boolean>
    /** A message the operator dismisses with OK, while the check carries on */
    notify: (text: string) => void
    /** What the operator should do now, or null when nothing */
    instruct: (text: string | null) => void
    onStep: (id: CheckStepId, state: CheckStepState) => void
    /** A photo to show: one from each camera, and each of those lit by its flash */
    onPhoto: (photo: CheckPhoto, uri: string) => void
    /**
     * The lens verdict, and whether the lens moved freely leaving the reference
     * aside, which is when this unit could serve as the reference.
     */
    onLens: (verdict: LensVerdict, movesFreely: boolean) => void
    /** True once the operator has stopped the check */
    cancelled: () => boolean
    /** The pause between the LED colours, so each one can be seen; replaceable in tests */
    pause?: (ms: number) => Promise<void>
}

/** The device's sleep timer for the whole check. The lens position is lost when the AI processor sleeps. */
export const CHECK_KEEP_AWAKE_MS = DEFAULT_HOLD_MS
/** op34 off: no flash on the camera steps, so a dark bench cannot change the sweep's photos */
const FLASH_MODE_OFF = 0
/** op13: 1 lights the white LED, 2 the IR LED */
const FLASH_LED_WHITE = 1
const FLASH_LED_IR = 2
/** The white LED test's length, which `AI flash` also saves as op12 */
const LED_TEST_MS = 500
/** op18 bit 3: the motion burst writes no files */
const TEST_BIT_SKIP_FILE_CREATION = 8

/** BLE die temperature outside this range fails the unit. */
export const TEMP_RANGE_C: [number, number] = [-20, 70]
/** A battery below this warns: charge or replace it before the unit ships (#655). */
export const BATTERY_WARN_PERCENT = 20
/** Each clock must read back within this of the time. */
export const CLOCK_TOLERANCE_MS = 5000
/**
 * The AI processor's clock further off than this did not take the time at all.
 * Closer than this, but past CLOCK_TOLERANCE_MS, the step warns.
 */
export const AI_CLOCK_NOT_SET_MS = 300_000

/** Long enough for three 200 ms flashes, and a gap before the next colour */
const LED_GAP_MS = 1500
/**
 * A step not run because an earlier one heard "AI processor not responding"
 * (#615). That step carries the advice, and the screen offers Restart camera,
 * so the steps after it say no more than this (#654).
 */
const AI_NOT_ANSWERING_SKIP = 'Skipped.'
/**
 * What the step that heard "AI processor not responding" says, in place of
 * AI_NOT_ANSWERING_MSG: the results offer Restart camera above the steps, which
 * does what that message asks for (#654). Other screens keep the message.
 */
export const AI_NOT_ANSWERING_CHECK = 'The AI processor is not answering. Tap Restart camera above.'
/**
 * A `flashb` period the BLE firmware takes as "on until told otherwise"
 * (LEDONFOREVER in ww-hardware), the call it makes itself on connecting: the
 * solid blue LED that says the app is connected.
 */
const LED_ON_FOR_GOOD_MS = 65535
/** How long the operator has to tap while waving, about the length of the burst */
const WAVE_TAP_MS = 5000
/** What the screen says once the camera has seen the operator wave (#655) */
const MOTION_SEEN = 'The camera saw you! You can stop waving now.'
const MOTION_FRAMES = 10
/**
 * How long the burst has to say `About to capture` before it is sent again,
 * and how many times it is sent. Past the BLE processor's own "AI processor not
 * responding", so on a hung AI processor that line ends the step rather than a
 * resend racing it; one resend, as for any AI command the camera dropped
 * without a word (#615).
 */
const BURST_ACK_MS = AI_REPLY_BACKSTOP_MS
const BURST_ATTEMPTS = 2
/** The burst itself: 10 frames at 500 ms plus the light check and the wake, with headroom */
const BURST_DONE_MS = 40000
const MOTION_INTERVAL_MS = 500
/** Photos taken before the sweep, so the colour camera's exposure settles first */
const WARM_UPS = 3
const CAPTURE_INTERVAL_MS = 500
const SLEEP_WAIT_MS = CHECK_KEEP_AWAKE_MS + 5000
/** A capture's register block can follow a wake, a light check and the capture itself */
const AE_WAIT_MS = 40000
const BOOT_SELFTEST_WAIT_MS = 10000
const BOOT_WAKE_WAIT_MS = 15000

/** The two camera bits: the image's main camera, and the HM0360 the colour image uses for motion. */
// eslint-disable-next-line no-bitwise
const CAMERA_BITS = (1 << SelfTestBit.AI_NO_MAIN_CAMERA) | (1 << SelfTestBit.AI_NO_HM0360)
// eslint-disable-next-line no-bitwise
const hasBit = (bits: number, bit: number) => (bits & (1 << bit)) !== 0
// eslint-disable-next-line no-bitwise
const hasCameraFault = (bits: number) => (bits & CAMERA_BITS) !== 0

/**
 * A self-test reading in the operator's words. Bit 8 is whichever camera the
 * running image drives, so it is named from `running`; bit 9 is the HM0360,
 * which the colour image also checks because it detects motion for it. A
 * camera bit or any other error fails; warning bits only warn, and so does a
 * bit the app has no name for, which is reported by its code. Bit 15 only says
 * the reading came before the SD card was mounted, so it is left out: the
 * storage step reads the card itself. A pass is said in words only; the code
 * leads a fault, where it tells the engineer which bits (#655).
 */
export const describeSelfTest = (reading: number, running: CameraVariant): CheckStepState => {
    // eslint-disable-next-line no-bitwise
    const bits = reading & ~PROVISIONAL_BIT
    if (bits === 0) {
        return {
            status: 'pass',
            summary: running === 'HM0360'
                ? 'The black & white camera answered. The colour camera is checked when its image starts.'
                : 'Both cameras answered.',
        }
    }
    const code = formatSelfTestBits(bits)
    const main = running === 'RP3' ? 'the colour camera (RP3)' : running === 'HM0360' ? 'the black & white camera (HM0360)' : 'the main camera'
    const parts: string[] = []
    if (hasBit(bits, SelfTestBit.AI_NO_MAIN_CAMERA)) parts.push(`${main} did not answer`)
    if (running !== 'HM0360' && hasBit(bits, SelfTestBit.AI_NO_HM0360)) parts.push('the HM0360 sensor did not answer')
    // eslint-disable-next-line no-bitwise
    const others = decodeSelfTest(bits & ~CAMERA_BITS)
    parts.push(...others.map(i => i.title))
    // eslint-disable-next-line no-bitwise
    const unknown = bits & ~KNOWN_BITS_MASK
    if (unknown !== 0) parts.push(`unknown self-test code ${formatSelfTestBits(unknown)}`)
    const cameraFault = hasCameraFault(bits)
    const failed = cameraFault || others.some(i => i.severity === 'error')
    return {
        status: failed ? 'fail' : 'warn',
        // The power cycle first: it is what clears an HM0360 that did not
        // start at power-on, the usual cause of bit 9 on the bench (#477),
        // and it costs nothing before the ribbons are checked
        summary: `${code}: ${parts.join(', ')}.${cameraFault ? ' Power cycle the unit and run again. If it fails again, check the camera ribbon cables.' : ''}`,
    }
}

/**
 * What the screen needs once the check is over: for `selftest ack` (#589), the
 * self-test the first step judged, null when it read none, and the BLE
 * firmware version from the second; and whether the check stopped on "AI
 * processor not responding", for the Restart camera button (#654).
 */
export interface DeviceCheckReport {
    selfTestBits: number | null
    bleVersion: string | null
    aiNotAnswering: boolean
}

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e))

const cameraLabel = (camera: CameraVariant) =>
    camera === 'unknown' ? 'an unlabelled image' : `${CAMERA_VARIANT_LABELS[camera]} (${camera})`

/**
 * The check as a whole: `fail` when any step failed, `warn` when any warned,
 * `incomplete` when a step was stopped or skipped, otherwise `pass`.
 */
export const overallVerdict = (states: Partial<Record<CheckStepId, CheckStepState>>): 'pass' | 'warn' | 'fail' | 'incomplete' => {
    const all = CHECK_STEPS.map(s => states[s.id]?.status ?? 'pending')
    if (all.includes('fail')) return 'fail'
    if (all.some(s => s === 'skipped' || s === 'pending' || s === 'running')) return 'incomplete'
    if (all.includes('warn')) return 'warn'
    return 'pass'
}

/** Resolves true when the device sends a line matching `pattern`. Never rejects; call `cancel` to stop listening. */
const listenFor = (deviceId: string, pattern: RegExp) => {
    let settle!: (seen: boolean) => void
    const seen = new Promise<boolean>(resolve => { settle = resolve })
    const onLine = (event: BleEvent & { type: 'TEXT_LINE' }) => {
        if (event.deviceId === deviceId && pattern.test(event.line)) done(true)
    }
    const done = (value: boolean) => {
        bleEventBus.removeListener('textLine', onLine)
        settle(value)
    }
    bleEventBus.on('textLine', onLine)
    return { seen, cancel: () => done(false) }
}

/** A failed step: the message is what the operator reads. */
class StepFailure extends Error {}

/**
 * Run the check. Resolves when every step has a result (or the operator
 * stopped it) and the device has been put back as it was, with the first
 * step's self-test for the screen to acknowledge once it is shown (#589).
 */
export const runDeviceCheck = async (deps: DeviceCheckDeps): Promise<DeviceCheckReport> => {
    const { session, deviceId } = deps
    const pause = deps.pause ?? delay

    const states = new Map<CheckStepId, CheckStepState>()
    const set = (id: CheckStepId, state: CheckStepState) => {
        states.set(id, state)
        deps.onStep(id, state)
    }
    const passed = (id: CheckStepId) => states.get(id)?.status === 'pass' || states.get(id)?.status === 'warn'

    /** Set by the first step: a camera did not answer, so the photo steps would only time out. */
    let cameraFault = false
    /**
     * Set by the first "AI processor not responding" (#615). The AI processor
     * is hung until the camera restarts, so every later step would only meet
     * the same line again.
     */
    let aiNotAnswering = false

    const step = async (id: CheckStepId, body: () => Promise<CheckStepState>, opts: { needsCameras?: boolean } = {}) => {
        if (deps.cancelled()) {
            set(id, { status: 'skipped', summary: 'Stopped before this step' })
            return
        }
        if (aiNotAnswering) {
            set(id, { status: 'skipped', summary: AI_NOT_ANSWERING_SKIP })
            return
        }
        if (opts.needsCameras && cameraFault) {
            set(id, { status: 'skipped', summary: 'Skipped: fix the camera fault in the first step, then run again.' })
            return
        }
        set(id, { status: 'running', summary: '' })
        try {
            set(id, await body())
        } catch (e) {
            logWarn(`[DeviceCheck] ${id} failed:`, e)
            // The motion step words its own failure with the same text, and so
            // does the first step when taking the holds met the line
            const notAnswering = isAiNotResponding(e) || messageOf(e) === AI_NOT_ANSWERING_MSG
            if (notAnswering) aiNotAnswering = true
            set(id, { status: 'fail', summary: notAnswering ? AI_NOT_ANSWERING_CHECK : messageOf(e) })
        } finally {
            deps.instruct(null)
        }
    }

    let startCamera: CameraVariant = 'unknown'
    let currentCamera: CameraVariant = 'unknown'
    const report: DeviceCheckReport = { selfTestBits: null, bleVersion: null, aiNotAnswering: false }
    let photoBytes = new Map<string, number>()
    const photos: Partial<Record<CheckPhoto, string>> = {}

    /**
     * The first sleep after a restart's boot `Wake`, brought forward (#653).
     * Between a cold boot and its first sleep the AI processor refuses `AI
     * capture` and `AI light` (`Error: no captures until after the first
     * sleep.`), and the capture then waited for the camera's own sleep before
     * it was sent again: 8.4 s after the first step's restart and 9.8 s after
     * the switch to the HM0360 (WILD-RKDD, 5 December 2026). `AI dpd` sends it
     * to that sleep at once; the wait is for its `Sleep`, SLEEP_WAIT_MS only a
     * backstop. Firmware without `AI dpd` sleeps on op8, the check's 3 s.
     */
    const firstSleep = async () => {
        await session.execute(() => commandRegistry.aidpd())
            .catch((e) => {
                if (isAiNotResponding(e)) throw e
                logWarn('[DeviceCheck] AI dpd after the boot failed, waiting for the sleep timer:', e)
            })
        await session.waitForSleep(SLEEP_WAIT_MS)
    }

    /**
     * Boot the camera a leg needs, and read the self-test the new image sends
     * as it boots: the camera bits are only real on a cold boot, so this is
     * where a missing sensor shows (see `captureFailureDetail` on Capture
     * Picture). Then its first sleep, before the leg's photos.
     */
    const bootCamera = async (target: 'RP3' | 'HM0360') => {
        if (currentCamera === target) return
        const since = Date.now()
        const switched = currentCamera !== 'unknown'
        // Unknown until the switch is confirmed, so a failed one is still undone at the end.
        currentCamera = 'unknown'
        deps.instruct(`Starting the ${CAMERA_VARIANT_LABELS[target]} camera`)
        if (!(await deps.switchCamera(target))) {
            throw new StepFailure(`Could not start the ${CAMERA_VARIANT_LABELS[target]} camera image.`)
        }
        currentCamera = target
        if (!switched) return
        const boot = await selfTestCache.waitForFresh(deviceId, since, BOOT_SELFTEST_WAIT_MS)
        const reading = boot ? describeSelfTest(boot.bits, target) : null
        if (reading?.status === 'fail') throw new StepFailure(reading.summary)
        deps.instruct(`Getting the ${CAMERA_VARIANT_LABELS[target]} camera ready for photos`)
        await firstSleep()
    }

    /** Take one photo and return its file name on the card. */
    const capture = async (count: number = 1): Promise<string> => {
        const name = await session.execute(() => commandRegistry.capture(count, CAPTURE_INTERVAL_MS))
            .catch((e) => {
                // On the bench (WILD-HSAN, AI firmware of 15 September 2026) the
                // first colour photo after the restart started and never finished.
                if (messageOf(e) === 'TIMEOUT') throw new StepFailure('The camera started the photo but did not finish it.')
                throw e
            })
        if (typeof name !== 'string') throw new StepFailure('The camera took the photo but did not name the file.')
        return name.toUpperCase()
    }

    /**
     * The motion burst, sent again until the camera says it started, as the
     * motion test does. With the detector armed through the setup sleep, a hand
     * in front of the camera wakes it first (`Wake (MD)`), and the burst sent
     * into that wake was never acknowledged: 45 s of nothing on the bench,
     * 6 October 2026. The count in the pattern keeps the camera's own motion
     * capture, which takes op5 pictures, from passing for the burst.
     */
    const runBurst = async () => {
        const started = new RegExp(`About to capture\\s+${MOTION_FRAMES}\\s+images`, 'i')
        const finished = new RegExp(`Captured\\s+${MOTION_FRAMES}\\s+images`, 'i')
        for (let attempt = 1; attempt <= BURST_ATTEMPTS; attempt++) {
            if (deps.cancelled()) throw new StepFailure('Stopped before the motion burst')
            const ack = listenFor(deviceId, started)
            const done = listenFor(deviceId, finished)
            const abort = new AbortController()
            const burst = session.execute(() => commandRegistry.captureBurst(MOTION_FRAMES, MOTION_INTERVAL_MS), { signal: abort.signal })
            // The BLE processor saying the AI processor is not answering ends
            // the step: sending the burst again only met the same line, on
            // WILD-CAAE on 1 December 2026 (#615)
            const hung = new Promise<'hung'>((resolve) => {
                burst.catch((e) => { if (isAiNotResponding(e)) resolve('hung') })
            })
            const acked = await Promise.race([ack.seen, pause(BURST_ACK_MS).then(() => false), hung])
            ack.cancel()
            if (acked === 'hung') {
                done.cancel()
                throw new StepFailure(AI_NOT_ANSWERING_MSG)
            }
            if (acked) {
                // The registry resolves on any `Captured N images`; a capture of
                // the camera's own could end it early, so wait for this count.
                // A burst the camera abandoned says why, and no `Captured` will
                // come, so that stops the step with its words (#476), as does a
                // burst the camera dropped while taking its own photos with no
                // Sleep after to send it again (CAPTURE_DROPPED_MSG, Seeed issue 321).
                const count = await burst.catch((e) => {
                    if (CAPTURE_FAILED_LINE.test(messageOf(e)) || messageOf(e) === CAPTURE_DROPPED_MSG) throw new StepFailure(messageOf(e))
                    return 0
                })
                if (count !== MOTION_FRAMES) await Promise.race([done.seen, pause(BURST_DONE_MS)])
                done.cancel()
                return
            }
            done.cancel()
            abort.abort()
            logWarn(`[DeviceCheck] motion burst not acknowledged (attempt ${attempt} of ${BURST_ATTEMPTS})`)
        }
        throw new StepFailure(`The camera did not start the motion burst after ${BURST_ATTEMPTS} tries.`)
    }

    const readSizes = async () => {
        photoBytes = parseDirSizes(await session.execute(() => commandRegistry.dir()))
    }

    /** Download a photo and show it; resolves with its size, as the camera gave it. */
    const fetchPhoto = async (photo: CheckPhoto, fileName: string): Promise<number> => {
        const name = photo === 'IR' ? 'IR' : photo === 'WHITE' ? 'white flash' : CAMERA_VARIANT_LABELS[photo]
        deps.instruct(`Downloading the ${name} photo`)
        const { uri, bytes } = await downloadPhoto(session, deviceId, fileName)
        photos[photo] = uri
        deps.onPhoto(photo, uri)
        return bytes ?? 0
    }

    /**
     * A photo with one flash LED forced on: op34 always on through the flash
     * hold, op13 the LED, op9 full brightness. The firmware picks these up when
     * it wakes, so the photo follows a sleep; `afterWake` runs first, for what
     * the sleep lost. op13 and op9 are put back, and op34 to off for the rest.
     */
    const flashPhoto = async (led: number, afterWake: () => Promise<void> = async () => undefined): Promise<string> => {
        const ops = await session.getOps()
        const saved = [[OP_PARAMETER.FLASH_LED, ops[OP_PARAMETER.FLASH_LED]], [OP_PARAMETER.LED_BRIGHTNESS, ops[OP_PARAMETER.LED_BRIGHTNESS]]] as const
        try {
            await flashHold.release(session, deviceId)
            await flashHold.acquire(session, deviceId, FLASH_MODE_ALWAYS_ON)
            await session.execute(() => commandRegistry.setop({ index: OP_PARAMETER.FLASH_LED, value: led }))
            await session.execute(() => commandRegistry.setop({ index: OP_PARAMETER.LED_BRIGHTNESS, value: 100 }))
            deps.instruct('Keep the camera and the test card still. Setting up the flash photo.')
            await session.waitForSleep(SLEEP_WAIT_MS)
            await afterWake()
            return await capture()
        } finally {
            for (const [index, value] of saved) {
                if (value === undefined) continue
                await session.execute(() => commandRegistry.setop({ index, value }))
                    .catch((e) => logWarn(`[DeviceCheck] could not restore op${index}:`, e))
            }
            await flashHold.release(session, deviceId)
                .then(() => flashHold.acquire(session, deviceId, FLASH_MODE_OFF))
                .catch((e) => logWarn('[DeviceCheck] could not put the flash hold back to off:', e))
        }
    }

    /** Where the sweep found the colour camera sharpest; the white flash photo is taken there. */
    let sharpestLens: number | null = null

    // Raised for the whole check and put back at the end. Both are written to
    // CONFIG.TXT, which both camera images read, so they hold across the
    // camera switches too.
    let holding = false
    // The sleep timer before the reset: the first sleep still runs on it.
    let firstSleepMs = CHECK_KEEP_AWAKE_MS
    // Why the settings could not all be reset, shown on the firmware step.
    let resetProblem: string | null = null
    // Taking the holds ended on "AI processor not responding": the AI
    // processor is hung until the camera restarts, so the first step fails on
    // that instead of sending `AI slots` into it for the same line (#648).
    let holdsNotAnswering = false
    const endFastLink = holdFastInterval(deviceId)
    try {
        const ops = await session.getOps()
        firstSleepMs = Math.max(CHECK_KEEP_AWAKE_MS, parseInt(ops[OP_PARAMETER.INTERVAL_BEFORE_DPD] ?? '', 10) || 0)
        // Before the holds, so they keep the defaults as the values to go
        // back to. The model, deployment ID and GPS are not settings a step
        // depends on, and the model is a slow transfer to put back.
        deps.instruct('Resetting the settings to factory defaults')
        try {
            // The reset's 0 in op7 and op11 is the unit's setting from here,
            // so a restore an interrupted photo left owed must not put an
            // older value back over it (#684).
            await forgetCapturePause(deviceId)
            await executeResetToDefaults(session, { currentOps: ops, preserveModel: true, skipIdentityReset: true })
        } catch (e) {
            logWarn('[DeviceCheck] could not reset the settings:', e)
            resetProblem = messageOf(e)
        }
        // Exactly 3 s, not at least: the check waits for a sleep several times,
        // and a unit left at 60 s turned every one of those into a timeout.
        await keepAwake.acquire(session, deviceId, CHECK_KEEP_AWAKE_MS, { exact: true })
        await flashHold.acquire(session, deviceId, FLASH_MODE_OFF)
        holding = true
    } catch (e) {
        logWarn('[DeviceCheck] could not take the holds:', e)
        holdsNotAnswering = isAiNotResponding(e)
    }

    const runSteps = async () => {
        await step('cameras', async () => {
            if (holdsNotAnswering) throw new StepFailure(AI_NOT_ANSWERING_MSG)
            const slots = await session.execute(() => commandRegistry.slots())
            startCamera = parseVariant(slots.running)
            currentCamera = startCamera

            // The camera bits are only trustworthy from a cold boot: a sensor
            // missing at power-up was reported on the first wake and clean on
            // every warm wake after it (Capture Picture, 5 September 2026).
            // `AI reset` restarts the AI processor at its next sleep and keeps
            // the Bluetooth link, so its boot self-test is a fresh reading.
            // `AI dpd` brings that sleep forward: a unit at op8 60 s took a
            // minute to restart without it and 5 s with it (7 October 2026).
            // Firmware without it still restarts, on its own timer, so the
            // wait allows for that. Nothing else may be sent while waiting,
            // or the sleep moves away.
            const restartMs = firstSleepMs + 10000
            deps.instruct('Restarting the camera to read its self-test')
            // The BLE processor's clock first (#652): it gives the AI
            // processor its time on every wake once its own is set
            // (ww-hardware aiStateMachine.c, BLE 0.30.64), so the boot below
            // and every wake after it carry the time, and the test photos are
            // dated. Set in the clock step instead, every photo before it was
            // stamped 2024-01-01 (WILD-RKDD, 5 December 2026). The clock step
            // reads it back, so a lost reply is judged there.
            await session.execute(() => commandRegistry.setutc())
                .catch((e) => logWarn('[DeviceCheck] setutc failed, the clock step reads the clock back:', e))
            const since = Date.now()
            await session.execute(() => commandRegistry.aireset())
            await session.execute(() => commandRegistry.aidpd())
                .catch((e) => logWarn('[DeviceCheck] AI dpd failed, waiting for the sleep timer:', e))
            const restarted = (await session.waitForSleep(restartMs)) && (await session.waitForWake(BOOT_WAKE_WAIT_MS))
            const boot = restarted ? await selfTestCache.waitForFresh(deviceId, since, BOOT_SELFTEST_WAIT_MS) : null
            // The `AI dpd` above makes the sleep that restarts the processor;
            // the boot after it still has its first sleep to come (#653).
            if (restarted) await firstSleep()
            if (boot) {
                cameraFault = hasCameraFault(boot.bits)
                report.selfTestBits = boot.bits
                return describeSelfTest(boot.bits, startCamera)
            }
            // No restart seen: the last wake's reading is the best there is.
            const bits = parseSelfTestBits(await session.execute(() => commandRegistry.selftest())) ?? 0
            cameraFault = hasCameraFault(bits)
            report.selfTestBits = bits
            const reading = describeSelfTest(bits, startCamera)
            return reading.status === 'pass'
                ? { status: 'warn', summary: `${reading.summary} The camera did not restart, so a camera unplugged since power-up may not show.` }
                : reading
        })

        await step('identity', async () => {
            const ble = await session.execute(() => commandRegistry.version())
            report.bleVersion = ble
            const ai = await session.execute(() => commandRegistry.aiver())
            const slots = await session.execute(() => commandRegistry.slots())
            if (startCamera === 'unknown') {
                startCamera = parseVariant(slots.running)
                currentCamera = startCamera
            }
            const a = parseVariant(slots.slotA)
            const b = parseVariant(slots.slotB)
            const summary = `BLE ${ble}, AI ${ai}. Running ${cameraLabel(startCamera)}.`

            if (a !== 'unknown' && a === b) {
                return { status: 'fail', summary: `${summary} Both slots hold the ${CAMERA_VARIANT_LABELS[a]} image, so the other camera cannot be tested. Load its image first.` }
            }
            // The reset already enabled the camera and cleared the test bits; a
            // leftover of either fails every photo below.
            if (resetProblem) {
                return { status: 'warn', summary: `${summary} The settings could not all be reset to factory defaults (${resetProblem}), so a leftover setting may change a step.` }
            }
            const ops = await session.getOps()
            const autoSwitch = ops.length > OP_PARAMETER.SLOT_SWITCH && ops[OP_PARAMETER.SLOT_SWITCH] === '1'
            if (autoSwitch) {
                return { status: 'warn', summary: `${summary} Automatic camera switching is on, which can change camera during the check. A unit normally ships with it off.` }
            }
            if (a === 'unknown' || b === 'unknown') {
                return { status: 'warn', summary: `${summary} One slot is not labelled yet; it labels itself when the check boots it.` }
            }
            return { status: 'pass', summary }
        })

        await step('colour', async () => {
            await bootCamera('RP3')
            deps.instruct('Keep the camera and the test card still.')
            await session.execute(() => commandRegistry.vcm(512))
            await capture(WARM_UPS)

            const shots: { position: number; leg: 'up' | 'down'; file: string }[] = []
            for (const [leg, positions] of [['up', SWEEP_UP], ['down', SWEEP_DOWN]] as const) {
                for (const position of positions) {
                    if (deps.cancelled()) throw new StepFailure('Stopped during the lens sweep')
                    deps.instruct(`Keep the camera and the test card still. Lens at ${position} (${shots.length + 1} of ${SWEEP_UP.length + SWEEP_DOWN.length}).`)
                    await session.execute(() => commandRegistry.vcm(position))
                    shots.push({ position, leg, file: await capture() })
                }
            }
            // Straight after the photos, with no op change between: the last
            // photo written leaves the firmware in the photo folder, which is
            // the only folder `AI dir` lists.
            deps.instruct('Reading the photo sizes from the SD card')
            await readSizes()
            if (shots.some(s => !photoBytes.has(s.file))) {
                throw new StepFailure('The camera listed another folder, so the photo sizes could not be read. Run the check again.')
            }
            const points: SweepPoint[] = shots.map(s => ({ position: s.position, leg: s.leg, bytes: photoBytes.get(s.file) ?? 0 }))
            log(`[DeviceCheck] lens sweep ${points.map(p => `${p.leg}${p.position}=${p.bytes}`).join(' ')}`)
            const verdict = lensVerdict(points, deps.referencePeak)
            deps.onLens(verdict, lensVerdict(points, null).status === 'pass')

            // The sweep's sharpest photo is the one to show: no extra capture.
            const best = shots
                .filter(s => s.leg === 'up')
                .reduce((a, b) => ((photoBytes.get(b.file) ?? 0) > (photoBytes.get(a.file) ?? 0) ? b : a))
            const problem = photoProblem(photoBytes.get(best.file) ?? 0)
            if (problem) return { status: 'fail', summary: problem }
            sharpestLens = best.position
            await fetchPhoto('RP3', best.file)
            return { status: verdict.status, summary: verdict.message }
        }, { needsCameras: true })

        // While the colour image still runs. Judged by eye, as the IR flash is.
        await step('white', async () => {
            if (!photos.RP3 || sharpestLens === null) {
                return { status: 'skipped', summary: 'Needs the colour photo first.' }
            }
            const lens = sharpestLens
            deps.instruct('Keep the camera and the test card still. The white LED flashes for each photo.')
            await bootCamera('RP3')
            // The sleep loses the lens position and the exposure, so both are
            // set up again as the colour step did, the warm-ups lit too.
            const file = await flashPhoto(FLASH_LED_WHITE, async () => {
                await session.execute(() => commandRegistry.vcm(lens))
                await capture(WARM_UPS)
            })
            const problem = photoProblem(await fetchPhoto('WHITE', file))
            if (problem) return { status: 'fail', summary: problem }
            const lit = await deps.ask('Is the white flash photo clearly brighter than the colour one beside it?', ['RP3', 'WHITE'])
            return lit
                ? { status: 'pass', summary: 'The white flash lit the photo.' }
                : { status: 'fail', summary: 'The white flash photo is no brighter. Check the white LED and its cable.' }
        }, { needsCameras: true })

        await step('health', async () => {
            const battery = await session.execute(() => commandRegistry.battery()).catch(() => null)
            const temp = await session.execute(() => commandRegistry.temp())
            const reading = `Battery ${battery === null ? 'unknown' : `${battery}%`}, ${temp.toFixed(1)} °C.`
            if (temp < TEMP_RANGE_C[0] || temp > TEMP_RANGE_C[1]) {
                return { status: 'fail', summary: `The BLE chip reads ${temp.toFixed(1)} °C, outside ${TEMP_RANGE_C[0]} to ${TEMP_RANGE_C[1]} °C.` }
            }
            // WILD-RKDD read 1% and passed (5 December 2026). Not a fault of
            // the unit, so a warning, but it should not ship like that (#655).
            if (battery !== null && battery < BATTERY_WARN_PERCENT) {
                return { status: 'warn', summary: `Battery ${battery}%: charge or replace the batteries before shipping.` }
            }
            return { status: 'pass', summary: reading }
        })

        // Both clocks are read back, and nothing is set here (#652). The first
        // step set the BLE processor's clock before the restart, and the BLE
        // processor gives the AI processor its time on every wake, so both
        // should read the time by now. Seeed issues 56 (the AI clock stopped
        // while the camera slept) and 152 (a restart set it to 2024) are
        // closed.
        //
        // No `AI setutc`: the AI processor answered it at once on WILD-RKDD
        // (5 December 2026, BLE 0.30.64), but the BLE processor took that
        // `RTC set to ...` for the reply to its own wake-time setutc, logged
        // "UNHANDLED event UTC Rx in PROCESSING" and went to SLEEP. No line
        // reached the app, which sat out AI_REPLY_BACKSTOP_MS (41.5 s for the
        // step). The reply was the BLE processor's to lose, not an RTC write;
        // it is held for ww-hardware issue 98, an app write with no ending.
        //
        // The step fails the AI clock only when it is far enough off that it
        // never took the time, and warns when it lags.
        await step('clock', async () => {
            const offBy = (ms: number) => ms - Date.now()
            const ble = offBy(Date.parse(await session.execute(() => commandRegistry.getutc())))
            if (isNaN(ble) || Math.abs(ble) > CLOCK_TOLERANCE_MS) {
                return { status: 'fail', summary: 'The BLE clock did not keep the time it was just given.' }
            }
            const ai = offBy(await session.execute(() => commandRegistry.aiGetutc()))
            if (isNaN(ai) || Math.abs(ai) > AI_CLOCK_NOT_SET_MS) {
                return { status: 'fail', summary: "The AI processor's clock did not keep the time it was just given, so photos would carry the wrong time." }
            }
            if (Math.abs(ai) > CLOCK_TOLERANCE_MS) {
                const seconds = (Math.abs(ai) / 1000).toFixed(1)
                return {
                    status: 'warn',
                    summary: ai < 0
                        ? `The AI processor's clock read ${seconds} s behind. It stops while the camera sleeps, a known firmware limit, so photos can be stamped up to 5 minutes early.`
                        : `The AI processor's clock read ${seconds} s ahead of the time it was given.`,
                }
            }
            return { status: 'pass', summary: 'Both clocks set and read back.' }
        })

        await step('storage', async () => {
            const info = await session.execute(() => commandRegistry.aiinfo())
            if (info.error || !info.total) {
                return { status: 'fail', summary: 'The SD card did not answer. Reseat it and power cycle the camera.' }
            }
            const gb = (k: number) => (k / 1048576).toFixed(1)
            return { status: 'pass', summary: `${gb(info.free ?? 0)} GB free of ${gb(info.total)} GB.` }
        })

        await step('leds', async () => {
            deps.instruct('Watch the camera: its small LED flashes red, green and blue, then the white LED lights.')
            for (const colour of ['r', 'g', 'b'] as const) {
                await session.execute(() => commandRegistry.boardLed(colour, 3, 200))
                await pause(LED_GAP_MS)
            }
            // The flashes leave the blue LED off; it says the app is connected.
            await session.execute(() => commandRegistry.boardLed('b', 1, LED_ON_FOR_GOOD_MS))
                .catch((e) => logWarn('[DeviceCheck] could not turn the blue LED back on:', e))
            // `AI flash` answers with nothing; the command resolves on the
            // Sleep after it, and a timeout still means it was sent. It also
            // saves its length as op12, so the unit's own value goes back.
            const flashMs = (await session.getOps())[OP_PARAMETER.FLASH_DURATION]
            try {
                await session.execute(() => commandRegistry.aiflash(50, LED_TEST_MS))
                    .catch((e) => { if (messageOf(e) !== 'TIMEOUT') throw e })
            } finally {
                if (flashMs !== undefined && flashMs !== String(LED_TEST_MS)) {
                    await session.execute(() => commandRegistry.setop({ index: OP_PARAMETER.FLASH_DURATION, value: flashMs }))
                        .catch((e) => logWarn('[DeviceCheck] could not restore op12:', e))
                }
            }
            deps.instruct(null)

            const board = await deps.ask('Did the small LED flash red, then green, then blue?')
            const white = await deps.ask('Did the white LED light up?')
            if (board && white) return { status: 'pass', summary: 'All four LEDs lit.' }
            const missing = [board ? null : 'the red, green and blue LED', white ? null : 'the white LED'].filter(Boolean)
            return { status: 'fail', summary: `Not seen: ${missing.join(' and ')}.` }
        })

        await step('light', async () => {
            const wait = awaitAeRegisters(deviceId, AE_WAIT_MS)
            try {
                await session.execute(() => commandRegistry.light())
                    .catch(async (e) => {
                        // Sent as the processor fell asleep, `AI light` was lost,
                        // reply and reading both (bench, 7 October 2026). The
                        // registry never retries it, so the step does, once.
                        if (messageOf(e) !== 'TIMEOUT') throw e
                        await session.execute(() => commandRegistry.light())
                    })
            } catch (e) {
                wait.cancel()
                throw e
            }
            const ae = await wait.promise
            if (!ae) return { status: 'fail', summary: 'No light reading came back. Is the HM0360 sensor connected?' }
            return { status: 'pass', summary: `Mean brightness ${ae.aeMean}, gain ${ae.analogGain}.` }
        }, { needsCameras: true })

        // The operator taps while waving, within the burst. Without a tap the
        // frames say nothing about the detector (nobody waved: no motion in 10
        // frames on WILD-DJUU, 7 October 2026), so the step is not judged.
        await step('motion', async () => {
            const blocks: number[] = []
            // Set from the line listener when the burst starts.
            const tap: { tapped: Promise<boolean> | null } = { tapped: null }
            // The operator stops waving as soon as the camera has seen them
            // and their tap is in, whichever comes last: the first grid with a
            // block after the tap, or the tap after such a grid (#655). The
            // burst ran on for 3 s after the first motion on WILD-RKDD
            // (5 December 2026), and the step still ends with it.
            let tapIn = false
            let told = false
            const tell = (text: string) => {
                if (told) return
                told = true
                deps.notify(text)
            }
            const tellIfSeen = () => {
                if (tapIn && blocks.some(n => n > 0)) tell(MOTION_SEEN)
            }
            const onLine = (event: BleEvent & { type: 'TEXT_LINE' }) => {
                if (event.deviceId !== deviceId) return
                if (!tap.tapped && new RegExp(`About to capture\\s+${MOTION_FRAMES}\\s+images`, 'i').test(event.line)) {
                    // What the screen says once the tap is in.
                    deps.instruct('Keep waving until this screen says the camera saw you.')
                    tap.tapped = deps.waitForTap('Wave your hand in front of the camera now, and tap while you wave.', "I'm waving", WAVE_TAP_MS)
                    tap.tapped.then((tapped) => {
                        tapIn = tapped
                        tellIfSeen()
                    })
                }
                const m = /HM0360 motion in (\d+) blocks/i.exec(event.line)
                if (m) {
                    blocks.push(parseInt(m[1], 10))
                    tellIfSeen()
                }
            }
            try {
                await session.execute(() => commandRegistry.setop({ index: OP_PARAMETER.TEST_MODE_BITS, value: TEST_BIT_SKIP_FILE_CREATION }))
                // The detector takes its rate from op11 on the way to sleep,
                // so the burst only sees fresh grids after a sleep at this rate.
                await mdIntervalHold.acquire(session, deviceId, MOTION_INTERVAL_MS)
                deps.instruct('Keep still for a moment. You will be asked to wave.')
                await session.waitForSleep(SLEEP_WAIT_MS)
                bleEventBus.on('textLine', onLine)
                await runBurst()
                // Not told yet, the operator is still waving: tell them to
                // stop now the burst is over. The rest of the check does not
                // wait for their OK.
                if (await (tap.tapped ?? Promise.resolve(false))) {
                    tell(blocks.some(n => n > 0) ? MOTION_SEEN : 'You can stop waving now.')
                }
            } finally {
                bleEventBus.removeListener('textLine', onLine)
                // Cleared at the start, so 0 is the value to go back to, and
                // the photos after this need it: with bit 3 set none is saved.
                await session.execute(() => commandRegistry.setop({ index: OP_PARAMETER.TEST_MODE_BITS, value: 0 }))
                    .catch((e) => logWarn('[DeviceCheck] could not clear op18:', e))
                await mdIntervalHold.release(session, deviceId)
                    .then(() => mdIntervalHold.restorePending(session, deviceId))
                    .catch((e) => logWarn('[DeviceCheck] could not restore op11:', e))
            }
            if (!(await (tap.tapped ?? Promise.resolve(false)))) {
                return { status: 'skipped', summary: 'Not checked: nobody tapped to say they were waving. Run the check again to test motion.' }
            }
            // The first frame after a wake has nothing to compare with and always reads 0.
            const most = blocks.length > 0 ? Math.max(...blocks) : 0
            if (blocks.length === 0) return { status: 'fail', summary: 'The camera sent no motion readings. Is the HM0360 sensor connected?' }
            if (most === 0) return { status: 'fail', summary: `No motion in ${blocks.length} frames. Wave closer to the camera and run again.` }
            return { status: 'pass', summary: `Motion seen, up to ${most} blocks in a frame.` }
        }, { needsCameras: true })

        await step('mono', async () => {
            await bootCamera('HM0360')
            deps.instruct('Keep the camera and the test card still.')
            await capture(2)
            const wait = awaitAeRegisters(deviceId, AE_WAIT_MS)
            let file: string
            try {
                file = await capture()
            } catch (e) {
                wait.cancel()
                throw e
            }
            const ae = await wait.promise
            const mean = ae ? parseInt(ae.aeMean, 10) : null
            const problem = photoProblem(await fetchPhoto('HM0360', file), mean)
            if (problem) return { status: 'fail', summary: problem }
            return { status: 'pass', summary: `Photo taken, mean brightness ${mean ?? 'not reported'}.` }
        }, { needsCameras: true })

        // Judged by eye beside the plain photo. The HM0360's own mean is no
        // measure of the flash: on the bench the IR shot read 72 against 78
        // without, because its auto exposure had already turned the gain down,
        // while the same frame reported motion in 29 blocks, the flash lighting
        // the scene (6 October 2026).
        await step('ir', async () => {
            if (!passed('mono') || !photos.HM0360) {
                return { status: 'skipped', summary: 'Needs the black & white photo first.' }
            }
            deps.instruct('Keep the camera and the test card still. The IR LED is hard to see when it flashes.')
            const file = await flashPhoto(FLASH_LED_IR)
            const problem = photoProblem(await fetchPhoto('IR', file))
            if (problem) return { status: 'fail', summary: problem }
            const lit = await deps.ask('Is the IR photo clearly brighter than the black & white one beside it?', ['HM0360', 'IR'])
            return lit
                ? { status: 'pass', summary: 'The IR flash lit the photo.' }
                : { status: 'fail', summary: 'The IR photo is no brighter. Check the IR LED and its cable.' }
        }, { needsCameras: true })

        await step('framing', async () => {
            if (!photos.RP3 || !photos.HM0360) {
                return { status: 'skipped', summary: 'Needs a photo from each camera.' }
            }
            const alike = await deps.ask('Do both photos show the test card, centred alike?', ['RP3', 'HM0360'])
            return alike
                ? { status: 'pass', summary: 'Both cameras see the card alike.' }
                : { status: 'fail', summary: 'The cameras do not see the card alike. Check that both modules sit square in the case.' }
        }, { needsCameras: true })
    }

    try {
        // Motion detection and time-lapse off for every photo and the motion
        // burst, and back as they were after the last step (#684). The reset
        // has normally set both to 0 already, and then nothing is written.
        // The motion step raises op11 for its own burst inside this. Not
        // tried on an AI processor that is not answering, where the read
        // would only wait for the same line again.
        await (holdsNotAnswering ? runSteps() : withCapturePause(session, deviceId, runSteps))
    } finally {
        deps.instruct(null)
        if (startCamera !== 'unknown' && currentCamera !== startCamera) {
            deps.instruct(`Putting the ${CAMERA_VARIANT_LABELS[startCamera]} camera back`)
            await deps.switchCamera(startCamera).catch((e) => logWarn('[DeviceCheck] could not switch back:', e))
            deps.instruct(null)
        }
        if (holding) {
            await flashHold.release(session, deviceId).catch((e) => logWarn('[DeviceCheck] could not restore op34:', e))
            await keepAwake.release(session, deviceId).catch((e) => logWarn('[DeviceCheck] could not restore op8:', e))
        }
        endFastLink()
    }
    report.aiNotAnswering = aiNotAnswering
    return report
}
