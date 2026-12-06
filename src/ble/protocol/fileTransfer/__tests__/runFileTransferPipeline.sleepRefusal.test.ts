import { runFileTransferPipeline } from '../runFileTransferPipeline'
import { MAX_PAYLOAD_BYTES } from '../fileTransferTypes'
import { selfTestCache } from '../../selfTestCache'
import { writeBinaryToDevice } from '../../../transport'
import { bleTransport } from '../../bleTransportController'
import { bleEventBus } from '../../eventBus'
import { DeviceSignal } from '../../deviceSignals'
import { BLE_PROTOCOL_TIMINGS } from '../../protocolConstants'
import { activateKeepAwakeAsync } from 'expo-keep-awake'
import BleManager from 'react-native-ble-manager'
import { NativeEventEmitter } from 'react-native'

jest.mock('../../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))
jest.mock('react-native-ble-manager', () => ({ __esModule: true, default: { requestConnectionPriority: jest.fn() } }))
jest.mock('expo-keep-awake', () => ({ activateKeepAwakeAsync: jest.fn(), deactivateKeepAwake: jest.fn() }))
jest.mock('../../../transport', () => ({ writeBinaryToDevice: jest.fn() }))
jest.mock('../../runCommandPipeline', () => ({ runCommandPipeline: jest.fn() }))
jest.mock('../../bleTransportController', () => ({
    bleTransport: { isBusy: jest.fn(), acquireLock: jest.fn(), releaseLock: jest.fn(), enqueue: jest.fn() },
}))

const PERIPHERAL = { id: 'AA:BB:CC:DD:EE:FF', connected: true } as any
const FILE_START = 7
const FILE_DATA = 8
const FILE_END = 9
// A reading above the floor, so no `ver` is sent
const BLE = '00.30.63'
// Spelled out, not imported, so a change to either is a deliberate one
const SLEEP_TEXT = 'The camera went to sleep before it could take the file. Try again.'
const CARD_TEXT = 'The camera could not open the file on its SD card. Check the card is in, then power cycle the camera.'

const write = writeBinaryToDevice as jest.Mock
const fileOf = (packets: number) => new Uint8Array(packets * MAX_PAYLOAD_BYTES).fill(0x5a)
const say = (line: string) => bleEventBus.emitEvent({ type: 'TEXT_LINE', deviceId: PERIPHERAL.id, line, ts: Date.now() })
const sleep = () => bleEventBus.emitEvent({ type: 'DEVICE_SIGNAL', signal: DeviceSignal.SLEEP, deviceId: PERIPHERAL.id, ts: Date.now() })

/**
 * A camera whose AI processor refuses the first `refusals` FILE_STARTs with
 * `ftx err 6`, as Seeed `dev` 56870445 does once it has begun to sleep and
 * unmounted the card (#555), and takes the file after that, or answers the
 * next FILE_START with `then`. `sleepAt` says whether its Sleep reaches the
 * app before the refusal is handled or a moment after; `never` sends none.
 * With `selfTest`, each refused FILE_START wakes the camera as on the wire
 * (WILD-JEI5, 3 Dec 2026): the provisional reading `Error bits = 0x8000`
 * comes before the refusal and the final one after it. Returns the packet
 * types written, in order, and when each FILE_START went out.
 */
function camera({ refusals, sleepAt, selfTest, then }: {
    refusals: number
    sleepAt: 'with_refusal' | 'after' | 'never'
    selfTest?: string
    then?: string
}) {
    const types: number[] = []
    const startedAt: number[] = []
    let refused = 0
    write.mockImplementation(async (_peripheral: unknown, packet: Uint8Array) => {
        types.push(packet[0])
        if (packet[0] === FILE_START) {
            startedAt.push(Date.now())
            if (refused < refusals) {
                refused++
                if (selfTest) say('Error bits = 0x8000')
                if (sleepAt === 'with_refusal') sleep()
                // Scheduled first: the refusal can throw out of the emitter
                if (sleepAt === 'after') setTimeout(sleep, 50)
                try {
                    say('ftx err 6')
                } finally {
                    if (selfTest) say(`Error bits = ${selfTest}`)
                }
                return
            }
            say(then ?? 'ftx ack 0')
        }
        if (packet[0] === FILE_DATA && packet[1] % 4 === 0) say(`ftx ack ${packet[1]}`)
        if (packet[0] === FILE_END) say('ftx done')
    })
    return { types, startedAt, starts: () => types.filter(t => t === FILE_START).length }
}

/** The transfer to its end on the fake clock, which the settle after each Sleep needs: its result, or the error it ended with. */
async function transfer(filename = 'H6B27807.IMG', ms = 5_000): Promise<{ result?: { success: boolean }; error?: any }> {
    const settled = runFileTransferPipeline(PERIPHERAL, { filename, data: fileOf(8), bleFirmwareVersion: BLE })
        .then(result => ({ result }), (error: unknown) => ({ error }))
    await jest.advanceTimersByTimeAsync(ms)
    return settled
}

beforeEach(() => {
    jest.resetAllMocks()
    ;(NativeEventEmitter.prototype.addListener as jest.Mock).mockReturnValue({ remove: jest.fn() })
    ;(bleTransport.isBusy as jest.Mock).mockReturnValue(false)
    ;(bleTransport.enqueue as jest.Mock).mockImplementation((run: (signal: AbortSignal) => Promise<unknown>) => run(new AbortController().signal))
    ;(activateKeepAwakeAsync as jest.Mock).mockResolvedValue(undefined)
    ;(BleManager.requestConnectionPriority as jest.Mock).mockResolvedValue(undefined)
    selfTestCache.clear()
})

describe('runFileTransferPipeline, a file refused as the camera goes to sleep (#555)', () => {
    it('starts the file again after the Sleep that came with the refusal', async () => {
        const cam = camera({ refusals: 1, sleepAt: 'with_refusal' })

        const { result } = await transfer()

        expect(result?.success).toBe(true)
        expect(cam.starts()).toBe(2)
        expect(cam.types[cam.types.length - 1]).toBe(FILE_END)
        // Once the camera has had time to enter DPD, as before any command after a Sleep
        expect(cam.startedAt[1] - cam.startedAt[0]).toBe(BLE_PROTOCOL_TIMINGS.SLEEP_SETTLE_MS)
    })

    it('waits for a Sleep that follows the refusal, then starts the file again', async () => {
        const cam = camera({ refusals: 1, sleepAt: 'after' })

        const { result } = await transfer()

        expect(result?.success).toBe(true)
        expect(cam.starts()).toBe(2)
        expect(cam.startedAt[1] - cam.startedAt[0]).toBe(50 + BLE_PROTOCOL_TIMINGS.SLEEP_SETTLE_MS)
    })

    it.each([1, 2, 3])('starts it again after each of %i refusals, and takes the file', async (refusals) => {
        const cam = camera({ refusals, sleepAt: 'after' })

        const { result } = await transfer()

        expect(result?.success).toBe(true)
        expect(cam.starts()).toBe(refusals + 1)
    })

    it('starts it again three times at most, and the last refusal says what to do in words', async () => {
        const cam = camera({ refusals: 5, sleepAt: 'with_refusal' })

        const { error } = await transfer()

        expect(error).toMatchObject({
            reason: 'DEVICE_ERROR',
            errorCode: 6,
            message: `${SLEEP_TEXT} (ftx err 6)`,
        })
        expect(cam.starts()).toBe(4)
    })

    it('gives up at once when a start after the Sleep is refused for another reason', async () => {
        const cam = camera({ refusals: 1, sleepAt: 'with_refusal', then: 'ftx err 5' })

        const { error } = await transfer()

        expect(error).toMatchObject({ reason: 'DEVICE_ERROR', errorCode: 5 })
        expect(cam.starts()).toBe(2)
    })

    it('does not start it again without a Sleep', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
        try {
            const cam = camera({ refusals: 1, sleepAt: 'never' })

            const { error } = await transfer('H6B27807.IMG', 16_000)

            expect(error).toMatchObject({ reason: 'DEVICE_ERROR', errorCode: 6 })
            expect(cam.starts()).toBe(1)
        } finally {
            jest.useRealTimers()
        }
    })
})

