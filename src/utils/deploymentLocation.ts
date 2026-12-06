import * as Location from 'expo-location'

import { calculateDistance } from './gpsUtils'
import { MapPoint, StartLocation } from './startLocation'

/**
 * Correcting a deployment's location on a map (#601). The map, the pin and
 * what a dragged pin saves are Start Monitoring's (`utils/startLocation.ts`,
 * `PinMap`); this is what the correction adds.
 */

/** A pin further than this from the stored point is more likely a moved camera than a correction */
export const MOVED_CAMERA_METRES = 500

/** How long the screen waits for the phone's fix before it leaves the pin on the stored point */
const FIX_WAIT_MS = 15_000

/**
 * The phone's current fix, or null without one or without permission. Never
 * shows Google's Location Accuracy dialog (`mayShowUserSettingsDialog`, #660):
 * the map works with whatever fix the phone has, and the pin can be dragged.
 */
export const currentFix = async (): Promise<StartLocation | null> => {
    try {
        let { status } = await Location.getForegroundPermissionsAsync()
        if (status !== 'granted') status = (await Location.requestForegroundPermissionsAsync()).status
        if (status !== 'granted') return null

        let timer: ReturnType<typeof setTimeout> | undefined
        const gaveUp = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), FIX_WAIT_MS) })
        const fix = await Promise.race([
            Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High, mayShowUserSettingsDialog: false }),
            gaveUp,
        ]).finally(() => clearTimeout(timer))
        if (!fix) return null
        return {
            latitude: fix.coords.latitude,
            longitude: fix.coords.longitude,
            altitude: fix.coords.altitude ?? null,
            accuracy: fix.coords.accuracy ?? null,
            timestamp: fix.timestamp,
        }
    } catch {
        return null
    }
}

/** What the screen says about the phone's fix */
export const fixMessage = (fix: StartLocation | null): string => {
    if (!fix) return 'The phone has not found its location. Drag the pin to the camera.'
    if (fix.accuracy === null) return 'The phone cannot tell how close its location is. Drag the pin to the camera if it is not on it.'
    return `Your location is within ${Math.round(fix.accuracy)} m. Drag the pin to the camera if it is not on it.`
}

/** Whether the pin is far enough from the stored point to ask whether the camera moved */
export const isFarFromStored = (pin: MapPoint, stored: MapPoint | null): boolean =>
    !!stored && calculateDistance(pin.latitude, pin.longitude, stored.latitude, stored.longitude) > MOVED_CAMERA_METRES

/** "Changed by Tui Smith on 6/12/2026", or null with no correction yet */
export const changedByText = (name: string | null, changedAt: string | null | undefined): string | null => {
    if (!changedAt) return null
    const at = new Date(changedAt)
    if (isNaN(at.getTime())) return null
    return `Changed by ${name ?? 'a project member'} on ${at.toLocaleDateString()}`
}
