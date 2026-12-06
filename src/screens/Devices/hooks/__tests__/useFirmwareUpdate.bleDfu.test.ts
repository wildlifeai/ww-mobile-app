import { act, renderHook } from '@testing-library/react-native'

import { useFirmwareUpdate } from '../useFirmwareUpdate'
import { createBleSession } from '../../../../ble/session/createBleSession'
import { DfuService } from '../../../../services/DfuService'
import FirmwareService from '../../../../services/FirmwareService'
import ReferenceDataService from '../../../../services/ReferenceDataService'

// What the phone hears on a scan, and everything the update does, in order
const mockBle = {
    advertising: [] as Array<{ id: string; name: string }>,
    listeners: new Set<(peripheral: { id: string; name: string }) => void>(),
    events: [] as string[],
}

jest.mock('react-native-ble-manager', () => ({
    __esModule: true,
    default: {
        addListener: jest.fn((_event: string, listener: (peripheral: { id: string; name: string }) => void) => {
            mockBle.listeners.add(listener)
            return { remove: () => mockBle.listeners.delete(listener) }
        }),
        scan: jest.fn(async () => {
            mockBle.events.push('scan')
            await Promise.resolve()
            for (const peripheral of mockBle.advertising) mockBle.listeners.forEach((listener) => listener(peripheral))
        }),
        stopScan: jest.fn(async () => {}),
    },
}))
jest.mock('../../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))
jest.mock('../../../../ble/session/createBleSession', () => ({ createBleSession: jest.fn() }))
jest.mock('../../../../ble/protocol/fileTransfer', () => ({ runFileTransferPipeline: jest.fn() }))
jest.mock('../../../../ble/workflows/configVerification', () => ({ verifyConfigDefaults: jest.fn() }))
jest.mock('../../../../services/DfuService', () => ({ DfuService: { startDFU: jest.fn() } }))
jest.mock('../../../../services/FirmwareService', () => ({
    __esModule: true,
    default: {
        ensureFirmwareDownloaded: jest.fn(async (fw: { version: string }) => `file:///firmware/${fw.version}.zip`),
        readFirmwareAsBytes: jest.fn(),
        holdCache: jest.fn(),
    },
}))
jest.mock('../../../../services/ReferenceDataService', () => ({
    __esModule: true,
    default: { getLatestFirmware: jest.fn(), getActiveFirmwares: jest.fn(), getLatestHimaxByVariant: jest.fn() },
}))
const mockConnect = jest.fn(async () => { mockBle.events.push('connect') })
const mockDisconnect = jest.fn(async () => { mockBle.events.push('phone disconnects') })
jest.mock('../../../../hooks/useBle', () => ({ useBle: () => ({ connectDevice: mockConnect, disconnectDevice: mockDisconnect }) }))
const mockDispatch = jest.fn()
jest.mock('../../../../redux', () => ({ useAppDispatch: () => mockDispatch }))
jest.mock('expo-keep-awake', () => ({ activateKeepAwakeAsync: jest.fn(async () => {}), deactivateKeepAwake: jest.fn() }))

const CAMERA = { id: 'AA:BB', name: 'WILD-CAAE' }
const BOOTLOADER = { id: 'DF:U0', name: 'WW500_DFU' }
const RELEASE = { id: 'fw-ble', type: 'ble', version: '0.30.64', locationPath: 'ble/0.30.64.zip' } as any

/**
 * The camera's BLE processor: `ver` answers the build it runs, which the DFU
 * replaces. `startDFU` is held when `holdDfu` is set, until the test lets it go.
 */
const fakeCamera = (options: { battery?: number; holdDfu?: boolean } = {}) => {
    const state = { running: '00.30.62', letDfuFinish: () => {} }
    ;(createBleSession as jest.Mock).mockImplementation(() => ({
        execute: jest.fn(async (build: () => any) => {
            const line: string = build().build()
            mockBle.events.push(line)
            if (line === 'battery') return options.battery ?? 80
            if (line === 'ver') return state.running
            return true
        }),
    }))
    ;(DfuService.startDFU as jest.Mock).mockImplementation(async (address: string, uri: string, onProgress: (p: number) => void) => {
        mockBle.events.push(`DFU ${address} ${uri}`)
        onProgress(30)
        if (options.holdDfu) await new Promise<void>((resolve) => { state.letDfuFinish = resolve })
        onProgress(100)
        state.running = '00.30.64'
    })
    return state
}

/** Run the update to its end, moving the fake timers through its waits and scans */
const finish = async (update: Promise<boolean>): Promise<boolean> => {
    let done = false
    update.then(() => { done = true }, () => { done = true })
    for (let i = 0; i < 200 && !done; i++) {
        await act(() => jest.advanceTimersByTimeAsync(500))
    }
    return update
}

const open = async (device: any = { ...CAMERA, connected: true }) => {
    const hook = await renderHook(({ device: d }: { device: any }) => useFirmwareUpdate({ target: 'ble', device: d }), { initialProps: { device } })
    await act(() => jest.advanceTimersByTimeAsync(0))
    expect(hook.result.current.isPreflightDone).toBe(true)
    return hook
}

/** Start the update, handing back its promise unawaited (wrapped, or the await would wait for it) */
const start = async (result: { current: ReturnType<typeof useFirmwareUpdate> }, options?: Parameters<ReturnType<typeof useFirmwareUpdate>['startUpdate']>[0]) => {
    let update: Promise<boolean> = Promise.resolve(false)
    await act(async () => { update = result.current.startUpdate(options) })
    return { update }
}

const release = jest.fn()

beforeEach(() => {
    mockBle.advertising = [BOOTLOADER, CAMERA]
    mockBle.listeners.clear()
    mockBle.events = []
    ;(ReferenceDataService.getLatestFirmware as jest.Mock).mockResolvedValue(RELEASE)
    ;(FirmwareService.holdCache as jest.Mock).mockReturnValue(release)
})

describe('useFirmwareUpdate, the Bluetooth update', () => {
    it('reads the battery, the running build and the latest release before anything is written', async () => {
        fakeCamera({ battery: 25 })
        const { result } = await open()

        expect(mockBle.events).toEqual(['battery', 'ver'])
        expect(ReferenceDataService.getLatestFirmware).toHaveBeenCalledWith('ble')
        expect(result.current.latestFirmware).toBe(RELEASE)
        expect(result.current.previousVersion).toBe('0.30.62')
        expect(result.current.isBatteryLow).toBe(true)
        expect(result.current.isLikelyExternalPower).toBe(false)
    })

    it('sends dfu, flashes the bootloader it finds, then reconnects and sets the clock before reading the new build', async () => {
        fakeCamera()
        const { result } = await open()
        mockBle.events = []

        const finished = await finish((await start(result)).update)

        expect(finished).toBe(true)
        expect(FirmwareService.ensureFirmwareDownloaded).toHaveBeenCalledWith(RELEASE, expect.any(Object))
        expect(mockBle.events).toEqual([
            'dfu',
            'dis',
            'phone disconnects',
            'scan',
            'DFU DF:U0 file:///firmware/0.30.64.zip',
            'scan',
            'connect',
            expect.stringMatching(/^setutc \d{4}-\d{2}-\d{2}T/),
            'ver',
        ])
        expect(result.current.isComplete).toBe(true)
        expect(result.current.newVersion).toBe('0.30.64')
        expect(result.current.progress).toBe(1)
        // The disconnect banner is held off for the update, and the cached package kept
        expect(mockDispatch.mock.calls.map(([action]) => action.payload)).toEqual([
            { id: CAMERA.id, status: true },
            { id: CAMERA.id, status: false },
        ])
        expect(release).toHaveBeenCalledTimes(1)
    })

    it('flashes a package picked on the phone, downloading nothing', async () => {
        fakeCamera()
        const { result } = await open()

        const finished = await finish((await start(result, { bleFile: { uri: 'file:///cache/ww500_0.30.65.zip', name: 'ww500_0.30.65.zip' } })).update)

        expect(finished).toBe(true)
        expect(FirmwareService.ensureFirmwareDownloaded).not.toHaveBeenCalled()
        expect(DfuService.startDFU).toHaveBeenCalledWith(BOOTLOADER.id, 'file:///cache/ww500_0.30.65.zip', expect.any(Function))
    })

    it('stops before any DFU when the bootloader is not found', async () => {
        fakeCamera()
        mockBle.advertising = [CAMERA]
        const { result } = await open()

        const finished = await finish((await start(result)).update)

        expect(finished).toBe(false)
        expect(DfuService.startDFU).not.toHaveBeenCalled()
        expect(result.current.isFailed).toBe(true)
        expect(result.current.errorMsg).toBe('Bootloader not found. Make sure the device is nearby.')
        expect(mockDispatch).toHaveBeenLastCalledWith(expect.objectContaining({ payload: { id: CAMERA.id, status: false } }))
        expect(release).toHaveBeenCalledTimes(1)
    })

    it('fails when the camera does not come back after the DFU', async () => {
        fakeCamera()
        mockBle.advertising = [BOOTLOADER]
        const { result } = await open()

        const finished = await finish((await start(result)).update)

        expect(finished).toBe(false)
        expect(mockConnect).not.toHaveBeenCalled()
        expect(result.current.errorMsg).toBe('Device not found after DFU reboot.')
    })

    it('sends nothing without a release in the catalogue', async () => {
        fakeCamera()
        ;(ReferenceDataService.getLatestFirmware as jest.Mock).mockResolvedValue(null)
        const { result } = await open()
        mockBle.events = []

        const finished = await finish((await start(result)).update)

        expect(finished).toBe(false)
        expect(mockBle.events).toEqual([])
        expect(result.current.errorMsg).toBe('No firmware available for download. Sync reference data first.')
    })

    // A camera that a failed update left in its bootloader is flashed where it
    // is, and restarts under its own name, which this screen does not know
    it('flashes a camera already in its bootloader without dfu or a scan, and stops there', async () => {
        fakeCamera()
        const { result } = await open({ ...BOOTLOADER, connected: false })
        expect(mockBle.events).toEqual([])

        const finished = await finish((await start(result)).update)

        expect(finished).toBe(true)
        expect(mockBle.events).toEqual(['DFU DF:U0 file:///firmware/0.30.64.zip'])
        expect(mockConnect).not.toHaveBeenCalled()
        expect(result.current.newVersion).toBe('0.30.64')
    })

    // The camera drops the link to restart into its bootloader, and the DFU
    // library connects to the bootloader itself
    it('takes the lost link while the DFU runs as expected, and shows the DFU progress', async () => {
        const camera = fakeCamera({ holdDfu: true })
        const { result, rerender } = await open()

        const { update } = await start(result)
        for (let i = 0; i < 20 && result.current.phase !== 'flashing'; i++) {
            await act(() => jest.advanceTimersByTimeAsync(500))
        }
        expect(result.current.phase).toBe('flashing')
        await rerender({ device: { ...CAMERA, connected: false } })

        expect(result.current.isFailed).toBe(false)
        // 30% of the DFU, between the scan (18%) and the restart (82%)
        expect(result.current.progress).toBeCloseTo(0.18 + 0.3 * 0.64)

        await rerender({ device: { ...CAMERA, connected: true } })
        camera.letDfuFinish()
        expect(await finish(update)).toBe(true)
    })
})

/**
 * #611: the DFU drops the link, so the pre-flight runs again once the camera
 * is back. It read the new build over the one the update started from, and
 * the result card showed the new version as Previous too, then "Versions match".
 */
describe('useFirmwareUpdate, the versions the Bluetooth update reports', () => {
    /** Update with the link dropping while the DFU runs and back before it ends, then let the pre-flight read the camera again */
    const updateAcrossTheRestart = async (startsOn: string) => {
        const camera = fakeCamera({ holdDfu: true })
        camera.running = startsOn
        const hook = await open()

        const { update } = await start(hook.result)
        for (let i = 0; i < 20 && hook.result.current.phase !== 'flashing'; i++) {
            await act(() => jest.advanceTimersByTimeAsync(500))
        }
        await hook.rerender({ device: { ...CAMERA, connected: false } })
        await hook.rerender({ device: { ...CAMERA, connected: true } })
        camera.letDfuFinish()
        expect(await finish(update)).toBe(true)
        await act(() => jest.advanceTimersByTimeAsync(0))
        // The pre-flight ran again, on opening and once the camera was back
        expect(mockBle.events.filter(event => event === 'battery')).toHaveLength(2)
        expect(hook.result.current.isPreflightDone).toBe(true)
        return hook
    }

    it('keeps the version it started from as Previous after the camera comes back', async () => {
        const { result } = await updateAcrossTheRestart('00.30.63')

        expect(result.current.previousVersion).toBe('0.30.63')
        expect(result.current.newVersion).toBe('0.30.64')

        // Update software's retry reads the camera afresh
        await act(async () => { result.current.rerunPreflight() })
        await act(() => jest.advanceTimersByTimeAsync(0))
        expect(result.current.previousVersion).toBe('0.30.64')
    })

    it('reports the same version twice when the same build is installed again', async () => {
        const { result } = await updateAcrossTheRestart('00.30.64')

        expect(result.current.previousVersion).toBe('0.30.64')
        expect(result.current.newVersion).toBe('0.30.64')
    })
})
