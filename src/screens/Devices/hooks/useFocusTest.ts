import { useCallback, useEffect, useRef, useState } from 'react'

import { ExtendedPeripheral } from '../../../redux/slices/devicesSlice'
import { createBleSession } from '../../../ble/session/createBleSession'
import { useCameraSwitch } from '../../../hooks/useCameraSwitch'
import { FocusPhoto, FocusTestReport, runFocusTest } from '../../../ble/workflows/focusTest'
import { logError } from '../../../utils/logger'

/**
 * Screen state for the Focus Test. The test itself is `runFocusTest`; this
 * hook gives it a session and the camera switch, and keeps the photos and the
 * report for the screen.
 *
 * Stop, and leaving the screen, end the test before its next photo, as the
 * Device Check does. The test still puts the device back on its way out.
 */
export const useFocusTest = ({ device }: { device: ExtendedPeripheral | undefined }) => {
    const [running, setRunning] = useState(false)
    const [stopping, setStopping] = useState(false)
    const [instruction, setInstruction] = useState<string | null>(null)
    const [cameraStage, setCameraStage] = useState('')
    const [photos, setPhotos] = useState<FocusPhoto[]>([])
    const [report, setReport] = useState<FocusTestReport | null>(null)

    const mountedRef = useRef(true)
    const cancelledRef = useRef(false)

    useEffect(() => {
        mountedRef.current = true
        return () => {
            mountedRef.current = false
            cancelledRef.current = true
        }
    }, [])

    const cameraSwitch = useCameraSwitch({
        device,
        onStage: (stage) => { if (mountedRef.current) setCameraStage(stage) },
    })
    // The test runs for minutes; it calls the latest switch, not the one it started with.
    const switchRef = useRef(cameraSwitch.switchTo)
    useEffect(() => {
        switchRef.current = cameraSwitch.switchTo
    }, [cameraSwitch.switchTo])

    const start = useCallback(async () => {
        if (!device?.connected || running) return
        cancelledRef.current = false
        setPhotos([])
        setReport(null)
        setStopping(false)
        setRunning(true)
        try {
            const result = await runFocusTest({
                session: createBleSession(device),
                deviceId: device.id,
                switchCamera: (target) => switchRef.current(target),
                instruct: (text) => { if (mountedRef.current) setInstruction(text) },
                onPhoto: (photo) => { if (mountedRef.current) setPhotos(prev => [...prev, photo]) },
                cancelled: () => cancelledRef.current,
            })
            if (mountedRef.current) setReport(result)
        } catch (e) {
            logError('[FocusTest] the test stopped:', e)
            if (mountedRef.current) {
                setReport({ photos: [], verdict: null, stopped: e instanceof Error ? e.message : String(e), notPutBack: null })
            }
        } finally {
            if (mountedRef.current) {
                setRunning(false)
                setStopping(false)
                setInstruction(null)
                setCameraStage('')
            }
        }
    }, [device, running])

    const stop = useCallback(() => {
        cancelledRef.current = true
        setStopping(true)
    }, [])

    return { running, stopping, instruction, cameraStage, photos, report, start, stop }
}
