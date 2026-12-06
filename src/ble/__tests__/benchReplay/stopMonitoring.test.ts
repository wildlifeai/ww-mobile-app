import { endDeploymentSequence } from '../../../hooks/useMonitoringActions'
import { DeploymentService } from '../../../services/DeploymentService'
import { BLE_PROTOCOL_TIMINGS } from '../../protocol/protocolConstants'
import { benchFixture, replayCamera } from '../../../../tests/setup/helpers/bleReplay'

jest.mock('../../../services/DeploymentService', () => ({ DeploymentService: { endDeployment: jest.fn(async () => {}) } }))
jest.mock('../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

const fakeProgress = () => {
    const logs: string[] = []
    return {
        logs,
        addLog: (line: string) => { logs.push(line) },
        setFinishStep: jest.fn(),
        setFinishProgress: jest.fn(),
    } as any
}

/**
 * Stop Monitoring on WILD-W3CL, 27 Nov 2026, from the final check-in to `dis`.
 * The AI processor refused `setdid` on its way to sleep (`Error: going to
 * sleep, try again.`, Seeed issue 207). Before PR #564 setdid did not read that
 * line, waited out its 8 s timeout and only then sent again, most of the 20 s
 * the camera's steps share. Now the refusal is answered by the next Sleep.
 */
describe('Stop Monitoring, replayed from the bench (PR #564)', () => {
    it('sends setdid again just after the Sleep that follows its refusal, and the stop completes', async () => {
        const camera = replayCamera(benchFixture(__dirname, 'stop-monitoring-w3cl.txt'))
        const progress = fakeProgress()
        const quiesceDevice = jest.fn(async () => {})

        const result = await camera.play(() => endDeploymentSequence({
            bleDevice: camera.peripheral, deploymentId: 'dep-1', userId: 'user-1', notes: '', quiesceDevice, progress, disconnect: true,
        }))

        expect(result).toEqual({ cameraAnswered: true })
        expect(camera.at('> AI setdid *', 2) - camera.at('< Sleep')).toBe(BLE_PROTOCOL_TIMINGS.SLEEP_SETTLE_MS)
        expect(progress.logs).toEqual(expect.arrayContaining([
            'LoRaWAN: final check-in received', 'Configuration cleared', 'Device stopped', 'Device disconnected',
        ]))
        expect(DeploymentService.endDeployment).toHaveBeenCalledWith('dep-1', 'user-1', '')
    })
})
