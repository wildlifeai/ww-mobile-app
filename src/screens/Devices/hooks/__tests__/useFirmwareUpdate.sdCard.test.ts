import { act, renderHook } from '@testing-library/react-native'

import { firmware83Filename, useFirmwareUpdate } from '../useFirmwareUpdate'
import { createBleSession } from '../../../../ble/session/createBleSession'
import { runFileTransferPipeline } from '../../../../ble/protocol/fileTransfer'
import { bleEventBus } from '../../../../ble/protocol/eventBus'
import FirmwareService from '../../../../services/FirmwareService'
import ReferenceDataService from '../../../../services/ReferenceDataService'
import { inspectAiImage } from '../../../../utils/aiImage'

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
jest.mock('react-native-ble-manager', () => ({
    __esModule: true,
    default: { addListener: jest.fn(() => ({ remove: jest.fn() })), scan: jest.fn(async () => {}), stopScan: jest.fn(async () => {}) },
}))
jest.mock('../../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))
jest.mock('../../../../ble/session/createBleSession', () => ({ createBleSession: jest.fn() }))
jest.mock('../../../../ble/protocol/fileTransfer', () => ({ runFileTransferPipeline: jest.fn() }))
jest.mock('../../../../ble/workflows/configVerification', () => ({
    verifyConfigDefaults: jest.fn(async () => ({ verified: false, checkedCount: 36, mismatches: { 8: { actual: '20000', expected: '1000' } } })),
}))
jest.mock('../../../../services/DfuService', () => ({ DfuService: { startDFU: jest.fn() } }))
jest.mock('../../../../services/FirmwareService', () => ({
    __esModule: true,
    default: {
        ensureFirmwareDownloaded: jest.fn(async () => 'file:///firmware/image.img'),
        readFirmwareAsBytes: jest.fn(async () => new Uint8Array(8)),
        holdCache: jest.fn(() => () => {}),
    },
}))
jest.mock('../../../../services/ReferenceDataService', () => ({
    __esModule: true,
    default: { getLatestFirmware: jest.fn(), getActiveFirmwares: jest.fn(), getLatestHimaxByVariant: jest.fn() },
}))
jest.mock('../../../../hooks/useBle', () => ({ useBle: () => ({ connectDevice: jest.fn(), disconnectDevice: jest.fn() }) }))
jest.mock('../../../../redux', () => ({ useAppDispatch: () => jest.fn() }))
jest.mock('expo-keep-awake', () => ({ activateKeepAwakeAsync: jest.fn(async () => {}), deactivateKeepAwake: jest.fn() }))

type Variant = 'RP3' | 'HM0360'
interface Image { variant: Variant; version: string }
const NAME: Record<Variant, string> = { RP3: 'RP3 (day/colour)', HM0360: 'HM0360 (night/IR)' }

const COLOUR = {
    id: 'fw-rp3', version: 'WW500_C02 10:56:08 Oct  9 2026', buildDate: 'Oct  9 2026', cameraVariant: 'RP3',
    locationPath: 'himax/rp3.img', crcChecksum: '0x1A2B', fileSizeBytes: 487424,
} as any
const NIGHT = {
    id: 'fw-hm', version: 'WW500_C02 10:55:58 Oct  9 2026', buildDate: 'Oct  9 2026', cameraVariant: 'HM0360',
    locationPath: 'himax/hm0360.img', crcChecksum: '0x3C4D', fileSizeBytes: 501760,
} as any
const COLOUR_FILE = 'R6A09A56.IMG'
const NIGHT_FILE = 'H6A09A55.IMG'
const COLOUR_OLD = 'WW500_C02 10:09:08 Oct  8 2026'
const NIGHT_OLD = 'WW500_C02 10:02:35 Oct  8 2026'

/**
 * A WW500's AI processor, as the finish test's: two slots, `AI firmware`
 * writing the slot opposite the selector and moving the selector there,
 * `AI reset` then `AI dpd` booting the selected slot. `card` is what `AI crc`
 * reports for a file on the SD card (an Error for firmware without it), and
 * `dir` what `AI dir` lists, the colour image unless given.
 * `drops` fail the next `AI firmware` commands in turn, after the write when
 * `landed`, and the camera then answers no `AI ver` for `silent` polls.
 * `holdFlash` and `holdRestart` hold each `AI firmware` and `AI dpd` until let go.
 */
const fakeCamera = (options: {
    card?: { crc: string; sizeBytes: number } | Error
    dir?: string[]
    drops?: Array<{ error: string; landed?: boolean; silent?: number }>
    holdFlash?: boolean
    holdRestart?: boolean
} = {}) => {
    const cam = {
        selector: 0 as 0 | 1,
        running: 0 as 0 | 1,
        images: [{ variant: 'RP3', version: COLOUR_OLD }, { variant: 'HM0360', version: NIGHT_OLD }] as Image[],
        labels: [NAME.RP3, NAME.HM0360],
        resetPending: false,
        silent: 0,
        letFlashFinish: () => {},
        letRestartFinish: () => {},
    }
    const sent: string[] = []
    const files: Record<string, Image> = {
        [COLOUR_FILE]: { variant: 'RP3', version: COLOUR.version },
        [NIGHT_FILE]: { variant: 'HM0360', version: NIGHT.version },
        'H6930K26.IMG': { variant: 'HM0360', version: 'WW500_C02 20:26:00 Sep 30 2026' },
    }
    const drops = [...(options.drops ?? [])]
    const execute = jest.fn(async (build: any) => {
        const line: string = build().build()
        sent.push(line)
        if (line === 'battery') return 80
        if (line === 'AI dir') return options.dir ?? [`  487424  ${COLOUR_FILE}`, '1 dirs, 1 files.']
        if (line === 'AI ver') {
            if (cam.silent > 0) {
                cam.silent--
                throw new Error('TIMEOUT')
            }
            return cam.images[cam.running].version
        }
        if (line === 'AI slots') {
            return { activeSlot: cam.selector, running: NAME[cam.images[cam.running].variant], slotA: cam.labels[0], slotB: cam.labels[1], autoSwitch: false }
        }
        if (line.startsWith('AI crc ')) {
            if (options.card instanceof Error) throw options.card
            return options.card ?? { crc: '0x1A2B', sizeBytes: 487424 }
        }
        if (line.startsWith('AI firmware ')) {
            if (options.holdFlash) await new Promise<void>((resolve) => { cam.letFlashFinish = resolve })
            const drop = drops.shift()
            if (drop && !drop.landed) {
                cam.silent = drop.silent ?? 0
                throw new Error(drop.error)
            }
            const target = cam.selector === 0 ? 1 : 0
            cam.images[target] = files[line.split(' ')[2]]
            cam.labels[target] = 'unknown'
            cam.selector = target
            if (drop) {
                cam.silent = drop.silent ?? 0
                throw new Error(drop.error)
            }
            return true
        }
        if (line === 'AI reset') cam.resetPending = true
        if (line === 'AI dpd' && cam.resetPending) {
            if (options.holdRestart) await new Promise<void>((resolve) => { cam.letRestartFinish = resolve })
            cam.running = cam.selector
            cam.labels[cam.selector] = NAME[cam.images[cam.selector].variant]
            cam.resetPending = false
        }
        return true
    })
    ;(createBleSession as jest.Mock).mockImplementation(() => ({
        execute,
        waitForSleep: jest.fn(async () => true),
        waitForWake: jest.fn(async () => true),
    }))
    return { cam, sent, flashes: () => sent.filter((line) => line.startsWith('AI firmware ')) }
}

/** The catalogue: the latest build of each camera given, and the latest of all */
const catalogue = (...builds: any[]) => {
    ;(ReferenceDataService.getLatestFirmware as jest.Mock).mockResolvedValue(builds[0] ?? null)
    ;(ReferenceDataService.getActiveFirmwares as jest.Mock).mockResolvedValue(builds)
    ;(ReferenceDataService.getLatestHimaxByVariant as jest.Mock).mockImplementation(
        async (variant: string) => builds.find((fw) => fw.cameraVariant === variant) ?? null,
    )
}

const device = { id: 'AA:BB', name: 'WILD-DJZQ', connected: true } as any

const open = async () => {
    const hook = await renderHook(({ device: d }: { device: any }) => useFirmwareUpdate({ target: 'himax', device: d }), { initialProps: { device } })
    await act(() => jest.advanceTimersByTimeAsync(0))
    expect(hook.result.current.isPreflightDone).toBe(true)
    return hook
}

type Hook = { current: ReturnType<typeof useFirmwareUpdate> }

/** Start the update, handing back its promise unawaited (wrapped, or the await would wait for it) */
const start = async (result: Hook, options?: Parameters<Hook['current']['startUpdate']>[0]) => {
    let update: Promise<boolean> = Promise.resolve(false)
    await act(async () => { update = result.current.startUpdate(options) })
    return { update }
}

/** Run the update to its end, moving the fake timers through its waits */
const finish = async (update: Promise<boolean>): Promise<boolean> => {
    let done = false
    update.then(() => { done = true }, () => { done = true })
    for (let i = 0; i < 200 && !done; i++) {
        await act(() => jest.advanceTimersByTimeAsync(500))
    }
    return update
}

const run = async (result: Hook, options?: Parameters<Hook['current']['startUpdate']>[0]) =>
    finish((await start(result, options)).update)

beforeEach(() => {
    ;(runFileTransferPipeline as jest.Mock).mockResolvedValue({ crc: 0x1234 })
})

describe('useFirmwareUpdate, flashing an image already on the SD card', () => {
    beforeEach(() => catalogue(COLOUR))

    it('lists the images on the card, and flashes one whose CRC and size match the release, with the release CRC', async () => {
        const camera = fakeCamera()
        const { result } = await open()
        expect(result.current.sdCardFiles).toEqual([COLOUR_FILE])

        expect(await run(result, { himaxSource: 'sdcard' })).toBe(true)

        expect(camera.sent.indexOf(`AI crc ${COLOUR_FILE}`)).toBeLessThan(camera.sent.indexOf(`AI firmware ${COLOUR_FILE} 0x1A2B`))
        expect(camera.flashes()).toEqual([`AI firmware ${COLOUR_FILE} 0x1A2B`])
        expect(runFileTransferPipeline).not.toHaveBeenCalled()
        expect(FirmwareService.ensureFirmwareDownloaded).not.toHaveBeenCalled()
        expect(result.current.newVersion).toBe(COLOUR.version)
        expect(result.current.runningVariant).toBe('RP3')
        // The configuration check after the update is reported, not failed on
        expect(result.current.progressLogs).toContain('Configuration differs from defaults: op8=20000 (default 1000)')
        expect(result.current.isComplete).toBe(true)
    })

    it.each([
        ['CRC', { crc: '0x9999', sizeBytes: 487424 }],
        ['size', { crc: '0x1A2B', sizeBytes: 300000 }],
    ])('replaces a card file whose %s differs with the cloud copy, and flashes with the CRC of what was sent', async (_what, card) => {
        const camera = fakeCamera({ card })
        const { result } = await open()

        expect(await run(result, { himaxSource: 'sdcard' })).toBe(true)

        expect(FirmwareService.ensureFirmwareDownloaded).toHaveBeenCalledWith(COLOUR, expect.any(Object))
        expect(runFileTransferPipeline).toHaveBeenCalledWith(device, expect.objectContaining({ filename: COLOUR_FILE }))
        expect(camera.flashes()).toEqual([`AI firmware ${COLOUR_FILE} 0x1234`])
        expect(result.current.isComplete).toBe(true)
    })

    // The camera checks the CRC it is given itself before touching flash
    it('flashes with the release CRC when the camera has no crc command', async () => {
        const camera = fakeCamera({ card: new Error('Unrecognised command') })
        const { result } = await open()

        expect(await run(result, { himaxSource: 'sdcard' })).toBe(true)

        expect(camera.flashes()).toEqual([`AI firmware ${COLOUR_FILE} 0x1A2B`])
        expect(runFileTransferPipeline).not.toHaveBeenCalled()
    })

    it('says so when there is no CRC to check the card file against, and flashes it unchecked', async () => {
        catalogue({ ...COLOUR, crcChecksum: null })
        const camera = fakeCamera({ holdFlash: true })
        const { result } = await open()

        const { update } = await start(result, { himaxSource: 'sdcard' })
        await act(() => jest.advanceTimersByTimeAsync(0))

        expect(camera.flashes()).toEqual([`AI firmware ${COLOUR_FILE}`])
        expect(result.current.progressLogs).toContain('No CRC to check this file against, so it is being flashed unverified')
        camera.cam.letFlashFinish()
        expect(await finish(update)).toBe(true)
    })

    it('flashes a card file picked by name as one image, as named', async () => {
        const camera = fakeCamera()
        const { result } = await open()

        expect(await run(result, { himaxSource: 'sdcard', selectedFirmware: 'H6930K26.IMG' })).toBe(true)

        expect(camera.flashes()).toEqual(['AI firmware H6930K26.IMG'])
        expect(ReferenceDataService.getLatestHimaxByVariant).not.toHaveBeenCalled()
        expect(result.current.pairProgress).toEqual({ total: 1, onCard: 1, done: 1 })
        expect(result.current.newVersion).toBe('WW500_C02 20:26:00 Sep 30 2026')
    })
})

describe('useFirmwareUpdate, a link that drops during an image', () => {
    beforeEach(() => catalogue(COLOUR))

    it('waits for the camera to answer again, then sends the image once more', async () => {
        const camera = fakeCamera({ dir: [], drops: [{ error: 'Session Reset', silent: 2 }] })
        const { result } = await open()

        expect(await run(result, { himaxSource: 'download' })).toBe(true)

        expect(camera.flashes()).toEqual([`AI firmware ${COLOUR_FILE} 0x1234`, `AI firmware ${COLOUR_FILE} 0x1234`])
        // Two silent polls, then one that answers, before the retry
        const afterDrop = camera.sent.slice(camera.sent.indexOf(`AI firmware ${COLOUR_FILE} 0x1234`) + 1)
        expect(afterDrop.slice(0, 3)).toEqual(['AI ver', 'AI ver', 'AI ver'])
        expect(result.current.isComplete).toBe(true)
    })

    // The retry starts with the slot check, so an image whose write landed is
    // not written over the other camera's slot as well
    it('does not write an image again whose write landed before the link dropped', async () => {
        const camera = fakeCamera({ dir: [], drops: [{ error: 'DEVICE_DISCONNECTED', landed: true }] })
        const { result } = await open()

        expect(await run(result, { himaxSource: 'download' })).toBe(true)

        expect(camera.flashes()).toEqual([`AI firmware ${COLOUR_FILE} 0x1234`])
        expect(camera.cam.images).toEqual([{ variant: 'RP3', version: COLOUR_OLD }, { variant: 'RP3', version: COLOUR.version }])
        expect(camera.cam.running).toBe(1)
        expect(result.current.newVersion).toBe(COLOUR.version)
        expect(result.current.isComplete).toBe(true)
    })

    it('fails when the link drops again on the retry', async () => {
        const camera = fakeCamera({ dir: [], drops: [{ error: 'Session Reset' }, { error: 'Session Reset' }] })
        const { result } = await open()

        expect(await run(result, { himaxSource: 'download' })).toBe(false)

        expect(camera.flashes()).toHaveLength(2)
        expect(result.current.errorMsg).toBe('Session Reset')
        expect(result.current.isFailed).toBe(true)
    })
})

describe('useFirmwareUpdate, what the camera says during the flash', () => {
    const say = (line: string) => bleEventBus.emitEvent({ type: 'TEXT_LINE', line, ts: Date.now(), deviceId: device.id } as any)

    beforeEach(() => {
        catalogue(COLOUR)
        bleEventBus.removeAllListeners()
    })

    // The AI processor says Wake each time it wakes, the transfer's wake
    // included, and that Wake used to move the phase past the transfer
    it('moves the phase on the Wake after the flash command only, and on the erase', async () => {
        const camera = fakeCamera({ dir: [], holdFlash: true })
        let endTransfer: () => void = () => {}
        ;(runFileTransferPipeline as jest.Mock).mockImplementation(() => new Promise((resolve) => { endTransfer = () => resolve({ crc: 0x1234 }) }))
        const { result } = await open()

        const { update } = await start(result, { himaxSource: 'download' })
        await act(() => jest.advanceTimersByTimeAsync(0))
        expect(result.current.phase).toBe('transferring')

        await act(async () => { say('Wake 1733047200') })
        expect(result.current.phase).toBe('transferring')

        await act(async () => { endTransfer() })
        await act(() => jest.advanceTimersByTimeAsync(0))
        expect(result.current.phase).toBe('sending')
        expect(camera.flashes()).toEqual([`AI firmware ${COLOUR_FILE} 0x1234`])

        await act(async () => { say('Wake 1733047260') })
        expect(result.current.phase).toBe('waking')

        await act(async () => { say('erase_firmware_slot: slot 1 erased OK') })
        expect(result.current.phase).toBe('flashing')
        expect(result.current.progressLogs).toContain('erase_firmware_slot: slot 1 erased OK')

        // The camera is silent over BLE while it writes, so a clock shows it is working
        await act(() => jest.advanceTimersByTimeAsync(65_000))
        expect(result.current.statusLabel).toContain('(1:05 elapsed)')

        camera.cam.letFlashFinish()
        expect(await finish(update)).toBe(true)
    })

    it('moves to flashing 8 s after the flash command when the camera says nothing', async () => {
        const camera = fakeCamera({ holdFlash: true })
        const { result } = await open()

        const { update } = await start(result, { himaxSource: 'download' })
        await act(() => jest.advanceTimersByTimeAsync(0))
        expect(result.current.phase).toBe('sending')

        await act(() => jest.advanceTimersByTimeAsync(7999))
        expect(result.current.phase).toBe('sending')
        await act(() => jest.advanceTimersByTimeAsync(1))
        expect(result.current.phase).toBe('flashing')

        camera.cam.letFlashFinish()
        expect(await finish(update)).toBe(true)
    })
})

/**
 * #606: the hook says the link was lost and stops the transfer, and the stop
 * makes the transfer throw "Transfer cancelled by user", which the update
 * used to show in its place.
 */
describe('useFirmwareUpdate, a link lost during the transfer', () => {
    let signal: AbortSignal | undefined

    beforeEach(() => {
        catalogue(COLOUR)
        fakeCamera({ dir: [] })
        // The transfer runs until it is stopped, then throws as the pipeline does
        ;(runFileTransferPipeline as jest.Mock).mockImplementation((_device: any, options: any) => {
            signal = options.abortSignal
            return new Promise((_resolve, reject) => {
                options.abortSignal.addEventListener('abort', () => reject(new Error('Transfer cancelled by user')))
            })
        })
    })

    it('stops the transfer and fails the update, saying the link was lost', async () => {
        const { result, rerender } = await open()

        const { update } = await start(result, { himaxSource: 'download' })
        await act(() => jest.advanceTimersByTimeAsync(0))
        expect(result.current.phase).toBe('transferring')

        await rerender({ device: { ...device, connected: false } })

        expect(signal?.aborted).toBe(true)
        expect(result.current.isFailed).toBe(true)
        expect(await finish(update)).toBe(false)
        expect(result.current.errorMsg).toBe('BLE connection lost halfway through the update.')
    })

    it('says the transfer was cancelled when the person cancels it', async () => {
        const { result } = await open()

        const { update } = await start(result, { himaxSource: 'download' })
        await act(() => jest.advanceTimersByTimeAsync(0))
        expect(result.current.phase).toBe('transferring')

        await act(async () => { result.current.cancelUpdate() })

        expect(await finish(update)).toBe(false)
        expect(result.current.isFailed).toBe(true)
        expect(result.current.errorMsg).toBe('Transfer cancelled by user')
    })
})

/**
 * #611 on the AI update: a link that drops while the camera restarts, and
 * comes back, runs the pre-flight again once the update ends, and it read
 * the new build over the one the update started from.
 */
describe('useFirmwareUpdate, the versions the AI update reports', () => {
    it('keeps the version it started from as Previous after the link drops during the restart and comes back', async () => {
        catalogue(COLOUR)
        const camera = fakeCamera({ holdRestart: true })
        const { result, rerender } = await open()
        expect(result.current.previousVersion).toBe(COLOUR_OLD)

        const { update } = await start(result, { himaxSource: 'download' })
        await act(() => jest.advanceTimersByTimeAsync(0))
        expect(result.current.phase).toBe('rebooting')
        await rerender({ device: { ...device, connected: false } })
        await rerender({ device: { ...device, connected: true } })
        camera.cam.letRestartFinish()
        expect(await finish(update)).toBe(true)
        await act(() => jest.advanceTimersByTimeAsync(0))

        // The pre-flight ran again, on opening and once the update ended
        expect(camera.sent.filter((line) => line === 'battery')).toHaveLength(2)
        expect(result.current.isPreflightDone).toBe(true)
        expect(result.current.previousVersion).toBe(COLOUR_OLD)
        expect(result.current.newVersion).toBe(COLOUR.version)
    })
})

describe('useFirmwareUpdate, which images an update writes', () => {
    it("writes each camera's latest build when the chosen build names no camera, the other camera first", async () => {
        catalogue(COLOUR, NIGHT)
        const camera = fakeCamera()
        const { result } = await open()

        expect(await run(result, { himaxSource: 'download', selectedFirmware: { ...COLOUR, cameraVariant: null } })).toBe(true)

        // The colour image is on the card with the release's CRC, so only the night image is sent
        expect(runFileTransferPipeline).toHaveBeenCalledTimes(1)
        expect(runFileTransferPipeline).toHaveBeenCalledWith(device, expect.objectContaining({ filename: NIGHT_FILE }))
        expect(camera.flashes()).toEqual([`AI firmware ${NIGHT_FILE} 0x1234`, `AI firmware ${COLOUR_FILE} 0x1A2B`])
        expect(result.current.pairProgress).toEqual({ total: 2, onCard: 2, done: 2 })
    })

    it('writes the one build it has when the catalogue names no camera', async () => {
        const legacy = { ...COLOUR, cameraVariant: null }
        catalogue(legacy)
        const camera = fakeCamera()
        const { result } = await open()

        expect(await run(result, { himaxSource: 'download' })).toBe(true)

        expect(camera.flashes()).toEqual(['AI firmware 26A09A56.IMG 0x1234'])
        expect(result.current.pairProgress).toEqual({ total: 1, onCard: 1, done: 1 })
    })

    it('writes nothing without a build in the catalogue', async () => {
        catalogue()
        const camera = fakeCamera()
        const { result } = await open()

        expect(await run(result, { himaxSource: 'download' })).toBe(false)

        expect(camera.flashes()).toEqual([])
        expect(result.current.errorMsg).toBe('No firmware available. Sync reference data first.')
    })
})

/**
 * The 8.3 name a build gets on the SD card, which must match
 * firmware_83_filename in ww-website manifest.py: a dual-image MANIFEST holds
 * both cameras' images, so the letter replaces the first year digit.
 */
describe('firmware83Filename', () => {
    it.each([
        ['WW500_C02 10:56:08 Oct  9 2026', null, null, '26A09A56.IMG'],
        ['WW500_C02 10:56:08 Oct  9 2026', null, 'RP3', 'R6A09A56.IMG'],
        ['WW500_C02 23:05:00 Dec 31 2026', null, 'HM0360', 'H6C31N05.IMG'],
        ['WW500_C02 00:00:00 Jan  1 2027', null, null, '27101000.IMG'],
        // No time of day in the version: the build date, at midnight
        ['1.4.0.123', 'Oct  9 2026', null, '26A09000.IMG'],
        ['1.4.0.123', 'Oct  9 2026', 'RP3', 'R6A09000.IMG'],
        // Nothing to read a date from
        ['1.4.0.123', null, null, 'OUTPUT.IMG'],
        ['1.4.0.123', 'Someday', 'HM0360', 'H_OUT.IMG'],
        [null, null, 'RP3', 'R_OUT.IMG'],
        ['WW500_C02 10:56:08 Foo  9 2026', 'Bar  9 2026', null, 'OUTPUT.IMG'],
    ])('names %s (build date %s, camera %s) %s', (version, buildDate, variant, name) => {
        expect(firmware83Filename(version, buildDate, variant)).toBe(name)
    })

    // An image picked on the phone gets the name the website gives the same
    // build, from the build time inspectAiImage reads in it (#629). A local
    // build's own copy, H6A09901.IMG here, is named for the make, two minutes on.
    it.each([
        ['\0WW500_C02\0\x0009:03:13\0\0\0\0Oct  9 2026\0\0HM0360\0', 'H6A09901.IMG', 'H6A09903.IMG'],
        ['\0WW500_C02\0\x0008:59:46\0\0\0\0Oct  9 2026\0\0RP3\0', 'output.img', 'R6A09859.IMG'],
        ['\0WW500_C02\0\0RP3\0', 'output.img', 'R_OUT.IMG'],
    ])('names an image from the phone whose contents read %j (picked as %s) %s', (content, picked, name) => {
        const bytes = Uint8Array.from(`ckBS${content}`, ch => ch.charCodeAt(0))
        const { version, variant } = inspectAiImage(bytes, picked)
        expect(firmware83Filename(version, null, variant)).toBe(name)
    })
})
