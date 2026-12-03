import { renderHook, act } from '@testing-library/react-native'
import { Alert } from 'react-native'

import { useDevDeployment } from '../useDevDeployment'
import { DeploymentService } from '../../../../services/DeploymentService'
import { DeviceService } from '../../../../services/DeviceService'
import * as pipeline from '../../../../ble/workflows/deploymentPipeline'
import { LORAWAN_OFF_NO_DEVEUI } from '../../../../ble/workflows/lorawanPing'
import { resetFakeDatabase, seedRows } from '../../../../../tests/setup/helpers/fakeDatabase'

/**
 * #619: the Dev Deployment Test writes op32 and records it through the same
 * steps as Start Monitoring, from its LoRaWAN switch, so it follows the same
 * rule: a camera with no DevEUI on its record is deployed with LoRaWAN off and
 * asked for no check-in, whatever the switch says. It runs no LoRaWAN test.
 */

const mockState = {
	devices: { 'ble-1': { id: 'ble-1', name: 'WILD-JEI5', connected: true } },
	authentication: { user: { id: 'user-1' }, currentOrganisation: { id: 'org-1' } },
}
const mockProject = {
	id: 'project-1', name: 'Sinbad Skink Survey', capture_method_id: 1, model_id: null,
	lorawan_required: true, lorawan_ping_minutes: 240, record_gps_in_images: false,
}
/** Every line the camera is sent */
const mockSent: string[] = []
const mockExecute = jest.fn(async (command: any): Promise<any> => {
	if (typeof command === 'string') {
		mockSent.push(command)
		return command === 'getops' ? Array(37).fill('0') : 80
	}
	const ctx = command()
	if (!ctx?.build) return true
	const line: string = ctx.build()
	mockSent.push(line)
	if (line !== 'ping') return true
	ctx.collect('OK')
	return ctx.parser()
})
const mockSession = { execute: mockExecute }
const mockMonitoring = { isMonitoring: false, setIsMonitoring: jest.fn() }
const mockCamera = { switchTo: jest.fn(async () => true), refresh: jest.fn(), activeCamera: 'RP3', isBusy: false, stage: null }
const mockSelfTest = { bits: 0, issues: [], isChecking: false, refresh: jest.fn() }
// One function each for the whole file: a new one per render re-runs the effects that depend on it
const mockConfig = { configure: jest.fn() }
const mockBle = { disconnectDevice: jest.fn() }
const mockGps = { getLocation: jest.fn(), location: null }
const mockDeviceSettings = { quiesceDevice: jest.fn() }

jest.mock('../../../../redux', () => ({ useAppSelector: (select: (state: any) => any) => select(mockState) }))
jest.mock('../../../../redux/slices/authSlice', () => ({
	selectCurrentOrganisation: (state: any) => state.authentication.currentOrganisation,
}))
jest.mock('../../../../database', () => ({
	__esModule: true,
	default: require('../../../../../tests/setup/helpers/fakeDatabase').fakeDatabase,
}))
jest.mock('@react-navigation/native', () => ({
	useFocusEffect: (effect: () => void) => require('react').useEffect(() => { effect() }, [effect]),
}))
jest.mock('../../../../services/DeploymentService', () => ({
	DeploymentService: {
		getActiveDeploymentForDeviceId: jest.fn(), checkServerForOpenDeployment: jest.fn(), createDeployment: jest.fn(),
	},
}))
jest.mock('../../../../services/ProjectService', () => ({
	__esModule: true,
	default: { getProjectsForUserInOrganisation: jest.fn(async () => [mockProject]), updateProject: jest.fn() },
}))
jest.mock('../../../../services/ReferenceDataService', () => ({
	__esModule: true,
	default: { getCaptureMethods: jest.fn(async () => []), getActivitySensitivity: jest.fn(async () => []), getAiModels: jest.fn(async () => []) },
}))
jest.mock('../../../../services/DeviceService', () => ({
	DeviceService: { getDeviceByBluetoothId: jest.fn(), adoptFromServer: jest.fn(), createDevice: jest.fn() },
}))
jest.mock('../../../../hooks/useBleSession', () => ({ useBleSession: () => mockSession }))
jest.mock('../../../../ble/protocol/commandRegistry', () => {
	const actual = jest.requireActual('../../../../ble/protocol/commandRegistry')
	return {
		...actual,
		commandRegistry: {
			getops: 'getops', battery: 'battery', selftest: 'selftest', deveui: 'deveui', setop: jest.fn(), aiflash: jest.fn(),
			ping: actual.commandRegistry.ping, join: actual.commandRegistry.join,
		},
	}
})
jest.mock('../../../../ble/workflows/checkSdCard', () => ({ checkSdCard: jest.fn(async () => ({ totalSpaceKb: 100, freeSpaceKb: 50 })) }))
jest.mock('../../../../ble/protocol/selfTestCache', () => ({ selfTestCache: { waitForFresh: jest.fn(async () => ({ bits: 0 })) } }))
jest.mock('../../../../ble/workflows/deploymentPipeline', () => ({
	resolveFirmwareIds: jest.fn(async () => ({})),
	syncAiModel: jest.fn(), syncTime: jest.fn(), resetOps: jest.fn(async () => null), configureDevice: jest.fn(),
}))
jest.mock('../../../../providers/BleEngineProvider', () => ({ useBleActions: jest.fn() }))
jest.mock('../../../../hooks/useDeploymentConfiguration', () => ({
	useDeploymentConfiguration: () => mockConfig,
	deploymentPingMinutes: jest.requireActual('../../../../hooks/useDeploymentConfiguration').deploymentPingMinutes,
}))
jest.mock('../../../../hooks/useBle', () => ({ useBle: () => mockBle }))
jest.mock('../../../../hooks/useGPSLocation', () => ({ useGPSLocation: () => mockGps }))
jest.mock('../../../../hooks/useDeviceSettings', () => ({
	useDeviceSettings: () => mockDeviceSettings,
	OP_PARAMETER: { NUM_PICTURES: 5, LED_BRIGHTNESS: 9, MD_FLASH_BRIGHTNESS_PERCENT: 22, LORAWAN_PING_MINUTES: 32, FLASH_MODE: 34 },
	FACTORY_DEFAULTS: { 22: 50 },
}))
jest.mock('../../../../hooks/useMonitoringActions', () => ({ useMonitoringActions: () => mockMonitoring, endDeploymentSequence: jest.fn() }))
jest.mock('../../../../hooks/useCameraSwitch', () => ({
	useCameraSwitch: () => mockCamera,
	CAMERA_VARIANT_LABELS: { RP3: 'Colour', HM0360: 'Black & White', unknown: 'Unknown' },
}))
jest.mock('../../../../hooks/useDeviceSelfTest', () => ({ useDeviceSelfTest: () => mockSelfTest }))
jest.mock('../../../../utils/helpers', () => ({ sleep: jest.fn(async () => {}) }))
jest.mock('../../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

const deviceService = DeviceService as jest.Mocked<typeof DeviceService>
const createDeployment = DeploymentService.createDeployment as jest.Mock
const configureDevice = pipeline.configureDevice as jest.Mock

const settle = async () => {
	await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })
}