describe('runFileTransferPipeline, the words for the last ftx err 6 (#602)', () => {
    const refusedEveryTime = async (selfTest?: string) => {
        camera({ refusals: 4, sleepAt: 'with_refusal', selfTest })
        const { error } = await transfer('R6B28136.IMG')
        return (error as { message: string }).message
    }

    it('blames the card when the final self-test has bit 11 (no SD card)', async () => {
        selfTestCache.record(PERIPHERAL.id, 0x0800)
        expect(await refusedEveryTime()).toBe(`${CARD_TEXT} (ftx err 6)`)
    })

    it('blames the card when the resend wake sends its provisional reading before the refusal', async () => {
        // The order WILD-JEI5 sent with no card: 0x8000, ftx err 6, 0x0800, on each wake
        expect(await refusedEveryTime('0x0800')).toBe(`${CARD_TEXT} (ftx err 6)`)
    })

    it('says the camera went to sleep when the final self-test found the card', async () => {
        selfTestCache.record(PERIPHERAL.id, 0x0000)
        expect(await refusedEveryTime()).toBe(`${SLEEP_TEXT} (ftx err 6)`)
    })

    it('says the camera went to sleep when each wake ends with the card found', async () => {
        expect(await refusedEveryTime('0x0000')).toBe(`${SLEEP_TEXT} (ftx err 6)`)
    })

    it('does not blame the card on a provisional reading, which cannot know bit 11', async () => {
        selfTestCache.record(PERIPHERAL.id, 0x8800)
        expect(await refusedEveryTime()).toBe(`${SLEEP_TEXT} (ftx err 6)`)
    })

    it('says the camera went to sleep when no self-test has been heard', async () => {
        expect(await refusedEveryTime()).toBe(`${SLEEP_TEXT} (ftx err 6)`)
    })
})

