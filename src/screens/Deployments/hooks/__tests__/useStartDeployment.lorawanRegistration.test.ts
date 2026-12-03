import { renderHook, act } from '@testing-library/react-native'
import { Alert } from 'react-native'

import { useStartDeployment } from '../useStartDeployment'
import { DeploymentService } from '../../../../services/DeploymentService'
import { bleEventBus } from '../../../../ble/protocol/eventBus'
import { OP_PARAMETER } from '../../../../hooks/useDeviceSettings'
import { LORAWAN_OFF_NO_DEVEUI, lorawanRegistrationWarning } from '../../../../ble/workflows/lorawanPing'
import { resetFakeDatabase, seedRows } from '../../../../../tests/setup/helpers/fakeDatabase'

/**
 * #619: on 3 Dec 2026 Start Monitoring sent `join` to WILD-JEI5, whose record
 * has no DevEUI. It joined, the credentials request that follows got no answer,
 * and its BLE processor ended in RESET, deaf to every command until a power
 * cycle, so the next deployment's `setop 32 240` set no LoRaWAN. Decided
 * (Victor, 3 Dec 2026): a camera with no DevEUI on its record is sent no LoRaWAN
 * test, and is deployed with op32 0, recorded as 0, as in a project without
 * LoRaWAN. The registration warning stays. A camera with a DevEUI is unchanged.
 *
 * The real LoRaWAN test, deployment pipeline step and configuration run here;
 * only the camera is scripted.
 */

const EUI = '3B4AFAFEFFDA68D8'
const OFF = "LoRaWAN is off. Use 'AI setop 32 <minutes>' or 'join'"
const SKIPPED = 'LoRaWAN is required but the network test was skipped: the camera has no DevEUI on its record.'

const mockState = {
	devices: { 'ble-1': { id: 'ble-1', name: 'WILD-JEI5', connected: true } },
	authentication: { user: { id: 'user-1' }, currentOrganisation: { id: 'org-1' } },
}
const mockProject = {
	id: 'project-1', name: 'Sinbad Skink Survey', capture_method_id: 1, model_id: null,
	lorawan_required: true, lorawan_ping_minutes: 240,
}
const mockCamera: { deviceEui: string | undefined } = { deviceEui: undefined }

