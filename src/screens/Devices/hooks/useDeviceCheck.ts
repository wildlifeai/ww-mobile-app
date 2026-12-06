import { useCallback, useEffect, useRef, useState } from 'react'

import { ExtendedPeripheral } from '../../../redux/slices/devicesSlice'
import { createBleSession } from '../../../ble/session/createBleSession'
import { commandRegistry } from '../../../ble/protocol/commandRegistry'
import { useBleActions } from '../../../providers/BleEngineProvider'
import { useBleSession } from '../../../hooks/useBleSession'
import { useCameraSwitch } from '../../../hooks/useCameraSwitch'
import { useSelfTestAck } from '../../../hooks/useSelfTestAck'
import {
    CHECK_STEPS, CheckPhoto, CheckStepId, CheckStepState, DeviceCheckReport, overallVerdict, runDeviceCheck,
} from '../../../ble/workflows/deviceCheck'
import { LensVerdict } from '../../../utils/deviceCheck/lensSweep'
import { CheckReference, loadReference, saveReference } from '../../../utils/deviceCheck/reference'
import { logError, logWarn } from '../../../utils/logger'

type Steps = Record<CheckStepId, CheckStepState>

/**
 * A question for the operator, and the photos to show beside it. With a
 * `button`, a prompt to tap that one button instead of answering yes or no.
 */
export interface CheckQuestion {
    text: string
    photos: CheckPhoto[]
    button?: string
}

const pendingSteps = (): Steps =>
    Object.fromEntries(CHECK_STEPS.map(s => [s.id, { status: 'pending', summary: '' }])) as Steps

/**
 * Screen state for the Device Check. The check itself is `runDeviceCheck`;
 * this hook gives it a session, the camera switch, and a way to ask the
 * operator, keeps what it reports for the screen, and acknowledges self-test
 * bit 12 in the background once the results have shown it (#589).
 *
 * Leaving the screen stops the check at its next step and answers any open
 * question with No. The check still puts the device back on its way out.
 *
 * When the check stopped on "AI processor not responding", `restartCamera`
 * does what the step's advice says (#654): the BLE processor's `reset`, then
 * the disconnect it waits for. The camera advertises again only after its
 * middle button; `connect` then calls the same `connectDevice` as the
 * Engineer Console's Connect, which writes nothing to the camera.
 */
