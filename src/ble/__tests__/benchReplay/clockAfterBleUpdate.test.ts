import { createBleSession } from '../../session/createBleSession'
import { afterBleRestart } from '../../../screens/Devices/hooks/useFirmwareUpdate'
import { benchFixture, replayCamera } from '../../../../tests/setup/helpers/bleReplay'

// The hook's module needs these to load; afterBleRestart itself uses none of them
jest.mock('react-native-ble-manager', () => ({
    __esModule: true,
    default: { addListener: jest.fn(() => ({ remove: jest.fn() })), scan: jest.fn(async () => {}), stopScan: jest.fn(async () => {}) },
}))
jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))
jest.mock('../../protocol/fileTransfer', () => ({ runFileTransferPipeline: jest.fn() }))
jest.mock('../../../services/DfuService', () => ({ DfuService: { startDFU: jest.fn() } }))
jest.mock('../../../services/FirmwareService', () => ({ __esModule: true, default: {} }))
jest.mock('../../../services/ReferenceDataService', () => ({ __esModule: true, default: {} }))
jest.mock('../../../hooks/useBle', () => ({ useBle: () => ({ connectDevice: jest.fn(), disconnectDevice: jest.fn() }) }))
jest.mock('../../../redux', () => ({ useAppDispatch: () => jest.fn() }))
jest.mock('expo-keep-awake', () => ({ activateKeepAwakeAsync: jest.fn(async () => {}), deactivateKeepAwake: jest.fn() }))

/**
 * #578: after Update software's Bluetooth step the camera's clocks read 2024,
 * because the update's reconnect went straight to `ver` and never sent the
 * `setutc` a normal connection sends. WILD-CNKW on 28 Nov 2026, with the fix.
 */
describe("Update software's Bluetooth step, replayed from the bench (#578)", () => {
    it('sets the clock before it reads the new version', async () => {
        const camera = replayCamera(benchFixture(__dirname, 'clock-after-ble-update-cnkw.txt'))
        const lines: string[] = []

        const version = await camera.play(() => afterBleRestart(createBleSession(camera.peripheral), line => lines.push(line)))

        expect(version).toBe('00.30.63')
        expect(camera.timeline[0].text).toMatch(/^setutc \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
        expect(lines).toEqual(['Camera clock set.', 'Querying new firmware version...', 'New version: 00.30.63'])
    })
})
