import {
    cameraGpsNote,
    checkCameraGpsOnConnect,
    deploymentGpsPoint,
    sendCorrectedGps,
} from '../cameraGps'
import { deviceLocationText, parseDeviceLocation } from '../../protocol/commandRegistry'
import { calculateDistance, formatGPSString } from '../../../utils/gpsUtils'

/**
 * The camera's EXIF location kept in step with its deployment's (#601): read
 * on connection and set only when more than 1 m off, set after a correction
 * when the camera is connected, and never a real point for a project with GPS
 * off or a deployment that has ended.
 */

jest.mock('../../../services/DeploymentService', () => ({ DEPLOYMENT_STATUS: { STARTED: 2, ENDED: 3 } }))
jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

const OPEN = { deploymentStatusId: 2, latitude: -45.51, longitude: 167.76, altitude: 320 }
const ENDED = { ...OPEN, deploymentStatusId: 3 }

/** A session whose commands answer from the queue, recording each wire string */
const sessionAnswering = (...answers: unknown[]) => {
    const sent: string[] = []
    const execute = jest.fn(async (command: () => { build: () => string }) => {
        sent.push(command().build())
        const answer = answers.shift()
        if (answer instanceof Error) throw answer
        return answer
    })
    return { session: { execute } as any, sent }
}

/** The reply the camera gives for a point, read back as the app reads it */
const readingFor = (latitude: number, longitude: number, altitude: number) =>
    parseDeviceLocation(deviceLocationText(formatGPSString(latitude, longitude, altitude))!)!

/** A point `metres` north of the deployment's */
const north = (metres: number) => OPEN.latitude + metres / 111_195

describe('checkCameraGpsOnConnect', () => {
    it('reads the camera\'s location and writes nothing when it has the deployment\'s', async () => {
        const { session, sent } = sessionAnswering(readingFor(OPEN.latitude, OPEN.longitude, OPEN.altitude))

        await expect(checkCameraGpsOnConnect(session, OPEN, true)).resolves.toEqual({ outcome: 'in_step' })
        expect(sent).toEqual(['AI getgps'])
    })

    it('writes nothing when the camera is within 1 m', async () => {
        const nearby = north(0.6)
        expect(calculateDistance(nearby, OPEN.longitude, OPEN.latitude, OPEN.longitude)).toBeLessThan(1)
        const { session, sent } = sessionAnswering(readingFor(nearby, OPEN.longitude, OPEN.altitude))

        await expect(checkCameraGpsOnConnect(session, OPEN, true)).resolves.toEqual({ outcome: 'in_step' })
        expect(sent).toEqual(['AI getgps'])
    })

    it('sets the deployment\'s point when the camera is more than 1 m away', async () => {
        const { session, sent } = sessionAnswering(readingFor(north(5), OPEN.longitude, OPEN.altitude), true)

        await expect(checkCameraGpsOnConnect(session, OPEN, true)).resolves.toEqual({ outcome: 'set' })
        expect(sent).toEqual(['AI getgps', `AI setgps ${formatGPSString(OPEN.latitude, OPEN.longitude, OPEN.altitude)}`])
    })

    it('counts altitude: the same spot 3 m higher is set again', async () => {
        const { session, sent } = sessionAnswering(readingFor(OPEN.latitude, OPEN.longitude, OPEN.altitude + 3), true)

        await expect(checkCameraGpsOnConnect(session, OPEN, true)).resolves.toEqual({ outcome: 'set' })
        expect(sent).toHaveLength(2)
    })

    it('sets the point over the firmware\'s 0, 0 default', async () => {
        const { session, sent } = sessionAnswering(parseDeviceLocation('0°0\'0" N 0°0\'0" E 0m above sea level'), true)

        await expect(checkCameraGpsOnConnect(session, OPEN, true)).resolves.toEqual({ outcome: 'set' })
        expect(sent[1]).toMatch(/^AI setgps /)
    })

    it('sets the point when the reply cannot be read', async () => {
        const { session, sent } = sessionAnswering(null, true)

        await expect(checkCameraGpsOnConnect(session, OPEN, true)).resolves.toEqual({ outcome: 'set' })
        expect(sent).toEqual(['AI getgps', expect.stringMatching(/^AI setgps /)])
    })

    it('sends a deployment with no altitude as 0 m, as the start does', async () => {
        const noAltitude = { ...OPEN, altitude: null }
        const { session, sent } = sessionAnswering(null, true)

        await checkCameraGpsOnConnect(session, noAltitude, true)
        expect(sent[1]).toBe(`AI setgps ${formatGPSString(OPEN.latitude, OPEN.longitude, 0)}`)
    })

    it('sends nothing at all for a project with GPS off', async () => {
        const { session, sent } = sessionAnswering()

        await expect(checkCameraGpsOnConnect(session, OPEN, false)).resolves.toEqual({ outcome: 'not_needed' })
        expect(sent).toEqual([])
    })

    it('sends nothing for an ended deployment', async () => {
        const { session, sent } = sessionAnswering()

        await expect(checkCameraGpsOnConnect(session, ENDED, true)).resolves.toEqual({ outcome: 'not_needed' })
        expect(sent).toEqual([])
    })

    it('sends nothing for a deployment with no point', async () => {
        const { session, sent } = sessionAnswering()

        await expect(checkCameraGpsOnConnect(session, { deploymentStatusId: 2 }, true)).resolves.toEqual({ outcome: 'not_needed' })
        expect(sent).toEqual([])
    })

    it('names the step only when it runs', async () => {
        const onStep = jest.fn()
        await checkCameraGpsOnConnect(sessionAnswering().session, OPEN, false, { onStep })
        expect(onStep).not.toHaveBeenCalled()

        await checkCameraGpsOnConnect(sessionAnswering(readingFor(OPEN.latitude, OPEN.longitude, OPEN.altitude)).session, OPEN, true, { onStep })
        expect(onStep).toHaveBeenCalledWith('Checking the camera\'s GPS...')
    })

    it('writes nothing once the scanner was left', async () => {
        const { session, sent } = sessionAnswering(readingFor(north(50), OPEN.longitude, OPEN.altitude))

        await expect(checkCameraGpsOnConnect(session, OPEN, true, { isCancelled: () => true })).resolves.toEqual({ outcome: 'cancelled' })
        expect(sent).toEqual(['AI getgps'])
    })

    it('tries each command once and says which failed', async () => {
        const getgps = sessionAnswering(new Error('AI processor not responding'))
        await expect(checkCameraGpsOnConnect(getgps.session, OPEN, true)).resolves.toEqual({ outcome: 'failed', reason: 'AI processor not responding' })
        expect(getgps.sent).toEqual(['AI getgps'])
        expect(getgps.session.execute).toHaveBeenCalledWith(expect.any(Function), { maxRetries: 0 })

        const setgps = sessionAnswering(null, new Error('Timeout'))
        await expect(checkCameraGpsOnConnect(setgps.session, OPEN, true)).resolves.toEqual({ outcome: 'failed', reason: 'Timeout' })
    })
})

