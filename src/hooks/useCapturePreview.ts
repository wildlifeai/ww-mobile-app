import { useState, useEffect, useRef, useCallback } from 'react'
import { Alert } from 'react-native'

import { imageReassemblerEmitter } from '../ble/emitters'
import { bleEventBus, BleEvent } from '../ble/protocol/eventBus'
import { ExtendedPeripheral } from '../redux/slices/devicesSlice'
import { createBleSession } from '../ble/session/createBleSession'
import { commandRegistry, CAPTURE_FAILED_LINE } from '../ble/protocol/commandRegistry'
import { keepAwake } from '../ble/session/keepAwake'
import { withCapturePause } from '../ble/session/capturePause'
import { sleepState } from '../ble/protocol/sleepState'
import { OP_PARAMETER } from './useDeviceSettings'
import { requestFastInterval, releaseFastInterval } from '../ble/protocol/connectionPriority'
import { log, logError, logWarn } from '../utils/logger'


/**
 * The shortest sleep timer (op8) that lets `txfile` follow the capture in the
 * same wake. The firmware starts its inactivity timer again after `Captured`,
 * and `txfile` goes out within a fraction of a second of that reply. A held
 * device sits at 3000 (keepAwake.ts); a deployed one at 2000, the project's
 * awake time (#317). The factory 1000 still waits for the sleep.
 */
export const AWAKE_ENOUGH_FOR_TXFILE_MS = 2000

interface UseCapturePreviewOptions {
    /** BLE device to capture from */
    device: ExtendedPeripheral | undefined
    /** Optional callback when capture starts */
    onCaptureStart?: () => void
    /** Optional callback when image is received */
    onImageReceived?: (imageUri: string) => void
    /** Optional callback on error */
    onError?: (error: Error) => void
}

interface UseCapturePreviewReturn {
    /** Current captured image URI */
    capturedImageUri: string | null
    /** Whether currently capturing/downloading */
    isCapturing: boolean
    /** Current stage of capture for UI feedback */
    captureStage: string
    /** Capture progress (0-1) */
    captureProgress: number
    /** Function to start image capture */
    startCapture: (captureCount?: number, captureInterval?: number) => Promise<void>
    /** Function to clear captured image */
    clearImage: () => void
}

/**
 * Custom hook for handling the CAPTURE_PREVIEW process
 * 
 * Optimized to use FileSystem for storage and proper event listeners.
 */
