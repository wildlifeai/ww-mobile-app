import { act, renderHook } from '@testing-library/react-native'

import { AI_NOT_ANSWERING_MSG, useFirmwareStatus } from '../../../screens/Devices/hooks/useFirmwareStatus'
import ReferenceDataService from '../../../services/ReferenceDataService'
import { benchFixture, replayCamera } from '../../../../tests/setup/helpers/bleReplay'

jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))
jest.mock('../../../services/ReferenceDataService', () => ({
    __esModule: true,
    default: { getLatestFirmware: jest.fn(), getLatestHimaxByVariant: jest.fn() },
}))

const build = (cameraVariant: 'RP3' | 'HM0360' | null, version: string) => ({ id: `fw-${version}`, version, cameraVariant }) as any
const COLOUR = build('RP3', 'WW500_C02 01:36:23 Nov 28 2026')
const NIGHT = build('HM0360', 'WW500_C02 01:36:22 Nov 28 2026')

/**
 * #613: Firmware Status on WILD-JEI5 with its AI processor hung, 3 December
 * 2026. The Bluetooth row stayed on "Checking…" although `ver` had answered,
 * two checks ran at once, and after 30 s the screen said the camera may have
 * gone to sleep, while the BLE processor had twice said the AI processor was
 * not responding. Now the first of those lines ends the check.
 */
describe('Firmware Status with a hung AI processor, replayed from the bench (#613)', () => {
    beforeEach(() => {
        ;(ReferenceDataService.getLatestFirmware as jest.Mock).mockImplementation(async (type: string) =>
            (type === 'ble' ? build(null, '0.30.64') : COLOUR))
        ;(ReferenceDataService.getLatestHimaxByVariant as jest.Mock).mockImplementation(async (variant: string) =>
            (variant === 'RP3' ? COLOUR : NIGHT))
    })

    it('ends on the first "AI processor not responding", keeps the Bluetooth version and says to restart', async () => {
        const camera = replayCamera(benchFixture(__dirname, 'firmware-status-hung-ai-ble-0.30.64-jei5.txt'))
        // Mounting on a connected camera starts the check, as on the bench
        const { result } = await renderHook(() => useFirmwareStatus({ device: camera.peripheral }))

        let endedAt = 0
        await act(async () => {
            await camera.play(async () => {
                const startedAt = Date.now()
                // The screen's own call on focus, while the hook's check runs: it
                // joins that check, so `ver` and `AI ver` go out once each
                await result.current.checkStatus()
                endedAt = Date.now() - startedAt
                // The second line, for the `AI ver` the BLE processor held, comes
                // 10 s on, to a check that is over
                await new Promise(resolve => setTimeout(resolve, 12_000))
            })
        })

        expect(endedAt - camera.at('< AI processor not responding')).toBeLessThan(100)
        expect(camera.at('< AI processor not responding', 2)).toBeLessThan(endedAt + 12_000)
        expect(camera.timeline.filter(e => e.dir === '>').map(e => e.text)).toEqual(['ver', 'AI ver', 'AI ver'])
        expect(result.current.isChecking).toBe(false)
        expect(result.current.errorMsg).toBe(AI_NOT_ANSWERING_MSG)
        expect(result.current.errorMsg).not.toMatch(/sleep/)
        expect(result.current.statuses.ble).toEqual(expect.objectContaining({
            currentVersion: '0.30.64',
            latestVersion: '0.30.64',
            isOutdated: false,
        }))
        // Not heard, and no earlier verdict to keep
        expect(result.current.statuses.himax.currentVersion).toBe('Unknown')
    })
})
