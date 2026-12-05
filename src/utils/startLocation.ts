import * as Location from 'expo-location'

/**
 * Where Start Monitoring places a deployment (#601). A phone fix within
 * GOOD_FIX_METRES starts as it always did. A worse one opens a map with a pin
 * to drag to the camera, before the first camera command: on #588 the
 * position was saved from an indoor fix two blocks off. With no fix, the map
 * starts at the phone's last known position and "Start without location"
 * stays; with no position at all, "No location" asks as before.
 */
export const GOOD_FIX_METRES = 30

/** A deployment's point. Altitude and accuracy are the phone fix's, or null once the pin was moved */
export interface StartLocation {
    latitude: number
    longitude: number
    altitude: number | null
    accuracy: number | null
    timestamp: number
}

export interface MapPoint {
    latitude: number
    longitude: number
}

/** A fix the operator should check on the map: none, no accuracy, or worse than 30 m */
export const needsPin = (fix: StartLocation | null): boolean =>
    !fix || fix.accuracy === null || fix.accuracy > GOOD_FIX_METRES

/** What the map says above the pin */
export const pinMessage = (fix: StartLocation | null): string => {
    if (!fix) return 'The phone has not found its location. Drag the pin to the camera.'
    if (fix.accuracy === null) return 'The phone cannot tell how close its location is. Drag the pin to the camera.'
    return `Your location is only within ${Math.round(fix.accuracy)} m. Drag the pin to the camera.`
}

/**
 * The point saved: the fix as it is when the pin was left on it, otherwise the
 * pin, with no altitude or accuracy, since neither belongs to the new point
 */
export const pinnedLocation = (fix: StartLocation | null, pin: MapPoint, moved: boolean, now = Date.now()): StartLocation =>
    fix && !moved
        ? fix
        : { latitude: pin.latitude, longitude: pin.longitude, altitude: null, accuracy: null, timestamp: now }

/** The phone's last known position, of any age, to start the map from; null without one or without permission */
export const lastKnownPosition = async (): Promise<MapPoint | null> => {
    try {
        const { status } = await Location.getForegroundPermissionsAsync()
        if (status !== 'granted') return null
        const last = await Location.getLastKnownPositionAsync()
        return last ? { latitude: last.coords.latitude, longitude: last.coords.longitude } : null
    } catch {
        return null
    }
}
