import AsyncStorage from '@react-native-async-storage/async-storage'
import { act, renderHook } from '@testing-library/react-native'

import { useFirmwareStatus } from '../useFirmwareStatus'
import { AI_NOT_ANSWERING_MSG, CAMERA_BUSY_MSG } from '../../../../ble/protocol/commandRegistry'
import { createBleSession } from '../../../../ble/session/createBleSession'
import ReferenceDataService from '../../../../services/ReferenceDataService'
import type { HimaxUpdateRecord } from '../../../../utils/himaxFirmwareState'
import { bleUpdateWaits } from '../../../../utils/firmwareOrder'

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
jest.mock('../../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))
jest.mock('../../../../ble/session/createBleSession', () => ({ createBleSession: jest.fn() }))
jest.mock('../../../../services/ReferenceDataService', () => ({
    __esModule: true,
    default: { getLatestFirmware: jest.fn(), getLatestHimaxByVariant: jest.fn() },
}))

const build = (cameraVariant: 'RP3' | 'HM0360' | null, version: string) => ({ id: `fw-${version}`, version, cameraVariant }) as any

// WILD-DJZQ on the bench, 9 October 2026: running the 10:09 colour build when
// the dev deploy left the catalogue holding only the 10:56 night build
const RUNNING = 'WW500_C02 10:09:08 Oct  9 2026'
const NIGHT_1056 = build('HM0360', 'WW500_C02 10:56:08 Oct  9 2026')

// The rule itself, with #437's cases that were pinned here on
// `himaxUpdateState`, is tested in utils/__tests__/himaxFirmwareState.test.ts

describe('useFirmwareStatus with one camera\'s build in the catalogue', () => {
    const settle = async () => {
        for (let i = 0; i < 50; i++) await Promise.resolve()
    }

    it('reports the missing camera instead of an update', async () => {
        ;(ReferenceDataService.getLatestFirmware as jest.Mock).mockImplementation(async (type: string) =>
            (type === 'ble' ? build(null, '0.30.57') : NIGHT_1056))
        ;(ReferenceDataService.getLatestHimaxByVariant as jest.Mock).mockImplementation(async (variant: string) =>
            (variant === 'HM0360' ? NIGHT_1056 : null))

        const device = { id: 'AA:BB', connected: true } as any
        const { result } = await renderHook(() => useFirmwareStatus({ device, initialBleVersion: '00.30.57', initialHimaxVersion: RUNNING }))
        await act(async () => { await settle() })

        expect(result.current.statuses.himax).toEqual(expect.objectContaining({
            currentVersion: RUNNING,
            isOutdated: false,
            missingVariant: 'RP3',
        }))
    })
})

/**
 * #374: an update cut short between its two images left the camera on the
 * other camera's latest build, and Firmware Status read "Up to date". The
 * record of the update, on the phone that ran it, now says otherwise.
 */
describe('useFirmwareStatus with an unfinished update on this phone', () => {
    const device = { id: 'AA:BB', connected: true } as any
    const COLOUR_1009 = build('RP3', RUNNING)
    const NIGHT_1009 = build('HM0360', 'WW500_C02 10:09:02 Oct  9 2026')
    const KEY = 'himaxUpdate:pending:AA:BB'
    const record = (sent: number, flashed: number): HimaxUpdateRecord => ({
        startedAt: '2026-10-09T10:49:00.000Z',
        endVariant: 'HM0360',
        startActiveSlot: 1,
        startVersion: 'WW500_C02 10:02:35 Oct  8 2026',
        images: [
            { variant: 'RP3', version: COLOUR_1009.version, filename: 'R6A09A09.IMG' },
            { variant: 'HM0360', version: NIGHT_1009.version, filename: 'H6A09A09.IMG' },
        ],
        sent,
        flashed,
    })
    const settle = async () => {
        for (let i = 0; i < 100; i++) await Promise.resolve()
    }
    const camera = (aiVer: string, slots: string) => {
        const sent: string[] = []
        ;(createBleSession as jest.Mock).mockImplementation(() => ({
            execute: jest.fn(async (make: any) => {
                const cmd = make()
                const line: string = cmd.build()
                sent.push(line)
                if (line === 'ver') return '00.30.57'
                if (line === 'AI ver') return aiVer
                if (line === 'AI slots') {
                    cmd.collect(slots)
                    return cmd.parser()
                }
                throw new Error(`unexpected ${line}`)
            }),
        }))
        return sent
    }

    beforeEach(async () => {
        await AsyncStorage.clear()
        ;(ReferenceDataService.getLatestFirmware as jest.Mock).mockImplementation(async (type: string) =>
            (type === 'ble' ? build(null, '0.30.57') : COLOUR_1009))
        ;(ReferenceDataService.getLatestHimaxByVariant as jest.Mock).mockImplementation(async (variant: string) =>
            (variant === 'RP3' ? COLOUR_1009 : NIGHT_1009))
    })

    it('reads the camera of 9 October as an unfinished update, not up to date', async () => {
        await AsyncStorage.setItem(KEY, JSON.stringify(record(1, 1)))
        const sent = camera(RUNNING, "Active slot 0 running 'RP3 (day/colour)'. Slot A: 'RP3 (day/colour)', Slot B: 'HM0360 (night/IR)'. Auto-switch: off")

        const { result } = await renderHook(() => useFirmwareStatus({ device }))
        await act(async () => { await settle() })

        expect(sent).toEqual(['ver', 'AI ver', 'AI slots'])
        expect(result.current.statuses.himax).toEqual(expect.objectContaining({
            isOutdated: true,
            unfinished: { endVariant: 'HM0360', done: 1, total: 2 },
        }))
    })

    it('says the same on the check that sends nothing, from the record alone (#268)', async () => {
        await AsyncStorage.setItem(KEY, JSON.stringify(record(1, 1)))

        const { result } = await renderHook(() => useFirmwareStatus({ device, initialBleVersion: '00.30.57', initialHimaxVersion: RUNNING }))
        await act(async () => { await settle() })

        expect(createBleSession).not.toHaveBeenCalled()
        expect(result.current.statuses.himax.unfinished).toEqual({ endVariant: 'HM0360', done: 1, total: 2 })
        expect(result.current.statuses.himax.isOutdated).toBe(true)
    })

    it("drops the record once the camera runs the end camera's new build", async () => {
        await AsyncStorage.setItem(KEY, JSON.stringify(record(2, 2)))
        camera(NIGHT_1009.version, "Active slot 1 running 'HM0360 (night/IR)'. Slot A: 'RP3 (day/colour)', Slot B: 'HM0360 (night/IR)'. Auto-switch: off")

        const { result } = await renderHook(() => useFirmwareStatus({ device }))
        await act(async () => { await settle() })

        expect(result.current.statuses.himax).toEqual(expect.objectContaining({ isOutdated: false, unfinished: null }))
        expect(await AsyncStorage.getItem(KEY)).toBeNull()
    })

    // #527, bench of 21 November 2026: an AI processor across Seeed PR 284 with
    // a BLE processor that is not answers no AI command, so the check runs out
    // of time. That is where an AI update stops at image 2, and the record is
    // what releases the Bluetooth update.
    describe('when the AI processor does not answer before the deadline', () => {
        const silentAi = () => {
            ;(createBleSession as jest.Mock).mockImplementation(() => ({
                execute: jest.fn((make: any) => {
                    const line: string = make().build()
                    return line === 'ver' ? Promise.resolve('00.30.58') : new Promise(() => {})
                }),
            }))
        }
        const runOut = async () => {
            await act(async () => { await settle() })
            await act(async () => {
                jest.advanceTimersByTime(30000)
                await settle()
            })
        }

        beforeEach(() => {
            jest.useFakeTimers()
            ;(ReferenceDataService.getLatestFirmware as jest.Mock).mockImplementation(async (type: string) =>
                (type === 'ble' ? build(null, '0.30.61') : COLOUR_1009))
        })
        afterEach(() => jest.useRealTimers())

        it('reads the update as half done from the record and offers the Bluetooth update', async () => {
            await AsyncStorage.setItem(KEY, JSON.stringify(record(1, 1)))
            silentAi()

            const { result } = await renderHook(() => useFirmwareStatus({ device }))
            await runOut()

            expect(result.current.errorMsg).toMatch(/timed out/)
            // With the latest build too, or Check Firmware reads "Not checked"
            // when this is the first check since the app started
            expect(result.current.statuses.himax).toEqual(expect.objectContaining({
                latestVersion: COLOUR_1009.version,
                isOutdated: true,
                unfinished: { endVariant: 'HM0360', done: 1, total: 2 },
            }))
            expect(result.current.statuses.ble).toEqual(expect.objectContaining({
                currentVersion: '0.30.58',
                latestVersion: '0.30.61',
                isOutdated: true,
            }))
            expect(bleUpdateWaits(result.current.statuses)).toBe(false)
        })

        it('keeps the last verdict when this phone has no record, and shows the Bluetooth version', async () => {
            silentAi()

            const { result } = await renderHook(() => useFirmwareStatus({ device }))
            await runOut()

            expect(result.current.errorMsg).toMatch(/timed out/)
            expect(result.current.statuses.himax.unfinished).toBeUndefined()
            // No earlier verdict to keep, and no longer "Checking…" for good (#613)
            expect(result.current.statuses.himax.currentVersion).toBe('Unknown')
            expect(result.current.statuses.ble).toEqual(expect.objectContaining({ currentVersion: '0.30.58', latestVersion: '0.30.61' }))
        })
    })

    /**
     * #613, bench of 3 December 2026: WILD-JEI5 with its AI processor hung.
     * The whole exchange is replayed from the bench in
     * ble/__tests__/benchReplay/firmwareStatusHungAi.test.ts; these are the
     * hook's own cases around it.
     */
    describe('when the AI processor is hung (#613)', () => {
        const NOT_RESPONDING = 'AI processor not responding'
        /** `ver` answers; the AI commands as `ai` says, the line ending them through the registry's own matcher */
        const hungAi = (ai: Record<string, 'silent' | 'not_responding' | string>) => {
            const sent: string[] = []
            ;(createBleSession as jest.Mock).mockImplementation(() => ({
                execute: jest.fn((make: any) => {
                    const cmd = make()
                    const line: string = cmd.build()
                    sent.push(line)
                    if (line === 'ver') return Promise.resolve('00.30.58')
                    const answer = ai[line] ?? 'silent'
                    if (answer === 'silent') return new Promise(() => {})
                    cmd.collect(answer === 'not_responding' ? NOT_RESPONDING : answer)
                    return Promise.resolve().then(() => cmd.getResult())
                }),
            }))
            return sent
        }

        beforeEach(() => {
            ;(ReferenceDataService.getLatestFirmware as jest.Mock).mockImplementation(async (type: string) =>
                (type === 'ble' ? build(null, '0.30.61') : COLOUR_1009))
        })

        it('shows the Bluetooth version as soon as `ver` answers, while `AI ver` waits', async () => {
            hungAi({ 'AI ver': 'silent' })

            const { result } = await renderHook(() => useFirmwareStatus({ device }))
            await act(async () => { await settle() })

            expect(result.current.isChecking).toBe(true)
            expect(result.current.statuses.ble).toEqual(expect.objectContaining({
                currentVersion: '0.30.58',
                latestVersion: '0.30.61',
                isOutdated: true,
            }))
            expect(result.current.statuses.himax.currentVersion).toBeNull()
        })

        it('runs one check at a time: a second call while one runs sends nothing', async () => {
            const sent = hungAi({ 'AI ver': 'silent' })

            // Mounting on a connected camera starts the first check
            const { result } = await renderHook(() => useFirmwareStatus({ device }))
            await act(async () => { await settle() })
            let second: Promise<void> | undefined
            let third: Promise<void> | undefined
            await act(async () => {
                second = result.current.checkStatus()
                third = result.current.checkStatus()
                await settle()
            })

            expect(second).toBe(third)
            expect(sent).toEqual(['ver', 'AI ver'])
        })

        it('starts a new check once the last one has ended', async () => {
            const sent = hungAi({ 'AI ver': 'not_responding' })

            const { result } = await renderHook(() => useFirmwareStatus({ device }))
            await act(async () => { await settle() })
            await act(async () => { await result.current.checkStatus() })

            expect(sent).toEqual(['ver', 'AI ver', 'ver', 'AI ver'])
        })

        it('ends on "AI processor not responding" with the restart, and reads a half done update from the record', async () => {
            await AsyncStorage.setItem(KEY, JSON.stringify(record(1, 1)))
            const sent = hungAi({ 'AI ver': 'not_responding' })

            const { result } = await renderHook(() => useFirmwareStatus({ device }))
            await act(async () => { await settle() })

            expect(sent).toEqual(['ver', 'AI ver'])
            expect(result.current.isChecking).toBe(false)
            expect(result.current.errorMsg).toBe(AI_NOT_ANSWERING_MSG)
            expect(result.current.statuses.himax).toEqual(expect.objectContaining({
                currentVersion: 'Unknown',
                unfinished: { endVariant: 'HM0360', done: 1, total: 2 },
            }))
            expect(result.current.statuses.ble.currentVersion).toBe('0.30.58')
        })

        it('ends on `Busy` with the camera\'s own words, and sends no `AI slots` (ww-hardware PR 100)', async () => {
            const sent = hungAi({ 'AI ver': 'Busy' })

            const { result } = await renderHook(() => useFirmwareStatus({ device }))
            await act(async () => { await settle() })

            expect(sent).toEqual(['ver', 'AI ver'])
            expect(result.current.isChecking).toBe(false)
            expect(result.current.errorMsg).toBe(CAMERA_BUSY_MSG)
            expect(result.current.statuses.ble.currentVersion).toBe('0.30.58')
        })

        it('keeps the AI version heard when the AI processor stops answering at `AI slots`', async () => {
            const sent = hungAi({ 'AI ver': COLOUR_1009.version, 'AI slots': 'not_responding' })

            const { result } = await renderHook(() => useFirmwareStatus({ device }))
            await act(async () => { await settle() })

            expect(sent).toEqual(['ver', 'AI ver', 'AI slots'])
            expect(result.current.errorMsg).toBe(AI_NOT_ANSWERING_MSG)
            expect(result.current.statuses.himax).toEqual(expect.objectContaining({
                currentVersion: COLOUR_1009.version,
                isOutdated: false,
            }))
        })
    })
})