describe('cameraGpsNote', () => {
    it('logs a set or a failure, and nothing otherwise', () => {
        expect(cameraGpsNote({ outcome: 'set' })).toBe('Camera GPS set to the deployment\'s location')
        expect(cameraGpsNote({ outcome: 'failed', reason: 'Timeout' })).toBe('Camera GPS not checked: Timeout')
        expect(cameraGpsNote({ outcome: 'in_step' })).toBeNull()
        expect(cameraGpsNote({ outcome: 'not_needed' })).toBeNull()
        expect(cameraGpsNote({ outcome: 'cancelled' })).toBeNull()
    })
})

describe('sendCorrectedGps', () => {
    it('sets the corrected point on a connected camera of an open deployment that records GPS', async () => {
        const { session, sent } = sessionAnswering(true)

        await expect(sendCorrectedGps(session, OPEN, true)).resolves.toEqual({ outcome: 'sent' })
        expect(sent).toEqual([`AI setgps ${formatGPSString(OPEN.latitude, OPEN.longitude, OPEN.altitude)}`])
    })

    it('sends nothing with no camera connected, GPS off or the deployment ended', async () => {
        await expect(sendCorrectedGps(null, OPEN, true)).resolves.toEqual({ outcome: 'not_needed' })

        const gpsOff = sessionAnswering()
        await expect(sendCorrectedGps(gpsOff.session, OPEN, false)).resolves.toEqual({ outcome: 'not_needed' })
        expect(gpsOff.sent).toEqual([])

        const ended = sessionAnswering()
        await expect(sendCorrectedGps(ended.session, ENDED, true)).resolves.toEqual({ outcome: 'not_needed' })
        expect(ended.sent).toEqual([])
    })

    it('says why the camera did not take it', async () => {
        const { session } = sessionAnswering(new Error('Transport locked'))

        await expect(sendCorrectedGps(session, OPEN, true)).resolves.toEqual({ outcome: 'failed', reason: 'Transport locked' })
    })
})

describe('deploymentGpsPoint', () => {
    it('is the deployment\'s point only while open in a project that records GPS', () => {
        expect(deploymentGpsPoint(OPEN, true)).toEqual({ latitude: OPEN.latitude, longitude: OPEN.longitude, altitude: OPEN.altitude })
        expect(deploymentGpsPoint(OPEN, false)).toBeNull()
        expect(deploymentGpsPoint(ENDED, true)).toBeNull()
    })
})