describe('runFileTransferPipeline, an ftx err 6 from a camera with no SD card', () => {
    it('fails at once with the card words when the last final self-test has bit 11, and starts nothing again', async () => {
        selfTestCache.record(PERIPHERAL.id, 0x0800)
        const cam = camera({ refusals: 4, sleepAt: 'with_refusal' })

        const { error } = await transfer()

        expect(error).toMatchObject({ reason: 'DEVICE_ERROR', errorCode: 6, noSdCard: true, message: `${CARD_TEXT} (ftx err 6)` })
        expect(cam.starts()).toBe(1)
    })

    it('fails without waiting for a Sleep', async () => {
        selfTestCache.record(PERIPHERAL.id, 0x0800)
        const cam = camera({ refusals: 4, sleepAt: 'never' })

        // Well inside SLEEP_REFUSAL_WAIT_MS and the 500 ms settle
        const { error } = await transfer('H6B27807.IMG', 100)

        expect(error).toMatchObject({ errorCode: 6, noSdCard: true })
        expect(cam.starts()).toBe(1)
    })

    it('stops restarting once a final reading after a refusal reports no card', async () => {
        // No reading before the first FILE_START; each refused one wakes the
        // camera, whose final reading (0x0800) follows the refusal
        const cam = camera({ refusals: 4, sleepAt: 'with_refusal', selfTest: '0x0800' })

        const { error } = await transfer()

        expect(error).toMatchObject({ noSdCard: true, message: `${CARD_TEXT} (ftx err 6)` })
        expect(cam.starts()).toBe(2)
    })

    it('still restarts when only a provisional reading has bit 11', async () => {
        selfTestCache.record(PERIPHERAL.id, 0x8800)
        const cam = camera({ refusals: 1, sleepAt: 'with_refusal' })

        const { result } = await transfer()

        expect(result?.success).toBe(true)
        expect(cam.starts()).toBe(2)
    })
})