export const useCapturePreview = ({
    device,
    onCaptureStart,
    onImageReceived,
    onError
}: UseCapturePreviewOptions): UseCapturePreviewReturn => {
    const [capturedImageUri, setCapturedImageUri] = useState<string | null>(null)
    const [isCapturing, setIsCapturing] = useState(false)
    const [captureStage, setCaptureStage] = useState<string>('')
    const [captureProgress, setCaptureProgress] = useState(0)
    
    // Refs for state that shouldn't trigger re-renders or needs to be accessed in callbacks
    const downloadRequested = useRef(false)
    const downloadTimeoutRef = useRef<NodeJS.Timeout | null>(null)
    // The device a transfer asked the fast interval for (Android,
    // connectionPriority.ts), so whichever way the transfer ends gives it back once.
    const fastIntervalFor = useRef<string | null>(null)
    const releaseInterval = useCallback(() => {
        if (fastIntervalFor.current) releaseFastInterval(fastIntervalFor.current)
        fastIntervalFor.current = null
    }, [])

    // False once the screen using this hook is gone. The capture is a chain of
    // awaits, and without this a Back press in the middle let the chain keep
    // going: on the bench (3 September 2026) the capture and its txfile went
    // out 4 and 8 s after the screen was left, and the picture turned up on the
    // next visit as if it had been taken there.
    const mountedRef = useRef(true)
    useEffect(() => {
        mountedRef.current = true
        return () => {
            mountedRef.current = false
            releaseInterval()
        }
    }, [releaseInterval])

    // Clear timeout helper
    const clearDownloadTimeout = useCallback(() => {
        if (downloadTimeoutRef.current) {
            clearTimeout(downloadTimeoutRef.current)
            downloadTimeoutRef.current = null
        }
    }, [])

    // Reset inactivity timeout tracker
    const resetDownloadTimeout = useCallback(() => {
        clearDownloadTimeout()
        const DOWNLOAD_TIMEOUT = 30000 // 30s allowed between data chunks
        downloadTimeoutRef.current = setTimeout(() => {
            if (downloadRequested.current) {
                logError('[useCapturePreview] Download timed out (30s inactivity). Force finalizing.')
                imageReassemblerEmitter.emit('force_finalize')
            }
        }, DOWNLOAD_TIMEOUT)
    }, [clearDownloadTimeout])

    // Listen for image download completion and progress
    useEffect(() => {
        const handleImageComplete = (fileUri: string) => {
            // The reassembler is shared by every screen: only the one that sent
            // the txfile shows the picture. Anything else stays in the cache.
            if (!downloadRequested.current) {
                log('[useCapturePreview] Image arrived from a transfer this screen did not start; left in the cache:', fileUri)
                return
            }
            log('[useCapturePreview] Image download complete, URI:', fileUri)
            clearDownloadTimeout()
            releaseInterval()
            
            setIsCapturing(false)
            setCaptureStage('')
            setCaptureProgress(1) 
            setCapturedImageUri(fileUri)
            downloadRequested.current = false

            if (onImageReceived) {
                onImageReceived(fileUri)
            }
        }

        const handleImageProgress = (progress: number) => {
            resetDownloadTimeout()
            // "Transferring", not "Downloading": the image comes over BLE from the
            // camera in the operator's hand, not from the network. Users read
            // "downloading" as "needs internet" and go looking for signal.
            setCaptureStage('Transferring image over Bluetooth…')
            setCaptureProgress(progress)
        }

        const handleImageError = (errorMessage: string) => {
            if (!downloadRequested.current) return
            logError('[useCapturePreview] Image transfer error:', errorMessage)
            clearDownloadTimeout()
            releaseInterval()

            setIsCapturing(false)
            setCaptureStage('')
            setCaptureProgress(0)
            downloadRequested.current = false

            const err = new Error(errorMessage)
            if (onError) onError(err)
            else Alert.alert('Image Error', errorMessage)
        }

        imageReassemblerEmitter.on('onImageComplete', handleImageComplete)
        imageReassemblerEmitter.on('onImageProgress', handleImageProgress)
        imageReassemblerEmitter.on('onImageError', handleImageError)
        
        return () => {
            imageReassemblerEmitter.off('onImageComplete', handleImageComplete)
            imageReassemblerEmitter.off('onImageProgress', handleImageProgress)
            imageReassemblerEmitter.off('onImageError', handleImageError)
            clearDownloadTimeout()
        }
    }, [onImageReceived, onError, clearDownloadTimeout, resetDownloadTimeout, releaseInterval])

    // Listen for "Finished sending" message
    useEffect(() => {
        let graceTimer: ReturnType<typeof setTimeout> | null = null
        const messageListener = (event: BleEvent & { type: 'TEXT_LINE' }) => {
            if (!device || event.deviceId !== device.id) return;
            const msg = event.line;
            // The camera's reply to txfile follows its own interval request: ask
            // again so ours is the one Android applies last
            if (downloadRequested.current && /^\d+ bytes in \S+/.test(msg.trim())) {
                fastIntervalFor.current = device.id
                requestFastInterval(device.id)
            }
            // Check if we are expecting a download and receive the finish signal
            if (downloadRequested.current && msg.includes('Finished sending')) {
                const match = msg.match(/sending (\d+) bytes/)
                const expectedBytes = match ? parseInt(match[1], 10) : 'unknown'
                
                log(`[useCapturePreview] "Finished sending" detected (expected ${expectedBytes} bytes). Waiting 500ms grace period for last packets...`)
                
                // Grace period to ensure last chunks are processed from the BLE queue
                if (graceTimer) clearTimeout(graceTimer)
                graceTimer = setTimeout(() => {
                    graceTimer = null
                    log('[useCapturePreview] Grace period ended. Triggering force_finalize.')
                    imageReassemblerEmitter.emit('force_finalize')
                }, 500)
            }
        }

        bleEventBus.on('textLine', messageListener)

        return () => {
            bleEventBus.removeListener('textLine', messageListener)
            if (graceTimer) clearTimeout(graceTimer)
        }
    }, [device])

    // Start capture process — three distinct phases separated by device sleep cycles:
    //
    // Phase 1 (SETUP):    Pre-flight checks (getops/setop) → device sleeps
    // Phase 2 (CAPTURE):  Take photo (capture command) → device sleeps after Save State
    // Phase 3 (TRANSFER): Download image (txfile command) → binary streaming
    //
    // Each phase lets the device fully complete its inactivity → Save State → DPD
    // cycle before the next command wakes it. This prevents the FatFS race condition
    // where txfile's open file handle was invalidated by a concurrent Save State.
    //
    // The wait before the capture also applies any parameter written since the
    // last wake (flash LED, brightness, camera settings are all read at wake),
    // so it runs whenever such a write is still owed (sleepState); with
    // nothing owed the capture goes in the current wake.
    // The wait after the capture exists only to keep txfile clear of the Save
    // State, and is skipped while a screen holds the device awake (keepAwake,
    // op8 raised to 3 s) or op8 is already at least 2 s, because txfile
    // follows Captured well inside that.
    // Measured 3 September 2026: that wait and the wake it forced were 3 to 4 s
    // of a 22 s capture.
    //
    // Leaving the screen stops the chain at the next step: no capture and no
    // txfile go out for a screen nobody is looking at. A transfer already
    // streaming runs to its end (the transport holds everything else until
    // it does) and the file stays in the cache. Motion detection and
    // time-lapse, turned off around the phases (`capturePause`), go back on
    // whichever way the chain ends.
    const startCapture = useCallback(async (captureCount: number = 1, captureInterval: number = 500) => {
        if (!device) {
            const error = new Error('No device connected')
            logError('[useCapturePreview]', error.message)
            if (onError) onError(error)
            else Alert.alert('Error', 'No device connected')
            return
        }

        const screenLeft = (next: string): boolean => {
            if (mountedRef.current) return false
            log(`[useCapturePreview] Screen left; not sending ${next}`)
            return true
        }

        log(`[useCapturePreview] startCapture called (count=${captureCount}, interval=${captureInterval})`)

        const session = createBleSession(device);

        // The three phases, run inside `withCapturePause` below.
        const takePhoto = async () => {
            // ── Phase 1: SETUP ──────────────────────────────────────────
            // Read current OPs and ensure camera is enabled (OP 10) and
            // TEST_MODE_BITS (OP 18) is 0 (no skip-file-creation from prior MD test).
            setCaptureStage('Checking device state…')
            log('[useCapturePreview] Phase 1: Setup — checking device state')
            let sleepTimerMs = 0
            try {
                const ops = await session.getOps()
                if (ops) {
                    const cameraEnabled = parseInt(ops[10] ?? '1', 10)
                    const testModeBits = parseInt(ops[18] ?? '0', 10)
                    sleepTimerMs = parseInt(ops[OP_PARAMETER.INTERVAL_BEFORE_DPD] ?? '0', 10) || 0

                    if (cameraEnabled !== 1) {
                        log(`[useCapturePreview] Camera not enabled (OP 10 = ${cameraEnabled}), enabling…`)
                        await session.execute(() => commandRegistry.setop({ index: 10, value: 1 }))
                    }
                    if (testModeBits !== 0) {
                        log(`[useCapturePreview] TEST_MODE_BITS not zero (OP 18 = ${testModeBits}), clearing…`)
                        await session.execute(() => commandRegistry.setop({ index: 18, value: 0 }))
                    }
                }
            } catch (e) {
                logWarn('[useCapturePreview] Pre-flight getops failed, proceeding anyway:', e)
            }
            if (screenLeft('the capture')) return

            // Let the device complete Save State and enter DPD before capture,
            // when something written since its last wake is still to be
            // applied: the wake the capture causes is what applies it, and a
            // pause written above (#684) is applied on the way into that sleep,
            // which leaves the motion detector off. With
            // nothing owed the capture goes in this wake. On the bench (15
            // December 2026) the wait and the extra wake were 4 s of a 14 s
            // Camera View with nothing written.
            if (sleepState.appliedSinceWrite(device.id)) {
                log('[useCapturePreview] Phase 1 complete, nothing waiting for a wake: capturing now')
            } else {
                log('[useCapturePreview] Phase 1 complete — waiting for device to sleep')
                setCaptureStage('Waiting for device…')
                await session.waitForSleep(5000)
            }
            if (screenLeft('the capture')) return

            // ── Phase 2: CAPTURE ────────────────────────────────────────
            setCaptureStage(`Capturing ${captureCount} ${captureCount === 1 ? 'image' : 'images'}…`)
            // Asked before the capture, so 15 ms is in place when txfile goes,
            // and again on the camera's reply to txfile (connectionPriority.ts)
            fastIntervalFor.current = device.id
            await requestFastInterval(device.id)
            log(`[useCapturePreview] Phase 2: Capture — sending AI capture ${captureCount} ${captureInterval}`)
            const captureResult = await session.execute(() => commandRegistry.capture(captureCount, captureInterval))
            const capturedFilename = typeof captureResult === 'string' ? captureResult : '.'
            log(`[useCapturePreview] Phase 2 complete — captured: ${capturedFilename}`)

            // Wait for the device to complete its post-capture cycle:
            // inactivity timer (1000ms) → Save State → DPD entry.
            // This is the critical fix: the old flow sent txfile immediately,
            // racing against Save State which corrupted the FatFS file handle.
            // Under a hold the timer is 3 s away and txfile follows Captured
            // within a second, so it can go at once.
            if (keepAwake.holds(device.id)) {
                log('[useCapturePreview] Device held awake; sending txfile without waiting for sleep')
            } else if (sleepTimerMs >= AWAKE_ENOUGH_FOR_TXFILE_MS && sleepState.appliedSinceWrite(device.id)) {
                // Awake long enough already: the 2.4 s wait and the wake
                // txfile then paid (bench, 15 December 2026) go
                log(`[useCapturePreview] Device stays awake ${sleepTimerMs} ms; sending txfile without waiting for sleep`)
            } else {
                setCaptureStage('Waiting for device…')
                log('[useCapturePreview] Waiting for device to sleep after capture (Save State + DPD)')
                await session.waitForSleep(5000)
            }
            if (screenLeft('txfile')) return

            // ── Phase 3: TRANSFER ───────────────────────────────────────
            // Device wakes fresh from DPD — FatFS is clean, no competing operations.
            downloadRequested.current = true
            resetDownloadTimeout()

            setCaptureStage('Transferring image over Bluetooth…')
            log(`[useCapturePreview] Phase 3: Transfer — requesting txfile ${capturedFilename}`)
            await session.execute(() => commandRegistry.txfile(capturedFilename))
        }

        try {
            setIsCapturing(true)
            setCaptureStage('Initialising…')
            setCapturedImageUri(null)
            setCaptureProgress(0)
            downloadRequested.current = false
            clearDownloadTimeout()

            if (onCaptureStart) onCaptureStart()

            // Motion detection and time-lapse off for the photo, so the
            // camera's own burst cannot take the capture's place, and back on
            // once txfile is answered, the photo failed or the screen left
            // included (#684). The write back waits behind the transfer: the
            // transport holds every command while a picture streams in.
            await withCapturePause(session, device.id, takePhoto)
        } catch (error) {
            const err = error as Error
            logError('[useCapturePreview] Capture failed:', err)
            setIsCapturing(false)
            setCaptureStage('')
            downloadRequested.current = false
            setCaptureProgress(0)
            clearDownloadTimeout()
            releaseInterval()

            // A camera that abandoned the capture says so itself, starting
            // "Capture failed after" (#476), so it is shown as it came
            if (onError) onError(err)
            else Alert.alert('Error', CAPTURE_FAILED_LINE.test(err.message) ? err.message : `Capture failed: ${err.message}`)
        }
    }, [device, onCaptureStart, onError, clearDownloadTimeout, resetDownloadTimeout, releaseInterval])

    // Clear captured image
    const clearImage = useCallback(() => {
        setCapturedImageUri(null)
        setCaptureStage('')
        downloadRequested.current = false
        setCaptureProgress(0)
        clearDownloadTimeout()
        releaseInterval()
    }, [clearDownloadTimeout, releaseInterval])

    return {
        capturedImageUri,
        isCapturing,
        captureStage,
        captureProgress,
        startCapture,
        clearImage
    }
}
