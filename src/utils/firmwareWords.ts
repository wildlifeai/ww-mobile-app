import type { FirmwareTarget, UpdatePhase } from '../screens/Devices/hooks/useFirmwareUpdate'

/**
 * Words for the firmware screens an operator sees (#344): a version as a build
 * date or a release number, one line for what an update will do, one line for
 * where it is, and one for how it ended. File names, CRCs and raw build
 * strings stay in the Engineer Console's view and the logs.
 */

/**
 * "30 Sep build" for an AI firmware string such as "WW500_C02 20:26:50 Sep 30 2026"
 * ("30 Sep 20:26 build" with the time), "0.30.52" for a BLE version such as
 * "00.30.52", otherwise the string as given.
 */
export const friendlyVersion = (version?: string | null, withTime = false): string => {
    if (!version) return ''
    const build = version.match(/(\d{2}):(\d{2}):\d{2}\s+([A-Za-z]{3})\s+(\d{1,2})\s+\d{4}/)
    if (build) return withTime ? `${build[4]} ${build[3]} ${build[1]}:${build[2]} build` : `${build[4]} ${build[3]} build`
    const release = version.match(/(\d+)\.(\d+)\.(\d+)/)
    if (release) return release.slice(1).map(n => String(Number(n))).join('.')
    return version.trim()
}

/** "the 30 Sep build" in a sentence; a release number stays bare */
const inSentence = (version: string): string => version.endsWith(' build') ? `the ${version}` : version

/** A camera named the way the update screen names the two images, colour and night-IR */
const cameraWord = (variant: 'RP3' | 'HM0360'): string => variant === 'RP3' ? 'colour' : 'night-IR'

/**
 * Why there is no AI update while the catalogue holds one camera's build only:
 * the update installs both images, so it waits for the other (#437).
 */
export const missingFirmware = (variant: 'RP3' | 'HM0360'): string =>
    `The ${cameraWord(variant)} camera's new firmware is not available yet`

/** How far an AI update that stopped part way got, as far as this phone heard (#374) */
const stoppedAfter = (done: number, total: number): string | null =>
    done > 0 && done < total ? `${done} of ${total}` : null

/** Firmware Status's line for an AI update that stopped part way: "Update not finished: 1 of 2 images installed" */
export const unfinishedLine = (done: number, total: number): string => {
    const count = stoppedAfter(done, total)
    return count ? `Update not finished: ${count} images installed` : 'Update not finished'
}

/**
 * The line before finishing an AI update that stopped part way (#374): where
 * it stopped, what finishing installs and the camera it ends on. `plan` is
 * what finishing writes, the end camera's image last.
 */
export const finishSummary = (
    done: number,
    total: number,
    endVariant: 'RP3' | 'HM0360',
    plan: Array<{ version?: string | null; cameraVariant?: string | null }>,
): string => {
    const count = stoppedAfter(done, total)
    const stopped = count ? `The last update stopped after image ${count}.` : 'The last update stopped part way.'
    const camera = cameraWord(endVariant)
    const images = plan.length === 1 && plan[0].cameraVariant === endVariant ? `the ${camera} image` : 'both images'
    const build = friendlyVersion(plan[plan.length - 1]?.version)
    return `${stopped} Finishing installs ${images}${build ? `, ${inSentence(build)},` : ''} and puts the camera back on the ${camera} camera.`
}

/**
 * One status line while an update runs. An AI update sends both images to the
 * camera, then installs each (`onCard` counts the ones there), so the image a
 * line names is the next to send while sending and the next to install after.
 */
export const updateStep = (
    target: FirmwareTarget,
    phase: UpdatePhase,
    pair?: { total: number; done: number; onCard?: number } | null,
): string => {
    const index = phase === 'transferring' ? pair?.onCard ?? pair?.done ?? 0 : pair?.done ?? 0
    const image = target === 'himax' && pair && pair.total > 1
        ? ` image ${Math.min(index + 1, pair.total)} of ${pair.total}`
        : ''
    switch (phase) {
        // Between the two installs the hook checks the camera again while it
        // boots the first new image: to the operator, that is the restart
        case 'preflight': return pair && pair.done > 0 ? 'Restarting the camera' : 'Checking the camera'
        // Both images download before either is sent
        case 'downloading': return 'Downloading'
        case 'entering_dfu':
        case 'scanning': return 'Preparing the camera'
        case 'transferring': return `Sending${image} to the camera`
        case 'sending':
        case 'waking':
        case 'flashing': return target === 'himax'
            ? `Installing${image}, which takes about a minute`
            : 'Installing'
        case 'rebooting':
        case 'reconnecting':
        case 'verifying': return 'Restarting the camera'
        case 'complete': return 'Done'
        case 'failed': return 'Update failed'
        default: return ''
    }
}

/** Where the Bluetooth update waits for the AI processor's (#527, see utils/firmwareOrder.ts) */
export const BLE_WAITS_FOR_AI = 'Update the AI processor first'

/**
 * The small line under the log while an image goes to the camera:
 * "212 of 476 KB, 7.9 KB/s, about 30 s left"
 */
export const transferLine = (bytesSent: number, totalBytes: number, elapsedMs: number, remainingMs: number): string => {
    const kb = (bytes: number) => Math.round(bytes / 1024)
    const parts = [`${kb(bytesSent)} of ${kb(totalBytes)} KB`]
    if (elapsedMs > 0 && bytesSent > 0) parts.push(`${((bytesSent / elapsedMs) * 1000 / 1024).toFixed(1)} KB/s`)
    if (remainingMs > 0) {
        const seconds = Math.ceil(remainingMs / 1000)
        parts.push(seconds < 60 ? `about ${seconds} s left` : `about ${Math.ceil(seconds / 60)} min left`)
    }
    return parts.join(', ')
}
