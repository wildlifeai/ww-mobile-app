import AsyncStorage from '@react-native-async-storage/async-storage'
import { act, renderHook } from '@testing-library/react-native'

import { firmware83Filename, useFirmwareUpdate } from '../useFirmwareUpdate'
import { createBleSession } from '../../../../ble/session/createBleSession'
import { runFileTransferPipeline } from '../../../../ble/protocol/fileTransfer'
import ReferenceDataService from '../../../../services/ReferenceDataService'
import type { HimaxUpdateRecord } from '../../../../utils/himaxFirmwareState'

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
    verifyConfigDefaults: jest.fn(async () => ({ verified: true, checkedCount: 0, mismatches: {} })),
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
    id: 'fw-rp3', version: 'WW500_C02 10:56:08 Oct  9 2026', buildDate: null, cameraVariant: 'RP3',
    locationPath: 'himax/rp3.img', crcChecksum: '0x1111', fileSizeBytes: null,
} as any
const NIGHT = {
    id: 'fw-hm', version: 'WW500_C02 10:55:58 Oct  9 2026', buildDate: null, cameraVariant: 'HM0360',
    locationPath: 'himax/hm0360.img', crcChecksum: '0x2222', fileSizeBytes: null,
} as any
const COLOUR_FILE = firmware83Filename(COLOUR.version, null, 'RP3')
const NIGHT_FILE = firmware83Filename(NIGHT.version, null, 'HM0360')
const COLOUR_OLD = 'WW500_C02 10:09:08 Oct  9 2026'
const NIGHT_OLD = 'WW500_C02 10:02:35 Oct  8 2026'
// A test build picked on the phone
const TEST_BUILD = 'WW500_C02 09:03:13 Dec  3 2026'
const TEST_FILE = firmware83Filename(TEST_BUILD, null, 'HM0360')
const KEY = 'himaxUpdate:pending:AA:BB'

/** The CRC of each file as the transfer computes it, and the catalogue records it */
const CRC: Record<string, number> = { [COLOUR_FILE]: 0x1111, [NIGHT_FILE]: 0x2222, [TEST_FILE]: 0x3333 }
const hex = (crc: number) => `0x${crc.toString(16).toUpperCase().padStart(4, '0')}`

/** The camera answering `command` with `line`: the command reads it as it would off the link */
const reply = (command: any, line: string) => {
    command.collect(line)
    return command.getResult()
}

/** A night camera on its old build in slot B, its colour slot also old */
const OLD_NIGHT_CAMERA = {
    selector: 1 as const, running: 1 as const,
    images: [{ variant: 'RP3', version: COLOUR_OLD }, { variant: 'HM0360', version: NIGHT_OLD }] as [Image, Image],
    labels: [NAME.RP3, NAME.HM0360] as [string, string],
}

/**
 * A WW500 as an AI update meets it, with its SD card. `AI dir` lists the
 * card, `AI crc` reads a file's CRC there (or, `noCrcCommand`, is not known),
 * and a transfer puts a file there with its CRC. `AI firmware <file> 0xCRC`
 * checks the card file as Seeed's `firmware` does, then writes the slot
 * opposite the selector and moves the selector to it; `AI reset` then
 * `AI dpd` boot the selected slot. `refuse` answers the next `AI firmware`
 * commands in turn, a reason refusing one and null letting it through.
 * `log` keeps every command (`> AI ver`) and transfer (`transfer <file>`) in
 * the order the camera met them; a held transfer or install waits for `release`.
 */
