import { createBleSession } from '../../session/createBleSession'
import { commandRegistry } from '../../protocol/commandRegistry'
import { resetOps } from '../../workflows/deploymentPipeline'
import { formatGPSString } from '../../../utils/gpsUtils'
import { benchFixture, replayCamera } from '../../../../tests/setup/helpers/bleReplay'

jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

/**
 * WILD-JEI5's op table, read by Start Monitoring just before these writes.
 * op9 was 5 on the bench, the reset's value then. It is 50 here, the reset's
 * value since 0.0.78, so the reset sends what was recorded.
 */
const BENCH_OPS = '0 0 0 2 32 3 1000 0 2000 50 1 0 100 0 7 1 57 2 0 0 0 2 50 65 0 0 0 286 326 1 110 1 0 4 0 0 0 0 0'.split(' ')
const DEPLOYMENT_ID = '11111111-2222-3333-4444-555555555555'

/**
 * #615: a camera with LoRaWAN on that cannot join sends "Failed to join."
 * every 11 to 27 s, whatever the app is waiting for. `setop` failed on
 * `/Failed/` anywhere in a line, so one landing inside a write failed it and
 * the write went out again. Start Monitoring's reset and the first two settings
 * after it, on WILD-JEI5 on 3 December 2026, with two of those lines moved
 * into the writes.
 */
describe('Start Monitoring with LoRaWAN failing to join, replayed from the bench (#615)', () => {
    it('takes no "Failed to join." for a reply: each write goes out once and ends on its own reply', async () => {
        const camera = replayCamera(benchFixture(__dirname, 'start-monitoring-failed-to-join-jei5.txt'))
        const session = createBleSession(camera.peripheral)
        const progress = { addLog: jest.fn(), setStep: jest.fn(), setProgress: jest.fn() }

        const [ops, idSet, gpsSet] = await camera.play(async () => {
            const after = await resetOps(session, progress, BENCH_OPS)
            const id = await session.execute(() => commandRegistry.setdid(DEPLOYMENT_ID))
            const gps = await session.execute(() => commandRegistry.setgps(formatGPSString(0, 0, 0)))
            return [after, id, gps] as const
        })

        expect(ops?.[0]).toBe('1')
        expect(ops?.[17]).toBe('1')
        expect(ops?.[32]).toBe('720')
        expect(idSet).toBe(true)
        expect(gpsSet).toBe(true)
        expect(progress.addLog).toHaveBeenCalledWith('Device parameters reset successfully')
        // The write after each moved line waited for the setting's own reply
        expect(camera.at('> AI setop 6 500')).toBeGreaterThanOrEqual(camera.at('< Set OpParam 0 = 1'))
        expect(camera.at('> AI setop 32 720')).toBeGreaterThanOrEqual(camera.at('< Set OpParam 17 = 1'))
        expect(camera.timeline.filter(e => e.dir === '>')).toHaveLength(8)
    })
})
