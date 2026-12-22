import { testModeBitsHold, MdIntervalHoldSession } from '../mdIntervalHold'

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
import type { CommandContext } from '../../protocol/commandRegistry'
import { bleEventBus } from '../../protocol/eventBus'
import { DeviceSignal } from '../../protocol/deviceSignals'

// eslint-disable-next-line no-bitwise
const SKIP_FILES = (bits: number) => bits | 8

/**
 * op18 = 8 makes the camera save no photo files. A motion test raises it, and
 * a link dropped mid-test used to leave it raised with nothing owed, so a
 * camera put back on the shelf woke on motion and saved nothing (#705). It is
 * now held like op11: owed on disk before the raise, paid by the next flow.
 */
describe('testModeBitsHold', () => {
    const DEVICE = 'dev_op18'

    const fakeDevice = (op18: string) => {
        const ops = Array.from({ length: 18 }, () => '0')
        ops.push(op18)
        const writes: string[] = []
        const session: MdIntervalHoldSession = {
            getOps: jest.fn(async () => ops.slice()),
            execute: jest.fn(async <T,>(ctor: () => CommandContext<T>) => {
                const command = ctor().build()
                const setop = /^AI setop 18 (\d+)$/.exec(command)
                if (setop) ops[18] = setop[1]
                writes.push(command)
                return true as unknown as T
            }),
        }
        return { session, writes, ops }
    }

    const dropLink = () =>
        bleEventBus.emitEvent({ type: 'DEVICE_SIGNAL', signal: DeviceSignal.DISCONNECT, deviceId: DEVICE, ts: Date.now() } as any)

    beforeEach(() => testModeBitsHold.clear())

    it('sets bit 3 over the bits already there and puts the original back', async () => {
        const device = fakeDevice('1')
        expect(await testModeBitsHold.acquire(device.session, DEVICE, SKIP_FILES)).toBe(true)
        expect(device.writes).toEqual(['AI setop 18 9'])

        await testModeBitsHold.release(device.session, DEVICE)
        expect(device.writes).toEqual(['AI setop 18 9', 'AI setop 18 1'])
    })

    it('leaves the restore owed through a dropped link, and the next flow pays it', async () => {
        const device = fakeDevice('0')
        await testModeBitsHold.acquire(device.session, DEVICE, SKIP_FILES)
        dropLink()

        // The camera slept with op18 = 8; the next motion test finds it still there
        testModeBitsHold.clear()
        const later = fakeDevice('8')
        await testModeBitsHold.restorePending(later.session, DEVICE)
        expect(later.writes).toEqual(['AI setop 18 0'])
    })

    it('a test that starts on a stuck camera still puts back 0, not the 8 it found', async () => {
        const device = fakeDevice('0')
        await testModeBitsHold.acquire(device.session, DEVICE, SKIP_FILES)
        dropLink()

        const later = fakeDevice('8')
        await testModeBitsHold.acquire(later.session, DEVICE, SKIP_FILES)
        await testModeBitsHold.release(later.session, DEVICE)
        expect(later.writes).toEqual(['AI setop 18 0'])
    })

    it('forgets what is owed when a deployment resets the camera', async () => {
        const device = fakeDevice('0')
        await testModeBitsHold.acquire(device.session, DEVICE, SKIP_FILES)
        dropLink()
        await testModeBitsHold.forget(DEVICE)

        const later = fakeDevice('0')
        await testModeBitsHold.restorePending(later.session, DEVICE)
        expect(later.writes).toEqual([])
    })
})