/** Start a dev deployment, LoRaWAN switch on, of the phone's row for the camera */
const startWith = async (deviceEui: string | undefined) => {
	deviceService.getDeviceByBluetoothId.mockResolvedValue({ id: 'device-here', deviceEui } as any)
	const hook = await renderHook(() => useDevDeployment({ deviceId: 'ble-1', bleDeviceId: 'ble-1', navigation: {} }))
	await settle()
	expect(hook.result.current.lorawanOverride).toBe(true)
	mockSent.length = 0
	await act(async () => { await hook.result.current.handleStartDeployment() })
	return hook
}

beforeEach(() => {
	jest.spyOn(Alert, 'alert').mockImplementation(() => {})
	resetFakeDatabase()
	seedRows('user_roles', [{ userId: 'user-1', role: 'project_member', scopeType: 'project', scopeId: 'project-1', isActive: true }])
	;(DeploymentService.getActiveDeploymentForDeviceId as jest.Mock).mockResolvedValue(undefined)
	;(DeploymentService.checkServerForOpenDeployment as jest.Mock).mockResolvedValue({ kind: 'none' })
	createDeployment.mockResolvedValue({ id: 'dep-new-0001', deploymentStart: new Date() })
})

afterEach(async () => {
	// The move to the live monitor, 1.5 s after the start
	await act(async () => { await jest.advanceTimersByTimeAsync(2000) })
})

describe('Dev Deployment Test and the DevEUI on the camera\'s record (#619)', () => {
	it('deploys a camera with none with LoRaWAN off, records 0 and asks for no check-in', async () => {
		const { result } = await startWith(undefined)

		expect(configureDevice).toHaveBeenCalledWith(expect.anything(), expect.anything(),
			expect.objectContaining({ lorawanRequired: false }), expect.anything(), expect.anything())
		expect(createDeployment).toHaveBeenCalledWith(expect.objectContaining({ lorawanPingMinutes: 0 }))
		expect(mockSent).not.toContain('ping')
		expect(mockSent).not.toContain('join')
		expect(result.current.finishLogs).toContain(LORAWAN_OFF_NO_DEVEUI)
	})

	it("deploys a camera with one at the project's period and asks for its first check-in, as before", async () => {
		const { result } = await startWith('3B4AFAFEFFDA68D8')

		expect(configureDevice).toHaveBeenCalledWith(expect.anything(), expect.anything(),
			expect.objectContaining({ lorawanRequired: true, lorawanPingMinutes: 240 }), expect.anything(), expect.anything())
		expect(createDeployment).toHaveBeenCalledWith(expect.objectContaining({ lorawanPingMinutes: 240 }))
		expect(mockSent).toContain('ping')
		expect(result.current.finishLogs).toContain('LoRaWAN: first check-in sent')
	})
})
