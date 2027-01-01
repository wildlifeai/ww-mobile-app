import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake'

import { ExtendedPeripheral } from '../../../redux/slices/devicesSlice'
import { classifyHimax } from '../../../utils/himaxFirmwareState'
import { isDfuBootloader } from '../../../utils/helpers'
import { log } from '../../../utils/logger'
import { softwarePlan, SoftwareStatuses, SoftwareStep } from '../../../utils/softwareUpdate'
import { PairProgress, useFirmwareUpdate } from './useFirmwareUpdate'

/** How long an AI step waits for the camera to reconnect and be read after the Bluetooth update */
const CAMERA_BACK_MS = 90000

const KEEP_AWAKE_TAG = 'software-update'

const NO_ANSWER = 'The camera did not answer. Wake it, then try again.'

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** How far an AI update is, in stages: a send and an install per image */
const stagesDone = (pair: PairProgress) => (pair.onCard + pair.done) / (2 * pair.total)

/**
 * The check before the update: reading the camera, read, or why it was not.
 * `no_answer` is a connected camera that did not give both versions in time,
 * so neither "up to date" nor an update can be said of it.
 */
export type SoftwareCheck = 'checking' | 'read' | 'disconnected' | 'no_answer'

export type SoftwareUpdateState = 'idle' | 'running' | 'complete' | 'failed'

/**
 * Update software (#529): the steps of `softwarePlan` run one after the other
 * on the two update hooks, the Bluetooth one and the AI one, and read as one
 * update with one bar. The AI update sends both images to the card before it
 * installs either, so with both processors behind its first step sends both
 * and installs image 1, and its last installs image 2 from the card.
 *
 * The plan comes from the hooks' own pre-flight readings: `battery`, `ver`,
 * `AI ver` and `AI slots`, once each. A retry
 * reads the camera again first: what the last run left decides what is left.
 */
