import { createBleSession } from '../../session/createBleSession'
import { testLorawan } from '../../workflows/lorawanPing'
import { benchFixture, replayCamera } from '../../../../tests/setup/helpers/bleReplay'

jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

/**
 * #560, as WILD-W3CL showed it on 27 Nov 2026: the one-off join's first attempt
 * failed, the camera tried again by itself and joined 11 s later. The app took
 * `Failed to join.` as the result and warned that no gateway had answered.
 */
describe('LoRaWAN Signal test, replayed from the bench (#560)', () => {
    it("follows the camera's own retry to Joined. and reports the camera heard", async () => {
        const camera = replayCamera(benchFixture(__dirname, 'lorawan-join-retry-w3cl.txt'))
        const session = createBleSession(camera.peripheral)
        const attempts: number[] = []

        // W3CL's record has a DevEUI; any one does, the test only checks there is one (#619)
        const result = await camera.play(() => testLorawan(session, camera.peripheral.id, '0000000000000001', attempt => attempts.push(attempt)))

        expect(result.outcome).toBe('heard')
        expect(attempts).toEqual([2])
        expect(camera.at('< Joined.')).toBeGreaterThan(camera.at('< Failed to join.'))
    })
})
