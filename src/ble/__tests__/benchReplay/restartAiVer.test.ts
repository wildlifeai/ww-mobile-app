import { createBleSession, BleSession } from '../../session/createBleSession'
import { AI_REPLY_BACKSTOP_MS, commandRegistry } from '../../protocol/commandRegistry'
import { benchFixture, replayCamera } from '../../../../tests/setup/helpers/bleReplay'

jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

/**
 * What Update software sends to restart the AI processor into an image and
 * read it back: useFirmwareUpdate's restartCamera, then readCamera, with their
 * waits (20 s for the Sleep, 15 s for the Wake). Both are callbacks inside the
 * hook, so the steps are written out here.
 */
const restartAndRead = async (session: BleSession) => {
    await session.execute(() => commandRegistry.aireset())
    await session.execute(() => commandRegistry.aidpd())
    const restarted = (await session.waitForSleep(20_000)) && (await session.waitForWake(15_000))
    const version = await session.execute(() => commandRegistry.aiver())
    const slots = await session.execute(() => commandRegistry.slots())
    return { restarted, version, running: slots.running }
}

/**
 * ww-hardware #88: the app's `AI ver` reaches the nRF while it is still setting
 * the AI processor's clock after the wake. BLE 0.30.63 dropped it without a
 * word, and only the app's resend was answered: 8 s later on the bench, 40 s
 * since #615, which waits for the BLE processor's reply or "AI processor not
 * responding" first. 0.30.64 holds it and answers it first time. The app reads the right line out of both: the version comes after the
 * wake's own self-test line, never instead of it.
 */
describe("Update software's restart and read, replayed from the bench (ww-hardware #88)", () => {
    it('on BLE 0.30.64, reads the version from the one AI ver', async () => {
        const camera = replayCamera(benchFixture(__dirname, 'restart-ai-ver-held-ble-0.30.64-cnkw.txt'))

        const read = await camera.play(() => restartAndRead(createBleSession(camera.peripheral)))

        expect(read).toEqual({ restarted: true, version: 'WW500_C02 01:36:23 Nov 28 2026', running: 'RP3 (day/colour)' })
        expect(camera.timeline.filter(e => e.text === 'AI ver')).toHaveLength(1)
    })

    it('on BLE 0.30.63, which drops it, reads the version from the resend past the backstop', async () => {
        const camera = replayCamera(benchFixture(__dirname, 'restart-ai-ver-dropped-ble-0.30.63-cnkw.txt'))

        const read = await camera.play(() => restartAndRead(createBleSession(camera.peripheral)))

        expect(read).toEqual({ restarted: true, version: 'WW500_C02 01:36:22 Nov 28 2026', running: 'HM0360 (night/IR)' })
        expect(camera.at('> AI ver', 2) - camera.at('> AI ver')).toBe(AI_REPLY_BACKSTOP_MS)
    })
})
