import { createBleSession, BleSession } from '../../session/createBleSession'
import { commandRegistry } from '../../protocol/commandRegistry'
import { benchFixture, replayCamera } from '../../../../tests/setup/helpers/bleReplay'

jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

/**
 * What Update software reads back after a file transfer: useFirmwareUpdate's
 * readCamera, `AI ver` then `AI slots`. It is a callback inside the hook, so
 * the two steps are written out here.
 */
const readCamera = async (session: BleSession) => {
    const version = await session.execute(() => commandRegistry.aiver())
    const slots = await session.execute(() => commandRegistry.slots())
    return { version, slots, answeredAt: Date.now() }
}

/**
 * `AI NACK` is not an answer (#647). The BLE processor sends it on any I2C
 * address NACK, here an `AI slots` that crossed the AI processor's Sleep, then
 * wakes the AI processor and sends the command again, and the reply follows.
 * Until #647 `AI info` ended on it, and Start Monitoring blamed the SD card.
 */
describe('AI NACK, replayed from the bench (#647)', () => {
    it('waits past it for the reply to the command the BLE processor sent again', async () => {
        const camera = replayCamera(benchFixture(__dirname, 'ai-nack-then-reply-ble-0.30.64-rkdd.txt'))
        const started = Date.now()

        const read = await camera.play(() => readCamera(createBleSession(camera.peripheral)))

        expect(read.version).toBe('WW500_C02 03:12:41 Nov 30 2026')
        expect(read.slots).toEqual({
            activeSlot: 0, running: 'RP3 (day/colour)', slotA: 'RP3 (day/colour)', slotB: 'unknown', autoSwitch: false,
        })
        // Sent once, and resolved by the reply as it came, not by a timer
        expect(camera.timeline.filter(e => e.text === 'AI slots')).toHaveLength(1)
        const reply = camera.at('< Active slot *')
        expect(read.answeredAt - started).toBeGreaterThanOrEqual(reply)
        expect(read.answeredAt - started).toBeLessThan(reply + 100)
    })

    it('waits past the Sleep too for `AI info`, as Start Monitoring wakes the camera with it', async () => {
        // The same lines with `AI info` in place of `AI slots`, and the reply
        // RKDD's card gave to `AI info` at 11:45 that day. Until #647 it ended
        // on `AI NACK` and then on `Sleep`, and the checks said the card failed.
        const fixture = benchFixture(__dirname, 'ai-nack-then-reply-ble-0.30.64-rkdd.txt')
            .replace('> AI slots', '> AI info')
            .replace(/< Active slot .*$/m, [
                '< Label: ', '1.150 < Serial No: 0x32316363', '1.160 <   31154688 K total drive space.',
                '1.170 <   31154400 K available.',
            ].join('\n'))
        const camera = replayCamera(fixture)

        const info = await camera.play(async () => {
            const session = createBleSession(camera.peripheral)
            await session.execute(() => commandRegistry.aiver())
            return session.execute(() => commandRegistry.aiinfo())
        })

        expect(info).toEqual({ total: 31154688, free: 31154400 })
        expect(camera.timeline.filter(e => e.text === 'AI info')).toHaveLength(1)
    })
})
