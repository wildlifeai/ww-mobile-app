import AsyncStorage from '@react-native-async-storage/async-storage'

import {
    capturePauseNote,
    CapturePauseSession,
    forgetCapturePause,
    restoreCapturePauseOnConnect,
    withCapturePause,
} from '../capturePause'

// A real in-memory store rather than the global jest.fn() mock, as the hold
// tests use: `restoreMocks: true` strips the global mock's implementations
// between tests, so a value written in one step reads back as null in the next.
jest.mock('@react-native-async-storage/async-storage', () => {
    const store = new Map<string, string>()
    return {
        __esModule: true,
        default: {
            setItem: async (key: string, value: string) => { store.set(key, value) },
            getItem: async (key: string) => store.get(key) ?? null,
            removeItem: async (key: string) => { store.delete(key) },
            clear: async () => { store.clear() },
        },
    }
})
jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))
import type { CommandContext } from '../../protocol/commandRegistry'
import { commandRegistry } from '../../protocol/commandRegistry'

/**
 * #684: the camera drops an `AI capture` that arrives during its own motion or
 * time-lapse burst (Seeed issue 321), so the app's photos run with op7 and op11
 * at 0 and both go back after. A deployed camera left with op11 at 0 takes no
 * photos, so every way the write back could be lost is a test here, and so is
 * every way it could land over a value that is not ours.
 */
