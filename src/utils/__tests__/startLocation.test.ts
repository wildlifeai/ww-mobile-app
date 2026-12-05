import * as Location from 'expo-location'

import { GOOD_FIX_METRES, lastKnownPosition, needsPin, pinMessage, pinnedLocation, StartLocation } from '../startLocation'

/** Where Start Monitoring places a deployment (#601) */

const fix = (accuracy: number | null): StartLocation => ({ latitude: -44.639, longitude: 167.917, altitude: 410, accuracy, timestamp: 1 })
const PIN = { latitude: -44.6401, longitude: 167.9183 }

describe('needsPin', () => {
    it('trusts a fix within 30 m, as Start Monitoring always did', () => {
        expect(GOOD_FIX_METRES).toBe(30)
        expect(needsPin(fix(6))).toBe(false)
        expect(needsPin(fix(30))).toBe(false)
    })

    it('asks for the pin with a worse fix, a fix of unknown accuracy, or none', () => {
        expect(needsPin(fix(31))).toBe(true)
        expect(needsPin(fix(120))).toBe(true)
        expect(needsPin(fix(null))).toBe(true)
        expect(needsPin(null)).toBe(true)
    })
})

describe('pinMessage', () => {
    it('names how close the fix is, in whole metres', () => {
        expect(pinMessage(fix(120.4))).toBe('Your location is only within 120 m. Drag the pin to the camera.')
    })

    it('says so when the phone cannot tell, or has no fix', () => {
        expect(pinMessage(fix(null))).toBe('The phone cannot tell how close its location is. Drag the pin to the camera.')
        expect(pinMessage(null)).toBe('The phone has not found its location. Drag the pin to the camera.')
    })
})

describe('pinnedLocation', () => {
    it('keeps the fix as it is when the pin was left on it', () => {
        const poor = fix(120)
        expect(pinnedLocation(poor, poor, false)).toBe(poor)
    })

    it('takes a moved pin with no altitude or accuracy, which belong to the fix', () => {
        expect(pinnedLocation(fix(120), PIN, true, 5)).toEqual({ ...PIN, altitude: null, accuracy: null, timestamp: 5 })
    })

    it('takes the pin at the last known position when there was no fix', () => {
        expect(pinnedLocation(null, PIN, false, 5)).toEqual({ ...PIN, altitude: null, accuracy: null, timestamp: 5 })
    })
})

describe('lastKnownPosition', () => {
    const location = Location as unknown as Record<string, jest.Mock | undefined>
    afterEach(() => {
        delete location.getForegroundPermissionsAsync
        delete location.getLastKnownPositionAsync
    })

    it('gives the last known point when location is allowed', async () => {
        location.getForegroundPermissionsAsync = jest.fn(async () => ({ status: 'granted' }))
        location.getLastKnownPositionAsync = jest.fn(async () => ({ coords: { ...PIN, accuracy: 900 } }))
        await expect(lastKnownPosition()).resolves.toEqual(PIN)
    })

    it('gives nothing without permission, without a position, or when the phone cannot say', async () => {
        location.getForegroundPermissionsAsync = jest.fn(async () => ({ status: 'denied' }))
        await expect(lastKnownPosition()).resolves.toBeNull()

        location.getForegroundPermissionsAsync = jest.fn(async () => ({ status: 'granted' }))
        location.getLastKnownPositionAsync = jest.fn(async () => null)
        await expect(lastKnownPosition()).resolves.toBeNull()

        location.getLastKnownPositionAsync = jest.fn(async () => { throw new Error('unsupported') })
        await expect(lastKnownPosition()).resolves.toBeNull()
    })
})
