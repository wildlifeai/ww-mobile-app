import { renderHook, act } from '@testing-library/react-native'
import { Alert } from 'react-native'

import { useStartDeployment } from '../useStartDeployment'
import { DeploymentService } from '../../../../services/DeploymentService'
import { InitPayload } from '../../../../navigation/types'
import { batteryLowWarning } from '../../../../utils/initWarnings'
import { selfTestWarnings } from '../../../../utils/deviceSelfTest'
import { resetFakeDatabase, seedRows } from '../../../../../tests/setup/helpers/fakeDatabase'

/**
 * #589: BLE 0.30.64 keeps self-test bit 12 until it has been reported. Once
 * Start Monitoring has shown the warning, it sends `selftest ack` with the
 * reading in the background. The warning stays on screen for the visit
 * (Victor, 30 November 2026); the next connection's reading has no bit 12.
 */

const CONFIG_DAMAGED = selfTestWarnings(0x1000)[0]

const mockState = {
	devices: { 'ble-1': { id: 'ble-1', name: 'WILD-TEST', connected: true } },
	authentication: { user: { id: 'user-1' }, currentOrganisation: { id: 'org-1' } },
}
const mockProjects = [{ id: 'project-1', name: 'Sinbad Gully', capture_method_id: 1, model_id: null, lorawan_required: false }]
const mockSent: string[] = []
let mockAckReply = 'Error bits = 0x0000'
const mockExecute = jest.fn(async (command: any): Promise<any> => {
	// The registry's real `selftestAck`, read as the camera answers it
	if (typeof command === 'function') {
		const ctx = command()
		mockSent.push(ctx.build())
		ctx.collect(mockAckReply)
		return ctx.parser()
	}
	mockSent.push(command)
	if (command === 'getops') return Array(37).fill('0')
	return 'v1.0.0'
})
const mockSession = { execute: mockExecute }
const mockMonitoring = { isMonitoring: false, setIsMonitoring: jest.fn() }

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
	DeploymentService: { checkServerForOpenDeployment: jest.fn(), createDeployment: jest.fn() },
}))
jest.mock('../../../../services/DeploymentPhotoService', () => ({
	DeploymentPhotoService: { uploadPendingPhotos: jest.fn(), removeLocalPhoto: jest.fn() },
}))
jest.mock('../../../../services/ProjectService', () => ({
	__esModule: true,
	default: {
		getProjectById: jest.fn(async (id: string) => mockProjects.find(p => p.id === id) ?? null),
		getProjectsForUserInOrganisation: jest.fn(async () => mockProjects),
	},
}))
jest.mock('../../../../services/ReferenceDataService', () => ({
	__esModule: true,
	default: { getCaptureMethods: jest.fn(async () => []), getActivitySensitivity: jest.fn(async () => []) },
}))
jest.mock('../../../../services/DeviceService', () => ({
	DeviceService: { getDeviceById: jest.fn(async () => ({ id: 'device-1' })) },
}))
jest.mock('../../../../services/FirmwareService', () => ({
	__esModule: true,
	default: { getFirmwareIdByVersion: jest.fn(async () => null) },
}))
jest.mock('../../../../hooks/useBleSession', () => ({
	useBleSession: (device?: { connected?: boolean }) => (device?.connected ? mockSession : null),
}))
jest.mock('../../../../ble/protocol/commandRegistry', () => {
	const actual = jest.requireActual('../../../../ble/protocol/commandRegistry')
	return {
		...actual,
		commandRegistry: {
			getops: 'getops', version: 'version', network: 'network', slots: 'slots', disconnect: 'disconnect',
			selftestAck: actual.commandRegistry.selftestAck,
		},
	}
})
jest.mock('../../../../ble/workflows/checkSdCard', () => ({ checkSdCard: jest.fn() }))
jest.mock('../../../../ble/workflows/lorawanPing', () => ({
	testLorawan: jest.fn(), lorawanRequiredWarning: jest.fn(), LORAWAN_REQUIRED_WARNING: 'LoRaWAN',
	lorawanRegistrationWarning: jest.fn(), LORAWAN_REGISTRATION_WARNING: 'This camera',
	requestLorawanCheckIn: jest.fn(async () => 'sent'), describeLorawanCheckIn: jest.fn(() => 'LoRaWAN: first check-in sent'),
}))
jest.mock('../../../../ble/protocol/selfTestCache', () => ({ selfTestCache: { getFresh: jest.fn() } }))
jest.mock('../../../../ble/workflows/deploymentPipeline', () => ({
	deploymentConfiguredOps: jest.fn(() => new Set()),
	resolveFirmwareIds: jest.fn(async () => ({})),
	syncAiModel: jest.fn(), syncTime: jest.fn(), resetOps: jest.fn(async () => null),
	configureDevice: jest.fn(), measureLight: jest.fn(),
}))
jest.mock('../../../../providers/BleEngineProvider', () => ({ useBleActions: jest.fn() }))
// One function each for the whole file: a new one per render re-runs the effects that depend on it
const mockConfigure = jest.fn()
const mockBle = { disconnectDevice: jest.fn(), connectDevice: jest.fn() }
const mockGetLocation = jest.fn()
jest.mock('../../../../hooks/useDeploymentConfiguration', () => ({ useDeploymentConfiguration: () => ({ configure: mockConfigure }), deploymentPingMinutes: () => null }))
jest.mock('../../../../hooks/useBle', () => ({ useBle: () => mockBle }))
jest.mock('../../../../hooks/useGPSLocation', () => ({ useGPSLocation: () => ({ getLocation: mockGetLocation, location: null }) }))
jest.mock('../../../../hooks/useDeviceSettings', () => ({
	useDeviceSettings: () => ({ quiesceDevice: jest.fn() }),
	OP_PARAMETER: { MODEL_PROJECT: 14, MODEL_VERSION: 15, AE_CHECK_INTERVAL: 24, AE_FLASH_STATE: 25, SLOT_SWITCH: 26, FLASH_MODE: 34 },
}))
jest.mock('../../../../hooks/useMonitoringActions', () => ({ useMonitoringActions: () => mockMonitoring }))
jest.mock('../../../../utils/helpers', () => ({ sleep: jest.fn(async () => {}) }))
jest.mock('../../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

const settle = async () => {
	await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })
}

