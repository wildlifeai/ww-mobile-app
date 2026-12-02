import { createBleSession } from '../../session/createBleSession'
import { commandRegistry } from '../../protocol/commandRegistry'
import { BLE_PROTOCOL_TIMINGS } from '../../protocol/protocolConstants'
import { benchFixture, replayCamera } from '../../../../tests/setup/helpers/bleReplay'

jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

/**
 * The command queue pauses when the camera says Sleep during a command, and the
 * camera wakes only for the next command. When the pause waited for a Wake, a
 * Sleep that landed while a slow JavaScript thread was still finishing `slots`
 * left every command queued behind it hanging until the link dropped (bench,
 * 3 September 2026); it now lifts itself after SLEEP_SETTLE_MS. WILD-W3CL did
 * the same on 27 Nov 2026: Sleep straight after the op table, and a Wake only
 * once the setdid arrived.
 */
describe('Sleep during a command, replayed from the bench', () => {
    it('holds the command queued behind it for the settle, then sends it, and the camera wakes for it', async () => {
        const camera = replayCamera(benchFixture(__dirname, 'sleep-during-command-w3cl.txt'))
        const session = createBleSession(camera.peripheral)

        // Two callers at once, as when two hooks mount together: setdid queues behind the op table read
        const [ops, cleared] = await camera.play(() => Promise.all([
            session.getOps(),
            session.execute(() => commandRegistry.setdid(null)),
        ]))

        expect(ops).toHaveLength(39)
        expect(cleared).toBe(true)
        const held = camera.at('> AI setdid *') - camera.at('< Sleep')
        expect(held).toBeGreaterThanOrEqual(BLE_PROTOCOL_TIMINGS.SLEEP_SETTLE_MS)
        expect(held).toBeLessThan(BLE_PROTOCOL_TIMINGS.SLEEP_SETTLE_MS + 100)
    })
})
