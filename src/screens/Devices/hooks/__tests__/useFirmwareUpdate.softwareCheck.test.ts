import { act, renderHook } from '@testing-library/react-native'

import { CHECK_TIMEOUT_MS, useFirmwareUpdate } from '../useFirmwareUpdate'
import { createBleSession } from '../../../../ble/session/createBleSession'
import { AI_NOT_ANSWERING_MSG } from '../../../../ble/protocol/commandRegistry'

/**
 * What Update software's check asks the camera: each thing once, nothing the
 * plan does not need, and never for longer than CHECK_TIMEOUT_MS.
 */

jest.mock('react-native-ble-manager', () => ({ __esModule: true, default: {} }))
jest.mock('../../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))
jest.mock('../../../../ble/session/createBleSession', () => ({ createBleSession: jest.fn() }))
jest.mock('../../../../ble/protocol/fileTransfer', () => ({ runFileTransferPipeline: jest.fn() }))
jest.mock('../../../../ble/workflows/configVerification', () => ({ verifyConfigDefaults: jest.fn() }))
jest.mock('../../../../services/DfuService', () => ({ DfuService: { startDFU: jest.fn() } }))
jest.mock('../../../../services/FirmwareService', () => ({ __esModule: true, default: {} }))
jest.mock('../../../../services/ReferenceDataService', () => ({
    __esModule: true,
    default: { getLatestFirmware: jest.fn(async () => null), getActiveFirmwares: jest.fn(async () => []) },
}))
const mockRecord = {
    startedAt: '2026-11-21T03:00:00.000Z', endVariant: 'HM0360', startActiveSlot: 0, startVersion: 'old', sent: 2, flashed: 1,
    images: [{ variant: 'RP3', version: 'new rp3', filename: 'R.IMG' }, { variant: 'HM0360', version: 'new hm', filename: 'H.IMG' }],
}
jest.mock('../../../../services/himaxUpdateRecord', () => ({
    himaxUpdateRecord: { load: jest.fn(async () => mockRecord), clear: jest.fn() },
}))
jest.mock('../../../../hooks/useBle', () => ({ useBle: () => ({ connectDevice: jest.fn(), disconnectDevice: jest.fn() }) }))
jest.mock('../../../../redux', () => ({ useAppDispatch: () => jest.fn() }))
jest.mock('expo-keep-awake', () => ({ activateKeepAwakeAsync: jest.fn(async () => {}), deactivateKeepAwake: jest.fn() }))

const AI = 'WW500_C02 20:56:14 Dec 30 2026'
const device = { id: 'AA:BB', name: 'WILD-AAAA', connected: true } as any

/** A session answering from `replies`; a command without one is silent until its signal aborts */
const camera = (replies: Record<string, unknown>) => {
    const sent: string[] = []
    ;(createBleSession as jest.Mock).mockReturnValue({
        execute: (build: any, options?: { signal?: AbortSignal }) => {
            if (options?.signal?.aborted) return Promise.reject(new Error('Command cancelled before enqueue'))
            const line: string = build().build()
            sent.push(line)
            if (line in replies) {
                const reply = replies[line]
                return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply)
            }
            return new Promise((_, reject) => {
                options?.signal?.addEventListener('abort', () => reject(new Error('Command cancelled')))
            })
        },
    })
    return sent
}

const ANSWERS = {
    battery: 80,
    ver: '00.30.66',
    'AI ver': AI,
    'AI slots': { activeSlot: 0, running: 'RP3 (day/colour)', slotA: 'RP3 (day/colour)', slotB: 'HM0360 (night/IR)', autoSwitch: false },
    'AI dir': ['0 dirs, 0 files.'],
}
const settle = () => act(async () => { await jest.advanceTimersByTimeAsync(0) })

describe("Update software's check", () => {
    beforeEach(() => { jest.useFakeTimers() })
    afterEach(() => { jest.useRealTimers() })

    it('asks for the battery and each version once, and no file list', async () => {
        const sent = camera(ANSWERS)
        const { result } = await renderHook(() => ({
            ble: useFirmwareUpdate({ target: 'ble', device, forSoftwareUpdate: true }),
            ai: useFirmwareUpdate({ target: 'himax', device, forSoftwareUpdate: true }),
        }))
        await settle()
        expect(result.current.ble.isPreflightDone && result.current.ai.isPreflightDone).toBe(true)
        expect([...sent].sort()).toEqual(['AI slots', 'AI ver', 'battery', 'ver'])
    })

    it("still reads the card and the Bluetooth version for the Engineer Console's update", async () => {
        const sent = camera(ANSWERS)
        await renderHook(() => useFirmwareUpdate({ target: 'himax', device }))
        await settle()
        expect(sent).toEqual(['battery', 'AI ver', 'ver', 'AI dir', 'AI slots'])
    })

    it('ends after 30 s with a silent camera, and keeps the record of a half-done update', async () => {
        const sent = camera({})
        const { result } = await renderHook(() => useFirmwareUpdate({ target: 'himax', device, forSoftwareUpdate: true }))
        await act(async () => { await jest.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS - 1) })
        expect(result.current.isPreflightDone).toBe(false)
        await act(async () => { await jest.advanceTimersByTimeAsync(1) })
        expect(result.current.isPreflightDone).toBe(true)
        expect(result.current.previousVersion).toBeNull()
        expect(result.current.updateRecord).toEqual(mockRecord)
        expect(sent).toEqual(['AI ver'])
    })

    it('does not ask a hung AI processor for its slots too', async () => {
        const hung = Object.assign(new Error(AI_NOT_ANSWERING_MSG), { aiNotResponding: true })
        const sent = camera({ ...ANSWERS, 'AI ver': hung })
        const { result } = await renderHook(() => useFirmwareUpdate({ target: 'himax', device, forSoftwareUpdate: true }))
        await settle()
        expect(result.current.isPreflightDone).toBe(true)
        expect(sent).toEqual(['AI ver'])
    })

    it("forgets the last version when a later check is not answered", async () => {
        camera(ANSWERS)
        const { result } = await renderHook(() => useFirmwareUpdate({ target: 'himax', device, forSoftwareUpdate: true }))
        await settle()
        expect(result.current.previousVersion).toBe(AI)

        camera({})
        await act(async () => { result.current.rerunPreflight() })
        await act(async () => { await jest.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS) })
        expect(result.current.isPreflightDone).toBe(true)
        expect(result.current.previousVersion).toBeNull()
    })

    it("starts again when the camera's name changes part way, rather than never ending", async () => {
        camera({})
        const { result, rerender } = await renderHook(
            ({ name }: { name: string }) => useFirmwareUpdate({ target: 'ble', device: { ...device, name }, forSoftwareUpdate: true }),
            { initialProps: { name: 'WILD-AAAA' } })
        camera(ANSWERS)
        await rerender({ name: 'WILD-BBBB' })
        await settle()
        expect(result.current.isPreflightDone).toBe(true)
        expect(result.current.previousVersion).toBe('0.30.66')
    })
})