describe('capturePause', () => {
    const DEVICE = 'dev_a'
    const PHOTO = 'AI capture 1 500'
    const PUT_BACK = 'Motion detection and time-lapse put back after an interrupted photo'

    /**
     * A camera whose op7 and op11 read the values given and move with every
     * setop that lands, recording each command. `link.up = false` drops the
     * link: every command fails from then on. `loseReplyTo` names a command
     * that reaches the camera and loses its reply.
     */
    const fakeCamera = (op7: string, op11: string, { loseReplyTo }: { loseReplyTo?: string } = {}) => {
        const ops = Array.from({ length: 37 }, () => '0')
        ops[7] = op7
        ops[11] = op11
        const sent: string[] = []
        const link = { up: true }
        const session: CapturePauseSession = {
            getOps: jest.fn(async () => {
                if (!link.up) throw new Error('DEVICE_DISCONNECTED')
                return ops.slice()
            }),
            execute: jest.fn(async <T,>(ctor: () => CommandContext<T>) => {
                if (!link.up) throw new Error('DEVICE_DISCONNECTED')
                const command = ctor().build()
                const setop = /^AI setop (\d+) (\d+)$/.exec(command)
                if (setop) ops[+setop[1]] = setop[2]
                sent.push(command)
                if (command === loseReplyTo) throw new Error('TIMEOUT')
                return true as unknown as T
            }),
        }
        const photo = () => session.execute(() => commandRegistry.capture(1, 500))
        return { session, sent, link, photo, op: (index: number) => ops[index] }
    }

    /** Leave a restore owed: a pause whose link drops during the photos. */
    const dropDuringPhotos = async (op7: string, op11: string) => {
        const camera = fakeCamera(op7, op11)
        await expect(withCapturePause(camera.session, DEVICE, async () => {
            camera.link.up = false
            throw new Error('DEVICE_DISCONNECTED')
        })).rejects.toThrow('DEVICE_DISCONNECTED')
        return camera
    }

    beforeEach(async () => {
        await AsyncStorage.clear()
    })

    it('turns motion detection off for the photos and puts it back after them', async () => {
        const camera = fakeCamera('0', '500')

        await withCapturePause(camera.session, DEVICE, async () => {
            expect([camera.op(7), camera.op(11)]).toEqual(['0', '0'])
            await camera.photo()
        })

        expect(camera.sent).toEqual(['AI setop 11 0', PHOTO, 'AI setop 11 500'])
        // Nothing owed afterwards: the next connection asks the camera nothing.
        const next = fakeCamera('0', '500')
        await expect(restoreCapturePauseOnConnect(next.session, DEVICE)).resolves.toEqual({ outcome: 'none' })
        expect(next.session.getOps).not.toHaveBeenCalled()
    })

    it('turns both off and puts both back when time-lapse is on too', async () => {
        const camera = fakeCamera('900', '500')

        await withCapturePause(camera.session, DEVICE, camera.photo)

        expect(camera.sent).toEqual(['AI setop 7 0', 'AI setop 11 0', PHOTO, 'AI setop 7 900', 'AI setop 11 500'])
    })

    it('writes nothing when both are already off', async () => {
        const camera = fakeCamera('0', '0')

        await withCapturePause(camera.session, DEVICE, camera.photo)

        expect(camera.sent).toEqual([PHOTO])
    })

    it('puts them back when the photos fail, and rejects as the flow did', async () => {
        const camera = fakeCamera('0', '500')
        const failed = new Error('Capture failed after 0 of 1 images: No frame')

        await expect(withCapturePause(camera.session, DEVICE, async () => {
            await camera.photo()
            throw failed
        })).rejects.toBe(failed)

        expect(camera.sent).toEqual(['AI setop 11 0', PHOTO, 'AI setop 11 500'])
        expect(camera.op(11)).toBe('500')
    })

    it('owes the values when the link drops, and the next connection writes them back first', async () => {
        await dropDuringPhotos('0', '500')

        const reconnected = fakeCamera('0', '0')
        const restore = await restoreCapturePauseOnConnect(reconnected.session, DEVICE)

        expect(restore).toEqual({ outcome: 'restored' })
        expect(capturePauseNote(restore)).toBe(PUT_BACK)
        expect(reconnected.sent).toEqual(['AI setop 11 500'])

        // Paid once.
        const later = fakeCamera('0', '500')
        await restoreCapturePauseOnConnect(later.session, DEVICE)
        expect(later.session.getOps).not.toHaveBeenCalled()
    })

    it('leaves a value set since the drop alone, and owes nothing after', async () => {
        await dropDuringPhotos('0', '500')

        // A deployment, the console or Device Settings set op11 in between.
        const reconnected = fakeCamera('0', '1000')
        const restore = await restoreCapturePauseOnConnect(reconnected.session, DEVICE)

        expect(restore).toEqual({ outcome: 'set_since' })
        expect(capturePauseNote(restore)).toBeNull()
        expect(reconnected.sent).toEqual([])
        expect(reconnected.op(11)).toBe('1000')

        const later = fakeCamera('0', '0')
        await restoreCapturePauseOnConnect(later.session, DEVICE)
        expect(later.session.getOps).not.toHaveBeenCalled()
    })

    it('writes back only the op still at 0 when the other has been set since', async () => {
        await dropDuringPhotos('900', '500')

        const reconnected = fakeCamera('0', '1000')
        await restoreCapturePauseOnConnect(reconnected.session, DEVICE)

        expect(reconnected.sent).toEqual(['AI setop 7 900'])
    })

    it('keeps the values owed when the write back on connection fails too', async () => {
        await dropDuringPhotos('0', '500')

        const dropsAgain = fakeCamera('0', '0')
        dropsAgain.link.up = false
        const restore = await restoreCapturePauseOnConnect(dropsAgain.session, DEVICE)
        expect(restore).toEqual({ outcome: 'failed', reason: 'DEVICE_DISCONNECTED' })
        expect(capturePauseNote(restore)).toBe('Motion detection and time-lapse not put back after an interrupted photo: DEVICE_DISCONNECTED')

        const third = fakeCamera('0', '0')
        await restoreCapturePauseOnConnect(third.session, DEVICE)
        expect(third.sent).toEqual(['AI setop 11 500'])
    })

    it('puts back a value owed from before when the next pause comes first', async () => {
        await dropDuringPhotos('0', '500')

        // Reconnected from the Engineer Console, which writes nothing on
        // connecting: the camera still reads the pause's 0.
        const camera = fakeCamera('0', '0')
        await withCapturePause(camera.session, DEVICE, camera.photo)

        expect(camera.sent).toEqual([PHOTO, 'AI setop 11 500'])
        const later = fakeCamera('0', '500')
        await restoreCapturePauseOnConnect(later.session, DEVICE)
        expect(later.session.getOps).not.toHaveBeenCalled()
    })

    it('owes the value from before the zeroing, so a write whose reply was lost is still put back', async () => {
        const camera = fakeCamera('0', '500', { loseReplyTo: 'AI setop 11 0' })

        await withCapturePause(camera.session, DEVICE, camera.photo)

        expect(camera.sent).toEqual(['AI setop 11 0', PHOTO, 'AI setop 11 500'])
        expect(camera.op(11)).toBe('500')
    })

    it('takes the photos anyway when the op table cannot be read, and writes nothing', async () => {
        const camera = fakeCamera('0', '500')
        jest.mocked(camera.session.getOps).mockRejectedValueOnce(new Error('TIMEOUT'))

        await withCapturePause(camera.session, DEVICE, camera.photo)

        expect(camera.sent).toEqual([PHOTO])
    })

    it('forgets what is owed for a flow that writes op7 or op11 for good', async () => {
        await dropDuringPhotos('0', '500')

        // Stop Monitoring's quiesce, a reset or a deployment: its 0 stands.
        await forgetCapturePause(DEVICE)

        const reconnected = fakeCamera('0', '0')
        await expect(restoreCapturePauseOnConnect(reconnected.session, DEVICE)).resolves.toEqual({ outcome: 'none' })
        expect(reconnected.session.getOps).not.toHaveBeenCalled()
    })

    it('is one pause when a pause runs inside another on the same camera', async () => {
        const camera = fakeCamera('0', '500')

        await withCapturePause(camera.session, DEVICE, () => withCapturePause(camera.session, DEVICE, camera.photo))

        expect(camera.sent).toEqual(['AI setop 11 0', PHOTO, 'AI setop 11 500'])
    })
})