/** Every line the camera is sent, in order */
const mockSent: string[] = []
/** The camera's reply to each command line, one per send, oldest first */
const mockReplies: Record<string, string[]> = {}
/** The op table after the reset: the factory 720 in op32 */
const mockOps = () => Array.from({ length: 37 }, (_, index) => (index === 32 ? '720' : '0'))
const mockExecute = jest.fn(async (command: any): Promise<any> => {
	if (typeof command === 'string') {
		mockSent.push(command)
		if (command === 'getops') return mockOps()
		if (command === 'network') return { joined: true, rssi: -80, snr: 5 }
		if (command === 'slots') return { running: 'RP3' }
		return 'v1.0.0'
	}
	const ctx = command()
	const line: string = ctx.build()
	mockSent.push(line)
	const reply = mockReplies[line]?.shift()
	if (reply === undefined) return true
	ctx.collect(reply)
	return ctx.parser()
})
const mockSession = { execute: mockExecute }
const mockFix = { latitude: -45.5, longitude: 167.75, altitude: 320, accuracy: 5, timestamp: 0 }
const mockMonitoring = { isMonitoring: false, setIsMonitoring: jest.fn() }
// One function each for the whole file: a new one per render re-runs the effects that depend on it
const mockBle = { disconnectDevice: jest.fn(), connectDevice: jest.fn() }
const mockGps = { getLocation: jest.fn(), location: mockFix }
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
	DeploymentService: { checkServerForOpenDeployment: jest.fn(), createDeployment: jest.fn() },
}))
jest.mock('../../../../services/DeploymentPhotoService', () => ({
	DeploymentPhotoService: { uploadPendingPhotos: jest.fn(), removeLocalPhoto: jest.fn() },
}))
jest.mock('../../../../services/ProjectService', () => ({
	__esModule: true,
	default: { getProjectById: jest.fn(async () => mockProject), getProjectsForUserInOrganisation: jest.fn(async () => []) },
}))
jest.mock('../../../../services/ReferenceDataService', () => ({
	__esModule: true,
	default: { getCaptureMethods: jest.fn(async () => []), getActivitySensitivity: jest.fn(async () => []) },
}))
jest.mock('../../../../services/DeviceService', () => ({
	DeviceService: { getDeviceById: jest.fn(async () => ({ id: 'device-1', deviceEui: mockCamera.deviceEui })) },
}))
jest.mock('../../../../services/FirmwareService', () => ({
	__esModule: true,
	default: { getFirmwareIdByVersion: jest.fn(async () => null) },
}))
jest.mock('../../../../services/AiModelService', () => ({ __esModule: true, default: {} }))
jest.mock('../../../../hooks/useBleSession', () => ({
	useBleSession: (device?: { connected?: boolean }) => (device?.connected ? mockSession : null),
}))
jest.mock('../../../../ble/session/createBleSession', () => ({ createBleSession: () => mockSession }))
jest.mock('../../../../ble/protocol/commandRegistry', () => {
	const actual = jest.requireActual('../../../../ble/protocol/commandRegistry')
	return {
		...actual,
		commandRegistry: {
			...actual.commandRegistry,
			getops: 'getops', version: 'version', network: 'network', slots: 'slots', disconnect: 'disconnect',
		},
	}
})
jest.mock('../../../../ble/workflows/checkSdCard', () => ({ checkSdCard: jest.fn() }))
jest.mock('../../../../ble/protocol/selfTestCache', () => ({ selfTestCache: { getFresh: jest.fn() } }))
jest.mock('../../../../ble/workflows/deploymentPipeline', () => ({
	...jest.requireActual('../../../../ble/workflows/deploymentPipeline'),
	resolveFirmwareIds: jest.fn(async () => ({})),
	syncAiModel: jest.fn(), syncTime: jest.fn(), resetOps: jest.fn(async () => null), measureLight: jest.fn(),
}))
jest.mock('../../../../providers/BleEngineProvider', () => ({ useBleActions: jest.fn() }))
jest.mock('../../../../hooks/useBle', () => ({ useBle: () => mockBle }))
jest.mock('../../../../hooks/useGPSLocation', () => ({ useGPSLocation: () => mockGps }))
jest.mock('../../../../hooks/useDeviceSettings', () => ({
	...jest.requireActual('../../../../hooks/useDeviceSettings'),
	useDeviceSettings: () => mockDeviceSettings,
}))
jest.mock('../../../../hooks/useMonitoringActions', () => ({ useMonitoringActions: () => mockMonitoring }))
jest.mock('../../../../utils/helpers', () => ({
	...jest.requireActual('../../../../utils/helpers'),
	sleep: jest.fn(async () => {}),
}))
jest.mock('../../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

const createDeployment = DeploymentService.createDeployment as jest.Mock

/** The camera sends a line over Bluetooth. */
const say = (line: string) => bleEventBus.emitEvent({ type: 'TEXT_LINE', line, ts: Date.now(), deviceId: 'ble-1' })

const settle = async () => {
	await act(async () => { for (let i = 0; i < 10; i++) await jest.advanceTimersByTimeAsync(1) })
}

const mount = async () => {
	const navigation = { addListener: jest.fn(() => jest.fn()), navigate: jest.fn(), canGoBack: jest.fn(() => false) }
	const hook = await renderHook(() => useStartDeployment({
		deviceId: 'device-1', bleDeviceId: 'ble-1', projectId: 'project-1', navigation,
	}))
	await settle()
	expect(hook.result.current.project?.id).toBe('project-1')
	return hook
}

const start = async (result: { current: ReturnType<typeof useStartDeployment> }) => {
	mockSent.length = 0
	await act(async () => { await result.current.handleStartDeployment() })
}

const LORAWAN_LINES = /^(ping|join|network|AI setop 32 )/

beforeEach(() => {
	jest.spyOn(Alert, 'alert').mockImplementation(() => {})
	resetFakeDatabase()
	seedRows('user_roles', [{ userId: 'user-1', role: 'project_member', scopeType: 'project', scopeId: 'project-1', isActive: true }])
	;(DeploymentService.checkServerForOpenDeployment as jest.Mock).mockResolvedValue({ kind: 'none' })
	createDeployment.mockResolvedValue({ id: 'dep-new-0001', deploymentStart: new Date() })
	mockSent.length = 0
	for (const key of Object.keys(mockReplies)) delete mockReplies[key]
})

afterEach(async () => {
	// Let the start's move to the live monitor and any LoRaWAN wait run out
	await act(async () => { await jest.advanceTimersByTimeAsync(200_000) })
})

describe('Start Monitoring, a camera with no DevEUI on its record, a project that requires LoRaWAN (#619)', () => {
	beforeEach(() => { mockCamera.deviceEui = undefined })

	it('sends no LoRaWAN test, no ping and no join, and says why beside the registration warning', async () => {
		const { result } = await mount()

		expect(mockSent.filter(line => LORAWAN_LINES.test(line))).toEqual([])
		expect(result.current.initErrors.deviceHealth).toEqual(expect.arrayContaining([
			lorawanRegistrationWarning(undefined),
			SKIPPED,
		]))
	})

	it('deploys with op32 0, records 0, reads no LoRaWAN metrics and asks for no check-in', async () => {
		const { result } = await mount()

		await start(result)

		expect(Alert.alert).not.toHaveBeenCalled()
		expect(mockSent).toContain(`AI setop ${OP_PARAMETER.LORAWAN_PING_MINUTES} 0`)
		expect(mockSent.filter(line => LORAWAN_LINES.test(line))).toEqual([`AI setop ${OP_PARAMETER.LORAWAN_PING_MINUTES} 0`])
		expect(createDeployment).toHaveBeenCalledWith(expect.objectContaining({
			lorawanPingMinutes: 0,
			lorawanRssiAtStart: undefined,
			lorawanSnrAtStart: undefined,
		}))
		expect(result.current.finishLogs).toContain(LORAWAN_OFF_NO_DEVEUI)
		expect(result.current.isStartSuccess).toBe(true)
		// The warning stays for the visit
		expect(result.current.initErrors.deviceHealth).toContain(lorawanRegistrationWarning(undefined))
	})
})

describe('Start Monitoring, a camera with a DevEUI on its record, unchanged (#619)', () => {
	beforeEach(() => { mockCamera.deviceEui = EUI })

	it("tests the network as before: ping, then a one-off join for a camera whose LoRaWAN is off", async () => {
		mockReplies.ping = [OFF]
		mockReplies.join = ['OK (one-off join, LoRaWAN is off)']
		const { result } = await mount()

		expect(mockSent.filter(line => LORAWAN_LINES.test(line))).toEqual(['ping', 'join'])
		await act(async () => {
			say('Joined.')
			say('Downlink message. RSSI=-118dBm SNR=-9dB. Rx 0 bytes.')
			say('Uplink message acknowledged.')
			await jest.advanceTimersByTimeAsync(10)
		})
		expect(result.current.initErrors.deviceHealth).toEqual([
			"LoRaWAN is required but the signal is weak, so some of the camera's messages may be lost.",
		])
	})

	it("deploys with the project's period on op32 and the record, reads the metrics and asks for the first check-in", async () => {
		mockReplies.ping = [OFF, 'OK']
		mockReplies.join = ['Wrong state: JOINING']
		const { result } = await mount()
		await act(async () => {
			say('Joined.')
			say('Downlink message. RSSI=-85dBm SNR=7dB. Rx 0 bytes.')
			say('Uplink message acknowledged.')
			await jest.advanceTimersByTimeAsync(10)
		})
		expect(result.current.initErrors.deviceHealth).toEqual([])

		await start(result)

		expect(mockSent.filter(line => LORAWAN_LINES.test(line))).toEqual([
			'network', `AI setop ${OP_PARAMETER.LORAWAN_PING_MINUTES} 240`, 'ping',
		])
		expect(createDeployment).toHaveBeenCalledWith(expect.objectContaining({
			lorawanPingMinutes: 240,
			lorawanRssiAtStart: -80,
			lorawanSnrAtStart: 5,
		}))
		expect(result.current.finishLogs).toContain('LoRaWAN: first check-in sent')
		expect(result.current.finishLogs).not.toContain(LORAWAN_OFF_NO_DEVEUI)
	})
})
