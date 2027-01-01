import { act, renderHook, waitFor } from '@testing-library/react-native'

import { useSoftwareUpdate } from '../useSoftwareUpdate'
import type { HimaxUpdateRecord } from '../../../../utils/himaxFirmwareState'

/**
 * #529: Update software runs the steps of `softwarePlan` on the two update
 * hooks, AI image 1, Bluetooth, then the rest of the AI update, and a second
 * tap after a stop picks up from what the camera and the record say.
 */

const RP3 = { id: 'rp3', version: 'WW500_C02 02:53:39 Nov 21 2026', buildDate: 'Nov 21 2026', cameraVariant: 'RP3' }
const HM0360 = { id: 'hm', version: 'WW500_C02 02:53:46 Nov 21 2026', buildDate: 'Nov 21 2026', cameraVariant: 'HM0360' }
const OLD_AI = 'WW500_C02 01:06:33 Oct 31 2026'

const HALF_DONE: HimaxUpdateRecord = {
    startedAt: '2026-11-21T03:00:00.000Z',
    endVariant: 'HM0360',
    startActiveSlot: 0,
    startVersion: OLD_AI,
    images: [
        { variant: 'RP3', version: RP3.version, filename: 'R6B21253.IMG' },
        { variant: 'HM0360', version: HM0360.version, filename: 'H6B21253.IMG' },
    ],
    sent: 1,
    flashed: 1,
}