const fakeCamera = (
    start: { selector: 0 | 1; running: 0 | 1; images: [Image, Image]; labels: [string, string] },
    options: {
        card?: Record<string, string>
        failTransfer?: Record<string, string>
        refuse?: Array<string | null>
        noCrcCommand?: boolean
        hold?: boolean
    } = {},
) => {
    const cam = { ...start, images: [...start.images], labels: [...start.labels], resetPending: false }
    const card = new Map<string, string>(Object.entries(options.card ?? {}))
    const files: Record<string, Image> = {
        [COLOUR_FILE]: { variant: 'RP3', version: COLOUR.version },
        [NIGHT_FILE]: { variant: 'HM0360', version: NIGHT.version },
        [TEST_FILE]: { variant: 'HM0360', version: TEST_BUILD },
    }
    const log: string[] = []
    const refuse = [...(options.refuse ?? [])]
    const failTransfer = { ...(options.failTransfer ?? {}) }
    const held: Array<() => void> = []
    const hold = async () => {
        if (options.hold) await new Promise<void>(resolve => { held.push(resolve) })
    }

    ;(runFileTransferPipeline as jest.Mock).mockImplementation(async (_device: any, { filename }: { filename: string }) => {
        log.push(`transfer ${filename}`)
        await hold()
        const failure = failTransfer[filename]
        if (failure) {
            delete failTransfer[filename]
            throw new Error(failure)
        }
        card.set(filename, hex(CRC[filename]))
        return { crc: CRC[filename] }
    })
    const execute = jest.fn(async (build: any) => {
        const command = build()
        const line: string = command.build()
        log.push(`> ${line}`)
        if (line === 'battery') return 80
        if (line === 'ver') return '0.30.64'
        if (line === 'AI dir') return [...[...card.keys()].map(name => `  487424  ${name}`), `1 dirs, ${card.size} files.`]
        if (line.startsWith('AI crc ')) {
            if (options.noCrcCommand) throw new Error('TIMEOUT')
            const crc = card.get(line.split(' ')[2])
            if (!crc) throw new Error('crc failed: Error: cannot open file')
            return { crc, sizeBytes: 487424 }
        }
        if (line === 'AI ver') return cam.images[cam.running].version
        if (line === 'AI slots') {
            return { activeSlot: cam.selector, running: NAME[cam.images[cam.running].variant], slotA: cam.labels[0], slotB: cam.labels[1], autoSwitch: false }
        }
        if (line.startsWith('AI firmware ')) {
            await hold()
            const [, , filename, crc] = line.split(' ')
            const reason = refuse.shift()
            if (reason) return reply(command, reason)
            if (!card.has(filename)) return reply(command, `Error: cannot read '/MANIFEST/${filename}' for CRC check (4)`)
            if (crc && card.get(filename) !== crc) {
                return reply(command, `Error: CRC mismatch - file ${card.get(filename)}, expected ${crc}. Flash NOT modified.`)
            }
            const target = cam.selector === 0 ? 1 : 0
            cam.images[target] = files[filename]
            cam.labels[target] = 'unknown'
            cam.selector = target
            return reply(command, `${crc ? `Firmware CRC ${crc} matched. ` : ''}Firmware update OK. Executes at next reset.`)
        }
        if (line === 'AI reset') cam.resetPending = true
        if (line === 'AI dpd' && cam.resetPending) {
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
    return {
        cam,
        card,
        log,
        refuse,
        commands: () => log.filter(entry => entry.startsWith('> ')).map(entry => entry.slice(2)),
        transfers: () => log.filter(entry => entry.startsWith('transfer ')).map(entry => entry.slice('transfer '.length)),
        flashes: () => log.filter(entry => entry.startsWith('> AI firmware ')).map(entry => entry.slice(2)),
        release: () => held.shift()?.(),
        /** The Bluetooth update's new firmware restarts the AI processor into its selected slot */
        restartByBluetooth: () => {
            cam.running = cam.selector
            cam.labels[cam.selector] = NAME[cam.images[cam.selector].variant]
        },
        runs: () => NAME[cam.images[cam.running].variant],
    }
}

const device = { id: 'AA:BB', name: 'WILD-DJZQ', connected: true } as any
type Hook = { current: ReturnType<typeof useFirmwareUpdate> }
type Options = Parameters<Hook['current']['startUpdate']>[0]

const open = async () => {
    const hook = await renderHook(() => useFirmwareUpdate({ target: 'himax', device }))
    await act(() => jest.advanceTimersByTimeAsync(0))
    expect(hook.result.current.isPreflightDone).toBe(true)
    return hook
}

/** Start the update, handing back its promise unawaited (wrapped, or the await would wait for it) */
const start = async (result: Hook, options?: Options) => {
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

const run = async (result: Hook, options?: Options) => finish((await start(result, options)).update)

const stored = async (): Promise<HimaxUpdateRecord | null> => {
    const value = await AsyncStorage.getItem(KEY)
    return value ? JSON.parse(value) : null
}

beforeEach(async () => {
    await AsyncStorage.clear()
    ;(ReferenceDataService.getLatestFirmware as jest.Mock).mockResolvedValue(COLOUR)
    ;(ReferenceDataService.getActiveFirmwares as jest.Mock).mockResolvedValue([COLOUR, NIGHT])
    ;(ReferenceDataService.getLatestHimaxByVariant as jest.Mock).mockImplementation(async (v: string) => (v === 'RP3' ? COLOUR : NIGHT))
})

/**
 * Seeed's advice of 3 December 2026 (`CLAUDE_app_update_advice.md`, for Seeed
 * issue 305): send both images, then install them. Until then the update sent
 * image 1, installed it and restarted the camera, then sent image 2; on the
 * bench that day image 2's transfer failed after the restart and left the two
 * slots on different builds.
 */
describe('useFirmwareUpdate, both images to the card before either is installed', () => {
    it('sends both back to back, then installs each with its transfer CRC, restarting into each, and ends on the camera it started on', async () => {
        const camera = fakeCamera(OLD_NIGHT_CAMERA)
        const { result } = await open()

        expect(await run(result, { himaxSource: 'download' })).toBe(true)

        expect(camera.transfers()).toEqual([COLOUR_FILE, NIGHT_FILE])
        // Image 2's FILE_START straight after image 1's transfer: older AI
        // firmware goes back to its op8 sleep timer as soon as a transfer ends
        expect(camera.log.indexOf(`transfer ${NIGHT_FILE}`)).toBe(camera.log.indexOf(`transfer ${COLOUR_FILE}`) + 1)
        expect(runFileTransferPipeline).toHaveBeenCalledWith(device, expect.objectContaining({ filename: NIGHT_FILE, bleFirmwareVersion: '0.30.64' }))
        expect(camera.log.indexOf(`transfer ${NIGHT_FILE}`)).toBeLessThan(camera.log.indexOf(`> AI firmware ${COLOUR_FILE} 0x1111`))
        expect(camera.flashes()).toEqual([`AI firmware ${COLOUR_FILE} 0x1111`, `AI firmware ${NIGHT_FILE} 0x2222`])
        const between = camera.commands().slice(
            camera.commands().indexOf(`AI firmware ${COLOUR_FILE} 0x1111`), camera.commands().indexOf(`AI firmware ${NIGHT_FILE} 0x2222`))
        expect(between).toEqual(expect.arrayContaining(['AI reset', 'AI dpd', 'AI slots']))
        expect(camera.runs()).toBe(NAME.HM0360)
        expect(camera.cam.images).toEqual([{ variant: 'RP3', version: COLOUR.version }, { variant: 'HM0360', version: NIGHT.version }])
        expect(result.current.pairProgress).toEqual({ total: 2, onCard: 2, done: 2 })
        expect(result.current.isComplete).toBe(true)
        expect(await stored()).toBeNull()
    })

    it('leaves nothing installed when the second transfer fails, and Try again sends only the image not on the card', async () => {
        const camera = fakeCamera(OLD_NIGHT_CAMERA, { failTransfer: { [NIGHT_FILE]: 'ftx err 1' } })
        const { result } = await open()

        expect(await run(result, { himaxSource: 'download' })).toBe(false)

        expect(result.current.errorMsg).toBe('ftx err 1')
        expect(camera.flashes()).toEqual([])
        expect(camera.cam.selector).toBe(1)
        expect(camera.cam.images).toEqual(OLD_NIGHT_CAMERA.images)
        expect(result.current.pairProgress).toEqual({ total: 2, onCard: 1, done: 0 })
        // Nothing installed, so nothing to finish: the camera reads as it was
        expect(await stored()).toBeNull()

        camera.log.length = 0
        expect(await run(result, { himaxSource: 'download' })).toBe(true)

        expect(camera.commands()).toEqual(expect.arrayContaining([`AI crc ${COLOUR_FILE}`]))
        expect(camera.transfers()).toEqual([NIGHT_FILE])
        expect(camera.flashes()).toEqual([`AI firmware ${COLOUR_FILE} 0x1111`, `AI firmware ${NIGHT_FILE} 0x2222`])
        expect(camera.runs()).toBe(NAME.HM0360)
    })

    it('sends nothing when both images are on the card with the right CRC, and replaces one that is not', async () => {
        const camera = fakeCamera(OLD_NIGHT_CAMERA, { card: { [COLOUR_FILE]: '0x9999', [NIGHT_FILE]: '0x2222' } })
        const { result } = await open()

        expect(await run(result, { himaxSource: 'download' })).toBe(true)

        expect(camera.transfers()).toEqual([COLOUR_FILE])
        expect(camera.flashes()).toEqual([`AI firmware ${COLOUR_FILE} 0x1111`, `AI firmware ${NIGHT_FILE} 0x2222`])

        // Again, everything is there now
        camera.log.length = 0
        expect(await run(result, { himaxSource: 'sdcard' })).toBe(true)
        expect(camera.transfers()).toEqual([])
        expect(camera.flashes()).toEqual([`AI firmware ${COLOUR_FILE} 0x1111`, `AI firmware ${NIGHT_FILE} 0x2222`])
    })

    it('shows send 1, send 2, install 1, install 2 in turn, the bar never going back', async () => {
        const camera = fakeCamera(OLD_NIGHT_CAMERA, { hold: true })
        const { result } = await open()
        const seen: Array<{ label: string; progress: number }> = []
        const look = async () => {
            await act(() => jest.advanceTimersByTimeAsync(0))
            seen.push({ label: result.current.statusLabel, progress: result.current.progress })
        }

        const { update } = await start(result, { himaxSource: 'download' })
        await look()
        camera.release() // transfer 1
        await look()
        camera.release() // transfer 2
        await look()
        camera.release() // install 1
        await look()
        camera.release() // install 2
        expect(await finish(update)).toBe(true)

        expect(seen.map(({ label }) => label.match(/^\[[^\]]+\]/)?.[0])).toEqual([
            '[Sending image 1 of 2]', '[Sending image 2 of 2]', '[Installing image 1 of 2]', '[Installing image 2 of 2]',
        ])
        const bars = seen.map(({ progress }) => progress)
        expect([...bars].sort((a, b) => a - b)).toEqual(bars)
        expect(bars[2]).toBeGreaterThanOrEqual(0.5)
        expect(bars[3]).toBeGreaterThanOrEqual(0.75)
    })
})

describe('useFirmwareUpdate, what `AI firmware` answers', () => {
    it('stops at a failed install without restarting the camera, and says the firmware is unchanged', async () => {
        const camera = fakeCamera(OLD_NIGHT_CAMERA, { refuse: ['Firmware update FAILED (error -3). Existing firmware unchanged.'] })
        const { result } = await open()

        expect(await run(result, { himaxSource: 'download' })).toBe(false)

        expect(result.current.errorMsg).toBe("Firmware update failed: flash write failed. The camera's firmware is unchanged, so it was not restarted.")
        expect(camera.flashes()).toHaveLength(1)
        expect(camera.commands()).not.toContain('AI reset')
        expect(camera.commands()).not.toContain('AI dpd')
        expect(await stored()).toEqual(expect.objectContaining({ sent: 1, flashed: 0 }))
    })

    // The update has just made sure the file is there, so the card was
    // unmounted for a sleep; the protocol layer sends the command again after
    // the next Sleep (Seeed issue 305), and one still refused ends here
    it('stops when the camera cannot read the file, without restarting it or sending the file again', async () => {
        const camera = fakeCamera(OLD_NIGHT_CAMERA, {
            refuse: [`Error: cannot read '/MANIFEST/${COLOUR_FILE}' for CRC check (4)`],
        })
        const { result } = await open()

        expect(await run(result, { himaxSource: 'download' })).toBe(false)

        expect(result.current.errorMsg).toBe(
            `The camera could not read ${COLOUR_FILE} from its SD card, as happens when it is going to sleep. Nothing was written. Try again.`)
        expect(camera.transfers()).toEqual([COLOUR_FILE, NIGHT_FILE])
        expect(camera.commands()).not.toContain('AI reset')
    })

    // Firmware without `AI crc` cannot say what its card file is, so the
    // install's own CRC check finds the old file
    it('sends a stale file again when the install refuses its CRC, then installs it', async () => {
        const camera = fakeCamera(OLD_NIGHT_CAMERA, {
            noCrcCommand: true,
            card: { [COLOUR_FILE]: '0x9999', [NIGHT_FILE]: '0x2222' },
        })
        const { result } = await open()

        expect(await run(result, { himaxSource: 'sdcard' })).toBe(true)

        expect(camera.transfers()).toEqual([COLOUR_FILE])
        expect(camera.flashes()).toEqual([
            `AI firmware ${COLOUR_FILE} 0x1111`, `AI firmware ${COLOUR_FILE} 0x1111`, `AI firmware ${NIGHT_FILE} 0x2222`,
        ])
        expect(camera.log.indexOf(`transfer ${COLOUR_FILE}`)).toBeGreaterThan(camera.log.indexOf(`> AI firmware ${COLOUR_FILE} 0x1111`))
        expect(camera.runs()).toBe(NAME.HM0360)
    })
})

describe('useFirmwareUpdate, finishing an update', () => {
    /** The colour image installed and booted, the night slot still old, as an update stopped between its installs leaves it */
    const STOPPED_BETWEEN = {
        selector: 0 as const, running: 0 as const,
        images: [{ variant: 'RP3', version: COLOUR.version }, { variant: 'HM0360', version: NIGHT_OLD }] as [Image, Image],
        labels: [NAME.RP3, NAME.HM0360] as [string, string],
    }
    const record = (images: HimaxUpdateRecord['images']): HimaxUpdateRecord => ({
        startedAt: '2026-12-03T18:36:00.000Z',
        endVariant: 'HM0360',
        startActiveSlot: 1,
        startVersion: NIGHT_OLD,
        images,
        sent: 1,
        flashed: 1,
    })

    it('installs image 2 from the card without sending anything', async () => {
        const camera = fakeCamera(STOPPED_BETWEEN, { card: { [COLOUR_FILE]: '0x1111', [NIGHT_FILE]: '0x2222' } })
        await AsyncStorage.setItem(KEY, JSON.stringify(record([
            { variant: 'RP3', version: COLOUR.version, filename: COLOUR_FILE, onCard: true, crc: '0x1111' },
            { variant: 'HM0360', version: NIGHT.version, filename: NIGHT_FILE, onCard: true, crc: '0x2222' },
        ])))
        const { result } = await open()

        expect(await run(result, { himaxSource: 'sdcard' })).toBe(true)

        expect(camera.transfers()).toEqual([])
        expect(camera.commands()).not.toContain(`AI crc ${COLOUR_FILE}`)
        expect(camera.flashes()).toEqual([`AI firmware ${NIGHT_FILE} 0x2222`])
        expect(camera.runs()).toBe(NAME.HM0360)
        expect(await stored()).toBeNull()
    })

    // A record from before the update sent both images first says nothing
    // about the card, and image 2 never went there
    it('finishes from a record written before the update sent both images first', async () => {
        const camera = fakeCamera(STOPPED_BETWEEN, { card: { [COLOUR_FILE]: '0x1111' } })
        const old = record([
            { variant: 'RP3', version: COLOUR.version, filename: COLOUR_FILE },
            { variant: 'HM0360', version: NIGHT.version, filename: NIGHT_FILE },
        ])
        await AsyncStorage.setItem(KEY, JSON.stringify(old))
        const { result } = await open()
        expect(result.current.updateRecord).toEqual(old)

        expect(await run(result, { himaxSource: 'download' })).toBe(true)

        expect(camera.transfers()).toEqual([NIGHT_FILE])
        expect(camera.flashes()).toEqual([`AI firmware ${NIGHT_FILE} 0x2222`])
        expect(camera.runs()).toBe(NAME.HM0360)
        expect(await stored()).toBeNull()
    })
})

/**
 * Update software with both processors behind (#529, #527): across Seeed PR
 * 284 a camera with one processor new and the other old answers its AI
 * commands late or not at all, so each `AI firmware` goes while both are old
 * or both are new. The Bluetooth update stays between the two installs; both
 * files are on the card before it, so none crosses it either.
 */
describe('useFirmwareUpdate, the AI half of a combined Bluetooth and AI update', () => {
    it('sends both and installs image 1 without a restart, and after the Bluetooth update installs image 2 from the card', async () => {
        const camera = fakeCamera(OLD_NIGHT_CAMERA)
        const first = await open()

        expect(await run(first.result, { himaxSource: 'download', stopAfterFirstImage: true })).toBe(true)

        expect(camera.transfers()).toEqual([COLOUR_FILE, NIGHT_FILE])
        expect(camera.flashes()).toEqual([`AI firmware ${COLOUR_FILE} 0x1111`])
        expect(camera.commands()).not.toContain('AI reset')
        expect(camera.commands()).not.toContain('AI dpd')
        expect(first.result.current.pairProgress).toEqual({ total: 2, onCard: 2, done: 1 })
        expect(first.result.current.stoppedAfterFirstImage).toBe(true)
        expect(await stored()).toEqual(expect.objectContaining({
            endVariant: 'HM0360',
            sent: 1,
            flashed: 1,
            images: [
                { variant: 'RP3', version: COLOUR.version, filename: COLOUR_FILE, onCard: true, crc: '0x1111' },
                { variant: 'HM0360', version: NIGHT.version, filename: NIGHT_FILE, onCard: true, crc: '0x2222' },
            ],
        }))
        await first.unmount()

        // The new Bluetooth firmware restarts the AI processor into image 1
        camera.restartByBluetooth()
        camera.log.length = 0
        const second = await open()
        expect(second.result.current.updateRecord).toEqual(expect.objectContaining({ sent: 1, flashed: 1 }))

        expect(await run(second.result, { himaxSource: 'sdcard' })).toBe(true)
        expect(second.result.current.stoppedAfterFirstImage).toBe(false)

        expect(camera.transfers()).toEqual([])
        expect(camera.flashes()).toEqual([`AI firmware ${NIGHT_FILE} 0x2222`])
        expect(camera.runs()).toBe(NAME.HM0360)
        expect(camera.cam.images).toEqual([{ variant: 'RP3', version: COLOUR.version }, { variant: 'HM0360', version: NIGHT.version }])
        expect(await stored()).toBeNull()
    })
})

/**
 * Charles Palmer's request (#627): the firmware has no command to delete a
 * file, so a repeated test of the update would send nothing once both images
 * are on the card. Advanced can send them again.
 */
describe('useFirmwareUpdate, sending the files again', () => {
    it('sends both images even when the card has them with the right CRC, reading nothing off the card', async () => {
        const camera = fakeCamera(OLD_NIGHT_CAMERA, { card: { [COLOUR_FILE]: '0x1111', [NIGHT_FILE]: '0x2222' } })
        const { result } = await open()
        // What the screen read on opening is not part of the update
        camera.log.length = 0

        expect(await run(result, { himaxSource: 'download', resendFiles: true })).toBe(true)

        expect(camera.transfers()).toEqual([COLOUR_FILE, NIGHT_FILE])
        expect(camera.commands().filter(line => line === 'AI dir' || line.startsWith('AI crc '))).toEqual([])
        expect(camera.flashes()).toEqual([`AI firmware ${COLOUR_FILE} 0x1111`, `AI firmware ${NIGHT_FILE} 0x2222`])
    })

    it('is off unless asked', async () => {
        const camera = fakeCamera(OLD_NIGHT_CAMERA, { card: { [COLOUR_FILE]: '0x1111', [NIGHT_FILE]: '0x2222' } })
        const { result } = await open()

        expect(await run(result, { himaxSource: 'download' })).toBe(true)

        expect(camera.transfers()).toEqual([])
    })
})

/**
 * #527: across Seeed PR 284 image 2's install cannot go across an older
 * Bluetooth firmware, so the Engineer Console's AI update stops after image 1
 * when the Bluetooth firmware is behind, as Update software does. The screen
 * passes `stopAfterFirstImage` from this reading.
 */
describe('useFirmwareUpdate, the Bluetooth firmware behind', () => {
    const catalogueBle = (version: string) => (ReferenceDataService.getLatestFirmware as jest.Mock)
        .mockImplementation(async (target: string) => (target === 'ble' ? { version } : COLOUR))

    it('reads the Bluetooth firmware as behind when the catalogue has a newer release', async () => {
        fakeCamera(OLD_NIGHT_CAMERA)
        catalogueBle('0.30.65')
        const { result } = await open()

        expect(result.current.bleBehind).toBe(true)
    })

    it.each(['0.30.64', '0.30.63'])('does not, against a catalogue at %s', async (version) => {
        fakeCamera(OLD_NIGHT_CAMERA)
        catalogueBle(version)
        const { result } = await open()

        expect(result.current.bleBehind).toBe(false)
    })
})

describe('useFirmwareUpdate, an image picked on the phone', () => {
    it('sends it under its given name and installs it alone with the CRC its transfer computed, keeping no record', async () => {
        const camera = fakeCamera(OLD_NIGHT_CAMERA)
        const { result } = await open()
        const bytes = new Uint8Array([0x63, 0x6b, 0x42, 0x53, 1, 2, 3])

        expect(await run(result, {
            himaxFile: { name: 'output.img', bytes, filename: TEST_FILE, variant: 'HM0360', version: TEST_BUILD },
        })).toBe(true)

        expect(TEST_FILE).toBe('H6C03903.IMG')
        expect(runFileTransferPipeline).toHaveBeenCalledWith(device, expect.objectContaining({ filename: TEST_FILE, data: bytes }))
        expect(camera.flashes()).toEqual([`AI firmware ${TEST_FILE} 0x3333`])
        expect(ReferenceDataService.getLatestHimaxByVariant).not.toHaveBeenCalled()
        expect(camera.cam.images[camera.cam.running]).toEqual({ variant: 'HM0360', version: TEST_BUILD })
        expect(result.current.pairProgress).toEqual({ total: 1, onCard: 1, done: 1 })
        expect(result.current.newVersion).toBe(TEST_BUILD)
        expect(await stored()).toBeNull()
    })
})