export const useDeviceCheck = ({ device }: { device: ExtendedPeripheral | undefined }) => {
    const [steps, setSteps] = useState<Steps>(pendingSteps)
    const [running, setRunning] = useState(false)
    const [finished, setFinished] = useState(false)
    const [instruction, setInstruction] = useState<string | null>(null)
    const [question, setQuestion] = useState<CheckQuestion | null>(null)
    const [notice, setNotice] = useState<string | null>(null)
    const [photos, setPhotos] = useState<Partial<Record<CheckPhoto, string>>>({})
    const [lens, setLens] = useState<{ verdict: LensVerdict; movesFreely: boolean } | null>(null)
    const [reference, setReference] = useState<CheckReference | null>(null)
    const [cameraStage, setCameraStage] = useState('')
    const [report, setReport] = useState<DeviceCheckReport | null>(null)
    // Restart camera (#654): offered until it has been sent, once per run
    const [restart, setRestart] = useState<'idle' | 'sending' | 'sent'>('idle')
    const [connecting, setConnecting] = useState(false)

    const mountedRef = useRef(true)
    const cancelledRef = useRef(false)
    const answerRef = useRef<((yes: boolean) => void) | null>(null)

    useEffect(() => {
        mountedRef.current = true
        return () => {
            mountedRef.current = false
            cancelledRef.current = true
            answerRef.current?.(false)
        }
    }, [])

    useEffect(() => {
        loadReference()
            .then(r => { if (mountedRef.current) setReference(r) })
            .catch(e => logWarn('[DeviceCheck] could not read the lens reference:', e))
    }, [])

    const cameraSwitch = useCameraSwitch({
        device,
        onStage: (stage) => { if (mountedRef.current) setCameraStage(stage) },
    })
    // The check runs for minutes; it calls the latest switch, not the one it started with.
    const switchRef = useRef(cameraSwitch.switchTo)
    useEffect(() => {
        switchRef.current = cameraSwitch.switchTo
    }, [cameraSwitch.switchTo])

    const ifMounted = <A extends unknown[]>(fn: (...args: A) => void) =>
        (...args: A) => { if (mountedRef.current) fn(...args) }

    const start = useCallback(async () => {
        if (!device?.connected || running) return
        cancelledRef.current = false
        setSteps(pendingSteps())
        setPhotos({})
        setLens(null)
        setNotice(null)
        setReport(null)
        setRestart('idle')
        setFinished(false)
        setRunning(true)
        try {
            const result = await runDeviceCheck({
                session: createBleSession(device),
                deviceId: device.id,
                referencePeak: reference?.lensPeak ?? null,
                switchCamera: (target) => switchRef.current(target),
                ask: (text, photosToShow = []) => new Promise<boolean>(resolve => {
                    if (cancelledRef.current) return resolve(false)
                    answerRef.current = (yes) => {
                        answerRef.current = null
                        if (mountedRef.current) setQuestion(null)
                        resolve(yes)
                    }
                    if (mountedRef.current) setQuestion({ text, photos: photosToShow })
                }),
                waitForTap: (text, button, ms) => new Promise<boolean>(resolve => {
                    if (cancelledRef.current) return resolve(false)
                    const done = (tapped: boolean) => {
                        clearTimeout(timer)
                        answerRef.current = null
                        if (mountedRef.current) setQuestion(null)
                        resolve(tapped)
                    }
                    const timer = setTimeout(() => done(false), ms)
                    answerRef.current = done
                    if (mountedRef.current) setQuestion({ text, photos: [], button })
                }),
                notify: ifMounted(setNotice),
                instruct: ifMounted(setInstruction),
                onStep: ifMounted((id: CheckStepId, state: CheckStepState) => setSteps(prev => ({ ...prev, [id]: state }))),
                onPhoto: ifMounted((photo: CheckPhoto, uri: string) => setPhotos(prev => ({ ...prev, [photo]: uri }))),
                onLens: ifMounted((verdict: LensVerdict, movesFreely: boolean) => setLens({ verdict, movesFreely })),
                cancelled: () => cancelledRef.current,
            })
            if (mountedRef.current) setReport(result)
        } catch (e) {
            logError('[DeviceCheck] the check stopped:', e)
        } finally {
            if (mountedRef.current) {
                setRunning(false)
                setFinished(true)
                setInstruction(null)
                setQuestion(null)
                setNotice(null)
                setCameraStage('')
            }
        }
    }, [device, running, reference])

    // The results are on screen once the check is over: a bit 12 in the first
    // step's self-test is acknowledged then, in the background, so the camera
    // stops reporting it. The step and the verdict stay as shown (#589).
    const ackSession = useBleSession(device)
    useSelfTestAck({
        session: ackSession,
        bits: finished ? report?.selfTestBits ?? null : null,
        bleVersion: report?.bleVersion,
    })

    // Restart camera (#654). The provider's BLE actions: the same
    // `connectDevice` and `disconnectDevice` as the console's Connect and back
    // arrow, without a second copy of useBle and its start-up effects.
    const { connectDevice, disconnectDevice } = useBleActions()

    const restartCamera = useCallback(async () => {
        if (!device?.connected || restart !== 'idle') return
        setRestart('sending')
        // The BLE processor answers `reset` itself, hung AI processor or not,
        // and resets once the link is gone: that cold-boots the AI processor.
        // A lost answer still disconnects; the step's advice says to power
        // cycle if the next run stops the same way.
        await createBleSession(device).execute(() => commandRegistry.reset())
            .catch((e) => logWarn('[DeviceCheck] reset was not answered:', e))
        await disconnectDevice(device)
        if (mountedRef.current) setRestart('sent')
    }, [device, restart, disconnectDevice])

    const connect = useCallback(async () => {
        if (!device || device.connected || connecting) return
        setConnecting(true)
        try {
            await connectDevice(device)
        } catch (e) {
            logWarn('[DeviceCheck] connect failed:', e)
        } finally {
            if (mountedRef.current) setConnecting(false)
        }
    }, [device, connecting, connectDevice])

    const answer = useCallback((yes: boolean) => answerRef.current?.(yes), [])

    const dismissNotice = useCallback(() => setNotice(null), [])

    const stop = useCallback(() => {
        cancelledRef.current = true
        answerRef.current?.(false)
    }, [])

    /** Record this unit's sharpest lens position as the one later units are held to. */
    const saveAsReference = useCallback(async () => {
        const peak = lens?.verdict.peakUp
        if (peak === undefined) return
        const next: CheckReference = {
            lensPeak: peak,
            recordedAt: new Date().toISOString(),
            deviceName: device?.name ?? device?.id ?? 'unknown',
        }
        await saveReference(next)
        if (mountedRef.current) setReference(next)
    }, [lens, device])

    return {
        steps,
        running,
        finished,
        verdict: finished ? overallVerdict(steps) : null,
        instruction,
        question,
        answer,
        notice,
        dismissNotice,
        photos,
        lens,
        reference,
        saveAsReference,
        cameraStage,
        start,
        stop,
        /** The check stopped on "AI processor not responding" and no restart has been sent since */
        offerRestart: finished && !!report?.aiNotAnswering && restart !== 'sent',
        restartCamera,
        restarting: restart === 'sending',
        connect,
        connecting,
    }
}