export function useSoftwareUpdate({ device }: { device: ExtendedPeripheral | undefined }) {
    const ble = useFirmwareUpdate({ target: 'ble', device, forSoftwareUpdate: true })
    const ai = useFirmwareUpdate({ target: 'himax', device, forSoftwareUpdate: true })

    const [state, setState] = useState<SoftwareUpdateState>('idle')
    const [steps, setSteps] = useState<SoftwareStep[]>([])
    const [stepIndex, setStepIndex] = useState(-1)
    const [errorMsg, setErrorMsg] = useState<string | null>(null)

    // Each AI image is newest-first per camera in the catalogue
    const latest = useMemo(() => ({
        RP3: ai.availableDbFirmwares.find(fw => fw.cameraVariant === 'RP3') ?? null,
        HM0360: ai.availableDbFirmwares.find(fw => fw.cameraVariant === 'HM0360') ?? null,
    }), [ai.availableDbFirmwares])

    const isPreflightDone = ble.isPreflightDone && ai.isPreflightDone

    // The two processors as Start Monitoring judges them (useFirmwareStatus)
    const statuses = useMemo((): SoftwareStatuses => {
        const himax = classifyHimax({
            current: ai.previousVersion,
            slots: ai.cameraSlots ?? null,
            record: ai.updateRecord ?? null,
            latest,
        })
        return {
            ble: {
                currentVersion: ble.previousVersion,
                latestVersion: ble.latestFirmware?.version ?? null,
                isOutdated: !!ble.latestFirmware?.version && ble.previousVersion !== ble.latestFirmware.version,
            },
            himax: {
                currentVersion: ai.previousVersion,
                latestVersion: latest.HM0360?.version ?? latest.RP3?.version ?? null,
                isOutdated: himax.state === 'outdated' || himax.state === 'unfinished',
                missingVariant: himax.state === 'missing_variant' ? himax.missingVariant : null,
                unfinished: himax.state === 'unfinished' ? { endVariant: himax.endVariant, done: himax.done, total: himax.total } : null,
                variants: latest,
            },
        }
    }, [ble.previousVersion, ble.latestFirmware, ai.previousVersion, ai.cameraSlots, ai.updateRecord, latest])

    // A camera in its bootloader is never connected and answers no query
    const isDfu = isDfuBootloader(device?.name)
    // Half an update is known from this phone's record, with the AI processor
    // silent: across Seeed PR #284 that is the state it leaves (#527)
    const isRead = isPreflightDone && (isDfu
        || (!!statuses.ble.currentVersion && (!!statuses.himax.currentVersion || !!statuses.himax.unfinished)))
    const check: SoftwareCheck = !device?.connected && !isDfu ? 'disconnected'
        : !isPreflightDone ? 'checking'
            : isRead ? 'read' : 'no_answer'

    const plan = useMemo(() => (isRead ? softwarePlan(statuses) : []), [isRead, statuses])
    // The plan as of the latest render, for a run that starts after a fresh read
    const planNow = useRef(plan)
    const isReadNow = useRef(isRead)
    // The async run reads the hooks as they are now, not as they were when it began
    const now = useRef({ ble, ai, device, latest })
    // Set once each render has committed, never during it: React may replay or
    // drop a render, and the run must not see one that never reached the screen
    useLayoutEffect(() => {
        planNow.current = plan
        isReadNow.current = isRead
        now.current = { ble, ai, device, latest }
    })
    const unmounted = useRef(false)
    useEffect(() => () => { unmounted.current = true }, [])

    // The screen stays on while the camera is read and for the whole update.
    // With it off the phone pauses the app's timers, the heartbeat among them,
    // and the camera drops the link after 60 s: on 1 January 2027 a check left
    // alone for five minutes was found disconnected and still "checking"
    const keepAwake = state === 'running' || (state === 'idle' && check === 'checking')
    useEffect(() => {
        if (!keepAwake) return
        activateKeepAwakeAsync(KEEP_AWAKE_TAG).catch(() => { /* best effort */ })
        return () => {
            Promise.resolve().then(() => deactivateKeepAwake(KEEP_AWAKE_TAG)).catch(() => { /* best effort */ })
        }
    }, [keepAwake])

    const waitFor = async (ready: () => boolean, timeoutMs: number) => {
        const end = Date.now() + timeoutMs
        while (!ready()) {
            if (unmounted.current || Date.now() > end) return false
            await sleep(250)
        }
        return true
    }

    const runSteps = async (toRun: SoftwareStep[]) => {
        for (let i = 0; i < toRun.length; i++) {
            const step = toRun[i]
            setStepIndex(i)
            log(`[Software Update] Step ${i + 1} of ${toRun.length}: ${step}`)
            // The Bluetooth update reconnects at its end, and the AI hook
            // reads the camera again once it is back
            const back = await waitFor(() => !!now.current.device?.connected
                && (step === 'ble' || now.current.ai.isPreflightDone), CAMERA_BACK_MS)
            if (unmounted.current) return
            if (!back) {
                setErrorMsg('The camera did not come back. Wake it, then try again.')
                setState('failed')
                return
            }
            const finished = step === 'ble'
                ? await now.current.ble.startUpdate()
                : await now.current.ai.startUpdate({ himaxSource: 'download', stopAfterFirstImage: step === 'ai_first_image' })
            if (unmounted.current) return
            if (!finished) {
                const hook = step === 'ble' ? now.current.ble : now.current.ai
                setErrorMsg(hook.errorMsg)
                setState('failed')
                return
            }
        }
        setState('complete')
    }

    /** Reads the camera again, after a check it did not answer */
    const checkAgain = () => {
        ble.rerunPreflight()
        ai.rerunPreflight()
    }

    const start = useCallback(async () => {
        setErrorMsg(null)
        if (state !== 'idle') {
            // What the last run left decides what is left (#529: tap again, it picks up)
            now.current.ble.rerunPreflight()
            now.current.ai.rerunPreflight()
            setState('running')
            await sleep(0)
            const read = await waitFor(() => now.current.ble.isPreflightDone && now.current.ai.isPreflightDone, CAMERA_BACK_MS)
            if (unmounted.current) return
            if (!read || !isReadNow.current) {
                setErrorMsg(NO_ANSWER)
                setState('failed')
                return
            }
        }
        // The plan from this render's readings, or the fresh ones after a retry
        const toRun = planNow.current
        setSteps(toRun)
        setState('running')
        if (toRun.length === 0) {
            setState('complete')
            return
        }
        await runSteps(toRun)
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [state])

    // ── One bar ────────────────────────────────────────────────────
    // Each step an equal share. The AI update's own bar has a stage per send
    // and per install (send 1, send 2, install 1, install 2), and an AI
    // step's share runs from the stage it starts at, read off the pair
    // progress the first time the run reports it, to the one it stops after:
    // the first step stops after install 1, every stage but the last.
    const step = stepIndex >= 0 ? steps[stepIndex] : undefined
    const aiStart = useRef<number | null>(null)
    useEffect(() => { aiStart.current = null }, [stepIndex])
    useEffect(() => {
        if (step && step !== 'ble' && ai.isUpdating && ai.pairProgress && aiStart.current === null) {
            aiStart.current = stagesDone(ai.pairProgress)
        }
    }, [step, ai.isUpdating, ai.pairProgress])

    let fraction = 0
    if (step === 'ble') {
        fraction = ble.progress
    } else if (step && ai.pairProgress) {
        const stages = 2 * ai.pairProgress.total
        const lo = aiStart.current ?? stagesDone(ai.pairProgress)
        const hi = step === 'ai_first_image' ? (stages - 1) / stages : 1
        fraction = hi > lo ? (ai.progress - lo) / (hi - lo) : 0
    }
    fraction = Math.min(1, Math.max(0, fraction))
    const progress = state === 'complete' ? 1
        : steps.length > 0 && stepIndex >= 0 ? (stepIndex + fraction) / steps.length : 0

    const current = step === 'ble' ? ble : ai
    const batteryLevel = ble.batteryLevel ?? ai.batteryLevel

    return {
        check,
        checkAgain,
        plan,
        state,
        progress,
        // What the running update shows today, under the one bar
        target: step === 'ble' ? 'ble' as const : 'himax' as const,
        phase: current.phase,
        pairProgress: step && step !== 'ble' ? ai.pairProgress : null,
        logs: step ? current.progressLogs : [],
        transfer: step && step !== 'ble' ? ai.fileTransferProgress : null,
        errorMsg,
        batteryLevel,
        isBatteryLow: batteryLevel !== null && batteryLevel < 30,
        start,
    }
}