/** What the pre-deployment checks hand over: bit 12 in the reading and its warning on screen. */
const payload = (overrides: Partial<InitPayload> = {}): InitPayload => ({
	batteryLevel: 15,
	sdCardStatus: { total: 100, free: 50 },
	deviceFirmwareVersion: '00.30.64',
	himaxFirmwareVersion: null,
	aiProcessorFailed: false,
	initErrors: { deviceHealth: [batteryLowWarning(15), CONFIG_DAMAGED] },
	selfTestBits: 0x1000,
	...overrides,
})

const mount = async (initPayload: InitPayload) => {
	const navigation = { addListener: jest.fn(() => jest.fn()), navigate: jest.fn(), goBack: jest.fn(), canGoBack: jest.fn(() => true) }
	const hook = await renderHook(() => useStartDeployment({
		deviceId: 'device-1', bleDeviceId: 'ble-1', projectId: 'project-1', navigation, initPayload,
	}))
	await settle()
	return hook
}

const setConnected = (connected: boolean) => {
	mockState.devices['ble-1'] = { ...mockState.devices['ble-1'], connected }
}

const acks = () => mockSent.filter(c => c.startsWith('selftest ack'))

beforeEach(() => {
	jest.spyOn(Alert, 'alert').mockImplementation(() => {})
	resetFakeDatabase()
	seedRows('projects', mockProjects.map(p => ({ id: p.id, name: p.name })))
	seedRows('user_roles', [{ userId: 'user-1', role: 'project_member', scopeType: 'project', scopeId: 'project-1', isActive: true }])
	;(DeploymentService.checkServerForOpenDeployment as jest.Mock).mockResolvedValue({ kind: 'none' })
	mockSent.length = 0
	mockAckReply = 'Error bits = 0x0000'
	setConnected(true)
})

describe('Start Monitoring acknowledges self-test bit 12 once shown (#589)', () => {
	it('sends the reading, and the warning stays for the visit after the camera clears it', async () => {
		const { result, rerender } = await mount(payload())

		expect(acks()).toEqual(['selftest ack 1000'])
		expect(result.current.initErrors.deviceHealth).toEqual([batteryLowWarning(15), CONFIG_DAMAGED])

		await rerender({})
		await settle()
		expect(result.current.initErrors.deviceHealth).toEqual([batteryLowWarning(15), CONFIG_DAMAGED])
	})

	it('counts Unrecognised as done: no second ack, and the warning stays', async () => {
		mockAckReply = 'Unrecognised'
		const { result, rerender } = await mount(payload())

		await rerender({})
		await settle()

		expect(acks()).toEqual(['selftest ack 1000'])
		expect(result.current.initErrors.deviceHealth).toContain(CONFIG_DAMAGED)
	})

	it('sends nothing to BLE firmware 0.30.63, and the warning stays', async () => {
		const { result } = await mount(payload({ deviceFirmwareVersion: '00.30.63' }))

		expect(acks()).toEqual([])
		expect(result.current.initErrors.deviceHealth).toContain(CONFIG_DAMAGED)
	})

	it('sends nothing for a reading without bit 12', async () => {
		await mount(payload({ selfTestBits: 0x0000, initErrors: { deviceHealth: [] } }))

		expect(acks()).toEqual([])
	})

	it('sends once, not again on a re-render or after the link drops and comes back', async () => {
		const { result, rerender } = await mount(payload())

		await rerender({})
		await settle()
		setConnected(false)
		await rerender({})
		await settle()
		setConnected(true)
		await rerender({})
		await settle()

		expect(acks()).toEqual(['selftest ack 1000'])
		expect(result.current.initErrors.deviceHealth).toContain(CONFIG_DAMAGED)
	})
})