const mockHooks: Record<'ble' | 'himax', any> = { ble: null, himax: null }
jest.mock('../useFirmwareUpdate', () => ({
    useFirmwareUpdate: ({ target }: { target: 'ble' | 'himax' }) => mockHooks[target],
    firmware83Filename: () => 'NONE.IMG',
}))
const mockKeepAwake = jest.fn(async (_tag?: string) => {})
const mockLetSleep = jest.fn(async (_tag?: string) => {})
jest.mock('expo-keep-awake', () => ({
    activateKeepAwakeAsync: (tag?: string) => mockKeepAwake(tag),
    deactivateKeepAwake: (tag?: string) => mockLetSleep(tag),
}))
jest.mock('../../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

const hook = (extra: Record<string, unknown>) => ({
    isPreflightDone: true,
    isUpdating: false,
    progress: 0,
    phase: 'idle',
    pairProgress: null,
    progressLogs: [],
    fileTransferProgress: null,
    errorMsg: null,
    batteryLevel: 80,
    previousVersion: null,
    latestFirmware: null,
    cameraSlots: null,
    updateRecord: null,
    availableDbFirmwares: [RP3, HM0360],
    sdCardFiles: [],
    startUpdate: jest.fn(async () => true),
    rerunPreflight: jest.fn(),
    ...extra,
})

const device = { id: 'D8:68:DA:FA:4A:3B', connected: true } as any

describe('useSoftwareUpdate', () => {
    beforeEach(() => {
        jest.useRealTimers()
        mockHooks.ble = hook({ previousVersion: '0.30.58', latestFirmware: { version: '0.30.61' } })
        mockHooks.himax = hook({ previousVersion: OLD_AI })
    })

    it('with both behind, writes AI image 1, then Bluetooth, then the rest of the AI update', async () => {
        const calls: string[] = []
        mockHooks.ble.startUpdate = jest.fn(async () => { calls.push('ble'); return true })
        mockHooks.himax.startUpdate = jest.fn(async (options: any) => {
            calls.push(options.stopAfterFirstImage ? 'ai image 1' : 'ai')
            return true
        })

        const { result } = await renderHook(() => useSoftwareUpdate({ device }))
        expect(result.current.plan).toEqual(['ai_first_image', 'ble', 'ai'])

        await act(async () => { await result.current.start() })

        expect(calls).toEqual(['ai image 1', 'ble', 'ai'])
        expect(mockHooks.himax.startUpdate).toHaveBeenCalledWith({ himaxSource: 'download', stopAfterFirstImage: true })
        expect(result.current.state).toBe('complete')
        expect(result.current.progress).toBe(1)
    })

    // #627: the first AI step sends both images and installs image 1, three
    // of the AI update's four stages
    it('gives the first AI step the AI bar up to its first install', async () => {
        let endFirst: (finished: boolean) => void = () => {}
        mockHooks.himax.startUpdate = jest.fn((options: any) => (options.stopAfterFirstImage
            ? new Promise<boolean>(resolve => { endFirst = resolve })
            : Promise.resolve(true)))
        const { result, rerender } = await renderHook(() => useSoftwareUpdate({ device }))

        let run: Promise<void> = Promise.resolve()
        await act(async () => { run = result.current.start() })
        await waitFor(() => expect(mockHooks.himax.startUpdate).toHaveBeenCalled())

        mockHooks.himax = { ...mockHooks.himax, isUpdating: true, progress: 0, pairProgress: { total: 2, onCard: 0, done: 0 } }
        await rerender({})
        // Both sent: half the AI bar, two thirds of this step's share
        mockHooks.himax = { ...mockHooks.himax, progress: 0.5, pairProgress: { total: 2, onCard: 2, done: 0 } }
        await rerender({})
        expect(result.current.progress).toBeCloseTo((0.5 / 0.75) / 3)

        await act(async () => {
            endFirst(true)
            await run
        })
        expect(result.current.state).toBe('complete')
    })

    it('runs only the step that is behind', async () => {
        mockHooks.himax = hook({ previousVersion: HM0360.version, cameraSlots: null })

        const { result } = await renderHook(() => useSoftwareUpdate({ device }))
        expect(result.current.plan).toEqual(['ble'])

        await act(async () => { await result.current.start() })

        expect(mockHooks.ble.startUpdate).toHaveBeenCalledTimes(1)
        expect(mockHooks.himax.startUpdate).not.toHaveBeenCalled()
    })

    it('stops at a failed step, and a second tap reads the camera again and picks up from the record', async () => {
        mockHooks.ble.startUpdate = jest.fn(async () => false)
        mockHooks.ble.errorMsg = 'Bootloader not found'

        const { result, rerender } = await renderHook(() => useSoftwareUpdate({ device }))
        await act(async () => { await result.current.start() })

        expect(result.current.state).toBe('failed')
        expect(result.current.errorMsg).toBe('Bootloader not found')

        // Image 1 went in before the Bluetooth step failed: the AI processor no
        // longer answers the old Bluetooth processor, and the record says half done
        mockHooks.ble.startUpdate = jest.fn(async () => true)
        mockHooks.himax = hook({ previousVersion: null, updateRecord: HALF_DONE })
        await rerender({})
        expect(result.current.plan).toEqual(['ble', 'ai'])

        await act(async () => { await result.current.start() })

        expect(mockHooks.ble.rerunPreflight).toHaveBeenCalled()
        expect(mockHooks.himax.rerunPreflight).toHaveBeenCalled()
        expect(mockHooks.ble.startUpdate).toHaveBeenCalledTimes(1)
        expect(mockHooks.himax.startUpdate).toHaveBeenCalledWith({ himaxSource: 'download', stopAfterFirstImage: false })
        expect(result.current.state).toBe('complete')
    })
    // Victor's phone, 1 January 2027: the camera dropped during the check, and
    // the screen said "Checking the camera" for as long as it was open
    it('says the camera disconnected, not that it is still checking', async () => {
        mockHooks.ble = hook({ isPreflightDone: false })
        mockHooks.himax = hook({ isPreflightDone: false })
        const { result, rerender } = await renderHook(
            ({ connected }: { connected: boolean }) => useSoftwareUpdate({ device: { ...device, connected } }),
            { initialProps: { connected: true } })
        expect(result.current.check).toBe('checking')

        await rerender({ connected: false })
        expect(result.current.check).toBe('disconnected')
    })

    it.each([
        ['neither version', null, null],
        ['no Bluetooth version', null, HM0360.version],
        ['no AI version', '0.30.61', null],
        ['no AI version, with the Bluetooth firmware behind', '0.30.58', null],
    ])('with %s, says it got no answer and plans nothing', async (_case, bleVersion, aiVersion) => {
        mockHooks.ble = hook({ previousVersion: bleVersion, latestFirmware: { version: '0.30.61' } })
        mockHooks.himax = hook({ previousVersion: aiVersion })
        const { result } = await renderHook(() => useSoftwareUpdate({ device }))
        expect(result.current.check).toBe('no_answer')
        expect(result.current.plan).toEqual([])

        await act(async () => { result.current.checkAgain() })
        expect(mockHooks.ble.rerunPreflight).toHaveBeenCalledTimes(1)
        expect(mockHooks.himax.rerunPreflight).toHaveBeenCalledTimes(1)
    })

    it('still finishes a half-done update when the AI processor does not answer', async () => {
        mockHooks.himax = hook({ previousVersion: null, updateRecord: HALF_DONE })
        const { result } = await renderHook(() => useSoftwareUpdate({ device }))
        expect(result.current.check).toBe('read')
        expect(result.current.plan).toEqual(['ble', 'ai'])
    })

    it('a retry the camera does not answer fails, rather than reading up to date', async () => {
        mockHooks.himax.startUpdate = jest.fn(async () => false)
        const { result, rerender } = await renderHook(() => useSoftwareUpdate({ device }))
        await act(async () => { await result.current.start() })
        expect(result.current.state).toBe('failed')

        mockHooks.ble = hook({ previousVersion: null })
        mockHooks.himax = hook({ previousVersion: null })
        await rerender({})
        await act(async () => { await result.current.start() })
        expect(result.current.state).toBe('failed')
        expect(result.current.errorMsg).toMatch(/did not answer/)
    })

    it('keeps the screen on while it checks, and lets it sleep once read', async () => {
        mockKeepAwake.mockClear()
        mockLetSleep.mockClear()
        mockHooks.ble = hook({ isPreflightDone: false })
        const { rerender } = await renderHook(() => useSoftwareUpdate({ device }))
        expect(mockKeepAwake).toHaveBeenCalledWith('software-update')
        expect(mockLetSleep).not.toHaveBeenCalled()

        mockHooks.ble = hook({ previousVersion: '0.30.61', latestFirmware: { version: '0.30.61' } })
        await rerender({})
        expect(mockLetSleep).toHaveBeenCalledWith('software-update')
    })
})
