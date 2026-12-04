import { renderHook, act } from '@testing-library/react-native'
import { Alert } from 'react-native'

import { useStartDeployment } from '../useStartDeployment'
import { DeploymentService } from '../../../../services/DeploymentService'
import { InitPayload } from '../../../../navigation/types'
import { selfTestWarnings } from '../../../../utils/deviceSelfTest'
import { formatAndCheckSdCard } from '../../../../ble/workflows/formatSdCard'
import { resetFakeDatabase, seedRows } from '../../../../../tests/setup/helpers/fakeDatabase'

/**
 * #630: a final self-test with bit 11 blocks Start Monitoring, and a card the
 * camera cannot mount may only need a format. The blocker offers one, asks
 * first, and lifts once the camera reads the card on its next wake.
 * formatSdCard.test.ts replays the camera's side.
 */

const NO_CARD = selfTestWarnings(0x0800)[0]

const mockState = {
	devices: { 'ble-1': { id: 'ble-1', name: 'WILD-TEST', connected: true } },
	authentication: { user: { id: 'user-1' }, currentOrganisation: { id: 'org-1' } },
}
const mockProjects = [{ id: 'project-1', name: 'Sinbad Gully', capture_method_id: 1, model_id: null, lorawan_required: false }]
const mockSent: string[] = []
const mockAckReply = 'Error bits = 0x0000'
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
jest.mock('../../../../ble/workflows/formatSdCard', () => ({ formatAndCheckSdCard: jest.fn() }))
jest.mock('../../../../ble/workflows/lorawanPing', () => ({
	testLorawan: jest.fn(), lorawanRequiredWarning: jest.fn(), LORAWAN_REQUIRED_WARNING: 'LoRaWAN',
	lorawanRegistrationWarning: jest.fn(), LORAWAN_REGISTRATION_WARNING: 'This camera',
	requestLorawanCheckIn: jest.fn(async () => 'sent'), describeLorawanCheckIn: jest.fn(() => 'LoRaWAN: first check-in sent'),
}))
jest.mock('../../../../ble/protocol/selfTestCache', () => ({ selfTestCache: { getFresh: jest.fn() } }))
jest.mock('../../../../ble/workflows/deploymentPipeline', () => ({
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

/** What the pre-deployment checks hand over for a camera that cannot mount its card. */
const payload = (overrides: Partial<InitPayload> = {}): InitPayload => ({
	batteryLevel: 80,
	sdCardStatus: null,
	deviceFirmwareVersion: '00.30.64',
	himaxFirmwareVersion: null,
	aiProcessorFailed: true,
	initErrors: { deviceHealth: ['No SD Card detected or total space is 0', NO_CARD] },
	selfTestBits: 0x0800,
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

const alertTitles = () => (Alert.alert as jest.Mock).mock.calls.map(call => call[0])

/** Tap Format SD card, then the dialog's own Format. */
const formatFromBlocker = async (result: { current: ReturnType<typeof useStartDeployment> }) => {
	await act(async () => { result.current.handleFormatSdCard() })
	const [title, message, buttons] = (Alert.alert as jest.Mock).mock.calls.at(-1)
	expect(title).toBe('Format SD card?')
	expect(message).toMatch(/erases every photo/)
	await act(async () => { buttons.find((b: { text: string }) => b.text === 'Format').onPress() })
	await settle()
}

beforeEach(() => {
	jest.spyOn(Alert, 'alert').mockImplementation(() => {})
	resetFakeDatabase()
	seedRows('projects', mockProjects.map(p => ({ id: p.id, name: p.name })))
	seedRows('user_roles', [{ userId: 'user-1', role: 'project_member', scopeType: 'project', scopeId: 'project-1', isActive: true }])
	;(DeploymentService.checkServerForOpenDeployment as jest.Mock).mockResolvedValue({ kind: 'none' })
})

describe('Start Monitoring offers to format a card the camera cannot read (#630)', () => {
	it('offers it on a final reading with bit 11, and lifts the block once the camera reads the card', async () => {
		;(formatAndCheckSdCard as jest.Mock).mockResolvedValue({ kind: 'readable', bits: 0x0000 })
		const { result } = await mount(payload())
		expect(result.current.canFormatSdCard).toBe(true)
		expect(result.current.aiProcessorFailed).toBe(true)

		await formatFromBlocker(result)

		expect(formatAndCheckSdCard).toHaveBeenCalledWith(mockSession, 'ble-1')
		expect(alertTitles()).toContain('SD card formatted')
		expect(result.current.aiProcessorFailed).toBe(false)
		expect(result.current.canFormatSdCard).toBe(false)
		expect(result.current.initErrors.deviceHealth).toEqual([])
	})

	it('keeps the block and says the card may be faulty when the camera still cannot read it', async () => {
		;(formatAndCheckSdCard as jest.Mock).mockResolvedValue({ kind: 'unreadable' })
		const { result } = await mount(payload())

		await formatFromBlocker(result)

		expect(alertTitles()).toContain('SD card still unreadable')
		expect((Alert.alert as jest.Mock).mock.calls.at(-1)[1]).toMatch(/faulty.*replace/)
		expect(result.current.aiProcessorFailed).toBe(true)
		expect(result.current.canFormatSdCard).toBe(true)
	})

	it('says to try again when the camera did not confirm the format', async () => {
		;(formatAndCheckSdCard as jest.Mock).mockResolvedValue({ kind: 'not_formatted', error: new Error('format failed') })
		const { result } = await mount(payload())

		await formatFromBlocker(result)

		expect(alertTitles()).toContain('SD card not formatted')
		expect(result.current.aiProcessorFailed).toBe(true)
	})

	it('keeps blocking on another critical fault the next wake reports', async () => {
		;(formatAndCheckSdCard as jest.Mock).mockResolvedValue({ kind: 'readable', bits: 0x0100 })
		const { result } = await mount(payload({ selfTestBits: 0x0900 }))

		await formatFromBlocker(result)

		expect(result.current.aiProcessorFailed).toBe(true)
		expect(result.current.initErrors.deviceHealth).toEqual([])
	})

	it('offers nothing on a provisional reading, nor on a card the camera reads', async () => {
		const provisional = await mount(payload({ selfTestBits: 0x8800 }))
		expect(provisional.result.current.canFormatSdCard).toBe(false)

		const healthy = await mount(payload({ selfTestBits: 0x0000, aiProcessorFailed: false, initErrors: { deviceHealth: [] } }))
		expect(healthy.result.current.canFormatSdCard).toBe(false)
	})

	it('formats nothing when the dialog is cancelled', async () => {
		const { result } = await mount(payload())

		await act(async () => { result.current.handleFormatSdCard() })
		const [, , buttons] = (Alert.alert as jest.Mock).mock.calls.at(-1)
		expect(buttons.find((b: { text: string }) => b.text === 'Cancel').onPress).toBeUndefined()

		expect(formatAndCheckSdCard).not.toHaveBeenCalled()
	})
})
