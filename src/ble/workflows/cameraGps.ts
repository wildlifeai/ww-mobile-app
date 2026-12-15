/**
 * cameraGps: keep the location a camera writes into its photos in step with
 * its deployment's (#601).
 *
 * The project decides whether photos carry a location (`record_gps_in_images`),
 * and the deployment's point is the one they carry. Start Monitoring writes it
 * with `AI setgps`; after that, a correction to the deployment's location, on
 * this phone or on the website, would leave the camera stamping the old point.
 * Two moments put it right:
 *
 * - After a correction saved on this phone, when that camera is connected
 *   (`sendCorrectedGps`).
 * - On every connection the scanner makes to a camera whose deployment is
 *   open (`checkCameraGpsOnConnect`): `AI getgps`, then `AI setgps` with the
 *   deployment's point when the camera's is more than GPS_IN_STEP_METRES away.
 *   One of the two writes on connection the app makes, decided by Victor on
 *   6 December 2026 (SKILL.md rule 2). The other is capturePause's (#684).
 *
 * Both only for an open deployment in a project that records GPS. A project
 * with GPS off is never sent a real point: its camera keeps the 0,0 the start
 * wrote. A deployment with no point (started without a location) sends
 * nothing either.
 */
import { commandRegistry, DeviceLocation, deviceLocationText } from '../protocol/commandRegistry'
import { isOpenDeployment } from '../../services/deploymentStatus'
import { calculateDistance, formatGPSString } from '../../utils/gpsUtils'
import { log, logWarn } from '../../utils/logger'
import type { BleSession } from '../session/createBleSession'

/** How far the camera's point may be from the deployment's before the connection sets it again */
export const GPS_IN_STEP_METRES = 1

/** What a deployment holds of its location, open or ended */
export interface DeploymentGpsSource {
    deploymentStatusId?: number | null
    deploymentEnd?: Date | null
    latitude?: number | null
    longitude?: number | null
    altitude?: number | null
}

/** A point as the camera takes it: no altitude is sent as 0, as the start sends it */
export interface CameraGpsPoint {
    latitude: number
    longitude: number
    altitude: number
}

/** The point the camera should carry for this deployment, or null when it should be sent none */
export function deploymentGpsPoint(deployment: DeploymentGpsSource, recordGpsInImages: boolean): CameraGpsPoint | null {
    if (!recordGpsInImages) return null
    if (!isOpenDeployment(deployment)) return null
    if (typeof deployment.latitude !== 'number' || typeof deployment.longitude !== 'number') return null
    return { latitude: deployment.latitude, longitude: deployment.longitude, altitude: deployment.altitude ?? 0 }
}

/**
 * Whether the camera's reading is within GPS_IN_STEP_METRES of the point,
 * altitude included. A reply the camera would give for exactly the point is in
 * step whatever its dropped zeros; otherwise every value the reply can stand
 * for must be close, so an ambiguous one is set again rather than left.
 */
export function cameraGpsInStep(reading: DeviceLocation, point: CameraGpsPoint): boolean {
    if (reading.text === deviceLocationText(formatGPSString(point.latitude, point.longitude, point.altitude))) return true
    for (const latitude of reading.latitude) {
        for (const longitude of reading.longitude) {
            const across = calculateDistance(latitude, longitude, point.latitude, point.longitude)
            for (const altitude of reading.altitude) {
                if (Math.hypot(across, altitude - point.altitude) > GPS_IN_STEP_METRES) return false
            }
        }
    }
    return true
}

/**
 * What the connection did:
 * - `not_needed`: GPS off, the deployment ended or with no point. Nothing sent.
 * - `in_step`: `getgps` only; the camera already had the point.
 * - `set`: `getgps`, then `setgps` with the deployment's point.
 * - `cancelled`: the scanner was left after `getgps`, so nothing was written.
 * - `failed`: a command did not get through; `reason` says which.
 */
export type CameraGpsCheck =
    | { outcome: 'not_needed' }
    | { outcome: 'in_step' }
    | { outcome: 'set' }
    | { outcome: 'cancelled' }
    | { outcome: 'failed'; reason: string }

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * On connection to a camera whose deployment is open in a project that
 * records GPS: read the camera's point, and set the deployment's when the two
 * are more than GPS_IN_STEP_METRES apart. A reply the app cannot read is set
 * too, since the camera then holds no point the app can vouch for. One attempt
 * each: the next connection asks again. The scanner runs it after its own
 * checks and before it opens any screen, so no other flow is writing.
 * `onStep` names the check on the scanner's progress, only when it runs.
 */
export async function checkCameraGpsOnConnect(
    session: Pick<BleSession, 'execute'>,
    deployment: DeploymentGpsSource,
    recordGpsInImages: boolean,
    { isCancelled = () => false, onStep }: { isCancelled?: () => boolean; onStep?: (step: string) => unknown } = {},
): Promise<CameraGpsCheck> {
    const point = deploymentGpsPoint(deployment, recordGpsInImages)
    if (!point) return { outcome: 'not_needed' }

    await onStep?.("Checking the camera's GPS...")

    let reading: DeviceLocation | null
    try {
        reading = await session.execute(() => commandRegistry.getgps(), { maxRetries: 0 })
    } catch (error) {
        logWarn('[CameraGps] getgps failed:', error)
        return { outcome: 'failed', reason: reasonOf(error) }
    }
    if (reading && cameraGpsInStep(reading, point)) {
        log('[CameraGps] The camera has the deployment\'s location')
        return { outcome: 'in_step' }
    }
    if (isCancelled()) return { outcome: 'cancelled' }

    log('[CameraGps] The camera\'s location differs from the deployment\'s, setting it:', reading ? 'read' : 'unreadable reply')
    try {
        await session.execute(() => commandRegistry.setgps(formatGPSString(point.latitude, point.longitude, point.altitude)), { maxRetries: 0 })
    } catch (error) {
        logWarn('[CameraGps] setgps failed:', error)
        return { outcome: 'failed', reason: reasonOf(error) }
    }
    return { outcome: 'set' }
}

/** The activity log's line for what the connection did, or null when there is nothing to say */
export function cameraGpsNote(check: CameraGpsCheck): string | null {
    switch (check.outcome) {
        case 'set':
            return 'Camera GPS set to the deployment\'s location'
        case 'failed':
            return `Camera GPS not checked: ${check.reason}`
        default:
            return null
    }
}

/**
 * After a correction saved on this phone: `setgps` with the new point when the
 * deployment's camera is connected (`session` is null when it is not), the
 * deployment is open and the project records GPS. Resolves `sent`,
 * `not_needed`, or the reason it did not get through; the next connection
 * checks again either way.
 */
export async function sendCorrectedGps(
    session: Pick<BleSession, 'execute'> | null,
    deployment: DeploymentGpsSource,
    recordGpsInImages: boolean,
): Promise<{ outcome: 'sent' } | { outcome: 'not_needed' } | { outcome: 'failed'; reason: string }> {
    const point = deploymentGpsPoint(deployment, recordGpsInImages)
    if (!session || !point) return { outcome: 'not_needed' }
    try {
        await session.execute(() => commandRegistry.setgps(formatGPSString(point.latitude, point.longitude, point.altitude)))
        log('[CameraGps] Corrected location sent to the camera')
        return { outcome: 'sent' }
    } catch (error) {
        logWarn('[CameraGps] setgps after the correction failed:', error)
        return { outcome: 'failed', reason: reasonOf(error) }
    }
}
