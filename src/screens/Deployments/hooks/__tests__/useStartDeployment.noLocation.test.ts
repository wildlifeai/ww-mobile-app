import { renderHook, act } from '@testing-library/react-native'
import { Alert } from 'react-native'

import { useStartDeployment } from '../useStartDeployment'
import { DeploymentService } from '../../../../services/DeploymentService'
import * as pipeline from '../../../../ble/workflows/deploymentPipeline'
import { resetFakeDatabase, seedRows } from '../../../../../tests/setup/helpers/fakeDatabase'

/**
 * Start Monitoring pressed with no location fix asks first, "No location",
 * after every check that can stop the start and before anything is written to
 * the server or the camera. "Start without location" carries on with no
 * coordinates, as before. "Try again" asks the phone again, or waits for the
 * request still on the way, and starts with the fix it brings (Victor, 30
 * November 2026). Before this a start with no fix was missing from the map,
 * and a project recording GPS in its photos stamped them 0,0.
 */

type Fix = { latitude: number; longitude: number; altitude: number; accuracy: number; timestamp: number }
type Point = { latitude: number; longitude: number }

const mockState = {
	devices: { 'ble-1': { id: 'ble-1', name: 'WILD-TEST', connected: true } },
	authentication: { user: { id: 'user-1' }, currentOrganisation: { id: 'org-1' } },
}
const mockProject = { id: 'project-1', name: 'Sinbad Gully', capture_method_id: 1, model_id: null, lorawan_required: false, record_gps_in_images: false }
const mockExecute = jest.fn(async (command: string): Promise<any> => {
	if (command === 'getops') return Array(37).fill('0')
	if (command === 'slots') return { running: 'RP3' }
	return 'v1.0.0'
})
const mockSession = { execute: mockExecute }
const mockGetLocation = jest.fn()
// The hook's location state, which the press reads: null is no fix
let mockLocation: Fix | null = null
const mockMonitoring = { isMonitoring: false, setIsMonitoring: jest.fn() }
const mockConfigure = jest.fn()
// The phone's last known position, which starts the map when there is no fix: none unless a test says so
let mockLastKnown: Point | null = null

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
	DeviceService: { getDeviceById: jest.fn(async () => ({ id: 'device-1' })) },
}))
jest.mock('../../../../services/FirmwareService', () => ({
	__esModule: true,
	default: { getFirmwareIdByVersion: jest.fn(async () => null) },
}))
jest.mock('../../../../hooks/useBleSession', () => ({ useBleSession: () => mockSession }))
jest.mock('../../../../ble/protocol/commandRegistry', () => ({
	commandRegistry: { getops: 'getops', version: 'version', network: 'network', slots: 'slots', disconnect: 'disconnect' },
}))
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
	configureDevice: jest.fn(), measureLight: jest.fn(), reportsLightLevel: jest.fn(async () => false),
}))
jest.mock('../../../../providers/BleEngineProvider', () => ({ useBleActions: jest.fn() }))
jest.mock('../../../../hooks/useDeploymentConfiguration', () => ({ useDeploymentConfiguration: () => ({ configure: mockConfigure }), deploymentPingMinutes: () => null }))
jest.mock('../../../../hooks/useBle', () => ({ useBle: () => ({ disconnectDevice: jest.fn() }) }))
jest.mock('../../../../hooks/useGPSLocation', () => ({ useGPSLocation: () => ({ getLocation: mockGetLocation, location: mockLocation }) }))
jest.mock('../../../../hooks/useDeviceSettings', () => ({
	useDeviceSettings: () => ({ quiesceDevice: jest.fn() }),
	OP_PARAMETER: { MODEL_PROJECT: 14, MODEL_VERSION: 15, AE_CHECK_INTERVAL: 24, AE_FLASH_STATE: 25, SLOT_SWITCH: 26, FLASH_MODE: 34 },
}))
jest.mock('../../../../hooks/useMonitoringActions', () => ({ useMonitoringActions: () => mockMonitoring }))
jest.mock('../../../../utils/helpers', () => ({ sleep: jest.fn(async () => {}) }))
jest.mock('../../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))
jest.mock('../../../../utils/startLocation', () => ({
	...jest.requireActual('../../../../utils/startLocation'),
	lastKnownPosition: jest.fn(async () => mockLastKnown),
}))

const checkServer = DeploymentService.checkServerForOpenDeployment as jest.Mock
const createDeployment = DeploymentService.createDeployment as jest.Mock

// Sinbad Gully, Fiordland
const FIX: Fix = { latitude: -44.639, longitude: 167.917, altitude: 410, accuracy: 6, timestamp: 0 }
const NO_COORDINATES = { latitude: undefined, longitude: undefined, altitude: undefined, accuracy: undefined }
const WITH_FIX = { latitude: FIX.latitude, longitude: FIX.longitude, altitude: FIX.altitude, accuracy: FIX.accuracy }

/** How the operator answers each "No location" in turn, by its button's text */
let answers: string[] = []

const alertMock = () => Alert.alert as jest.Mock
const noLocationAlerts = () => alertMock().mock.calls.filter(([title]) => title === 'No location')
/** The options Start Monitoring gave the camera's configuration */
const configured = () => (pipeline.configureDevice as jest.Mock).mock.calls[0][2]

const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve() }

/** Let the screen's loads settle */
const settle = async () => {
	await act(flush)
}

const mount = async (initPayload?: any) => {
	const navigation = { addListener: jest.fn(() => jest.fn()), navigate: jest.fn(), canGoBack: jest.fn(() => false) }
	const hook = await renderHook(() => useStartDeployment({
		deviceId: 'device-1', bleDeviceId: 'ble-1', projectId: 'project-1', navigation, initPayload,
	}))
	await settle()
	expect(hook.result.current.project?.id).toBe('project-1')
	mockExecute.mockClear()
	return hook
}

const start = async (result: { current: ReturnType<typeof useStartDeployment> }) => {
	await act(async () => { await result.current.handleStartDeployment() })
}

beforeEach(() => {
	answers = []
	jest.spyOn(Alert, 'alert').mockImplementation((title, _message, buttons) => {
		if (title !== 'No location') return
		const answer = answers.shift()
		buttons?.find(button => button.text === answer)?.onPress?.()
	})
	resetFakeDatabase()
	seedRows('user_roles', [{ userId: 'user-1', role: 'project_member', scopeType: 'project', scopeId: 'project-1', isActive: true }])
	checkServer.mockResolvedValue({ kind: 'none' })
	createDeployment.mockResolvedValue({ id: 'dep-new-0001', deploymentStart: new Date() })
	mockLocation = null
	mockLastKnown = null
	// The request as the screen opens finds nothing, unless a test says otherwise
	mockGetLocation.mockReset()
	mockGetLocation.mockResolvedValue(null)
})

afterEach(() => { mockProject.record_gps_in_images = false })

describe('Start Monitoring with no location fix', () => {
	it('asks after the checks that can stop the start, before anything is written', async () => {
		answers = ['Start without location']
		const { result } = await mount()

		await start(result)

		expect(noLocationAlerts()).toEqual([[
			'No location',
			'The phone has not found its location. The deployment will have no place on the map.',
			[expect.objectContaining({ text: 'Try again' }), expect.objectContaining({ text: 'Start without location' })],
			{ cancelable: false },
		]])
		const asked = alertMock().mock.invocationCallOrder[0]
		expect(checkServer.mock.invocationCallOrder[0]).toBeLessThan(asked)
		expect(asked).toBeLessThan(mockExecute.mock.invocationCallOrder[0])
		expect(asked).toBeLessThan(createDeployment.mock.invocationCallOrder[0])
	})

	it('says the photos will have no GPS when the project records GPS in them', async () => {
		mockProject.record_gps_in_images = true
		answers = ['Start without location']
		const { result } = await mount()

		await start(result)

		expect(noLocationAlerts()[0][1]).toBe('The phone has not found its location. The deployment will have no place on the map, and its photos will have no GPS.')
	})

	it('Start without location carries on with no coordinates, as before', async () => {
		answers = ['Start without location']
		const { result } = await mount()

		await start(result)

		expect(createDeployment).toHaveBeenCalledWith(expect.objectContaining(NO_COORDINATES))
		expect(configured().gpsLocation).toBeNull()
		expect(mockGetLocation).toHaveBeenCalledTimes(1)
		expect(alertMock()).toHaveBeenCalledTimes(1)
	})

	it('Try again with a fix starts with that fix, on the record and on the camera', async () => {
		mockGetLocation.mockResolvedValueOnce(null).mockResolvedValueOnce(FIX)
		answers = ['Try again']
		const { result } = await mount()

		await start(result)

		expect(mockGetLocation).toHaveBeenCalledTimes(2)
		// The GPS hook's own alert stays off, so it cannot stack on "No location"
		const [{ showAlert }] = mockGetLocation.mock.calls[1]
		expect(showAlert()).toBe(false)
		// The fix Try again brought, not the hook's state, which is still null here
		expect(createDeployment).toHaveBeenCalledWith(expect.objectContaining(WITH_FIX))
		expect(configured().gpsLocation).toBe(FIX)
		expect(noLocationAlerts()).toHaveLength(1)
	})

	it('Try again without a fix asks again', async () => {
		answers = ['Try again', 'Start without location']
		const { result } = await mount()

		await start(result)

		expect(noLocationAlerts()).toHaveLength(2)
		expect(alertMock()).toHaveBeenCalledTimes(2)
		expect(mockGetLocation).toHaveBeenCalledTimes(2)
		expect(createDeployment).toHaveBeenCalledWith(expect.objectContaining(NO_COORDINATES))
	})

	it('Try again waits for the request still on the way, and keeps its alert off meanwhile', async () => {
		let arrive!: (fix: Fix | null) => void
		mockGetLocation.mockReturnValueOnce(new Promise(resolve => { arrive = resolve }))
		const { result } = await mount()
		const [{ showAlert }] = mockGetLocation.mock.calls[0]
		// Left alone, the request as the screen opens alerts as it always did
		expect(showAlert()).toBe(true)

		answers = ['Try again']
		let started!: Promise<void>
		await act(async () => {
			started = result.current.handleStartDeployment()
			await flush()
		})

		expect(noLocationAlerts()).toHaveLength(1)
		expect(mockGetLocation).toHaveBeenCalledTimes(1)
		expect(showAlert()).toBe(false)
		expect(createDeployment).not.toHaveBeenCalled()

		await act(async () => {
			arrive(FIX)
			await started
		})

		expect(mockGetLocation).toHaveBeenCalledTimes(1)
		expect(createDeployment).toHaveBeenCalledWith(expect.objectContaining(WITH_FIX))
		expect(configured().gpsLocation).toBe(FIX)
		expect(showAlert()).toBe(true)
	})

	it('does not ask with a fix at the press', async () => {
		mockLocation = FIX
		const { result } = await mount()

		await start(result)

		expect(alertMock()).not.toHaveBeenCalled()
		expect(createDeployment).toHaveBeenCalledWith(expect.objectContaining(WITH_FIX))
		expect(configured().gpsLocation).toBe(FIX)
	})

	it('a start the AI processor stops shows its own alert, not this one', async () => {
		const { result } = await mount({ aiProcessorFailed: true })

		await start(result)

		expect(alertMock()).toHaveBeenCalledWith('AI Processor Not Responding', expect.any(String), [{ text: 'OK' }])
		expect(noLocationAlerts()).toHaveLength(0)
		expect(createDeployment).not.toHaveBeenCalled()
	})

	it('a camera still deployed on the server shows "Already Deployed", not this one', async () => {
		const message = 'This camera is still deployed in "Other", started by Tui Smith on 3/10/2026.'
		checkServer.mockResolvedValue({ kind: 'open', message })
		const { result } = await mount()

		await start(result)

		expect(alertMock()).toHaveBeenCalledWith('Already Deployed', message)
		expect(noLocationAlerts()).toHaveLength(0)
		expect(createDeployment).not.toHaveBeenCalled()
	})
})

/**
 * A fix worse than 30 m, or none with a last known position, opens a map to
 * drag the pin to the camera, at the same point "No location" asks: after the
 * checks, before the first camera command (#601). On #588 a start indoors
 * saved a point two blocks off.
 */
describe('Start Monitoring with a fix not good enough to place the camera (#601)', () => {
	const POOR: Fix = { ...FIX, accuracy: 120 }
	const PIN: Point = { latitude: -44.6401, longitude: 167.9183 }

	/**
	 * Presses Start, and waits until the map is open. The start itself comes
	 * back wrapped: an async function returning it would wait for it, and the
	 * start waits on the map.
	 */
	const startToMap = async (result: { current: ReturnType<typeof useStartDeployment> }) => {
		let started!: Promise<void>
		await act(async () => {
			started = result.current.handleStartDeployment()
			await flush()
		})
		return { started }
	}

	it('opens the map with a 120 m fix, after the checks and before any camera command', async () => {
		mockLocation = POOR
		const { result } = await mount()

		const { started } = await startToMap(result)

		expect(result.current.locationPrompt).toEqual(expect.objectContaining({ fix: POOR, start: POOR }))
		expect(checkServer).toHaveBeenCalled()
		expect(mockExecute).not.toHaveBeenCalled()
		expect(createDeployment).not.toHaveBeenCalled()

		await act(async () => {
			result.current.locationPrompt!.resolve(POOR)
			await started
		})
		expect(result.current.locationPrompt).toBeNull()
		expect(createDeployment).toHaveBeenCalledWith(expect.objectContaining({ ...WITH_FIX, accuracy: 120 }))
	})

	it('a moved pin starts there, with no altitude or accuracy, on the record and on the camera', async () => {
		mockLocation = POOR
		mockProject.record_gps_in_images = true
		const { result } = await mount()

		const { started } = await startToMap(result)
		const placed = { ...PIN, altitude: null, accuracy: null, timestamp: 1 }
		await act(async () => {
			result.current.locationPrompt!.resolve(placed)
			await started
		})

		expect(createDeployment).toHaveBeenCalledWith(expect.objectContaining({ ...PIN, altitude: undefined, accuracy: undefined }))
		expect(configured().gpsLocation).toBe(placed)
		expect(noLocationAlerts()).toHaveLength(0)
	})

	it('does not open the map with a fix within 30 m', async () => {
		mockLocation = { ...FIX, accuracy: 30 }
		const { result } = await mount()

		await start(result)

		expect(result.current.locationPrompt).toBeNull()
		expect(createDeployment).toHaveBeenCalledWith(expect.objectContaining({ ...WITH_FIX, accuracy: 30 }))
	})

	it('with no fix, starts the map at the last known position, and Start without location still starts', async () => {
		mockLastKnown = PIN
		const { result } = await mount()

		const { started } = await startToMap(result)

		expect(result.current.locationPrompt).toEqual(expect.objectContaining({ fix: null, start: PIN }))
		expect(noLocationAlerts()).toHaveLength(0)
		await act(async () => {
			result.current.locationPrompt!.resolve(null)
			await started
		})
		expect(createDeployment).toHaveBeenCalledWith(expect.objectContaining(NO_COORDINATES))
		expect(configured().gpsLocation).toBeNull()
	})

	it('a 120 m fix that Try again brings opens the map too', async () => {
		mockGetLocation.mockResolvedValueOnce(null).mockResolvedValueOnce(POOR)
		answers = ['Try again']
		const { result } = await mount()

		const { started } = await startToMap(result)

		expect(noLocationAlerts()).toHaveLength(1)
		expect(result.current.locationPrompt).toEqual(expect.objectContaining({ fix: POOR }))
		await act(async () => {
			result.current.locationPrompt!.resolve(POOR)
			await started
		})
		expect(createDeployment).toHaveBeenCalledWith(expect.objectContaining({ ...WITH_FIX, accuracy: 120 }))
	})
})

describe('Start Monitoring flash brightness', () => {
	it.each([[undefined, 50], [75, 75]])('chosen %s gives the camera %s%%', async (chosen, sent) => {
		answers = ['Start without location']
		const { result } = await mount()
		if (chosen) await act(async () => { result.current.handleFlashBrightnessChange(chosen) })

		await start(result)

		expect(configured().flashBrightness).toBe(sent)
	})
})

describe('Start Monitoring day/night switching on a build the app does not list', () => {
	const reportsLightLevel = pipeline.reportsLightLevel as jest.Mock
	const measureLight = pipeline.measureLight as jest.Mock
	const project = mockProject as any
	const ops = Array(37).fill('0')

	beforeEach(() => {
		Object.assign(project, { flash_mode: 'light_sensor', flash_led: 'ir' })
		answers = ['Start without location']
		mockExecute.mockImplementation(async (command: string): Promise<any> => {
			// op34 = 1, so 7c runs its own light check
			if (command === 'getops') return ops.map((op, index) => (index === 34 ? '1' : op))
			if (command === 'slots') return { running: 'RP3 (day/colour)', slotA: 'RP3 (day/colour)', slotB: 'HM0360 (night/IR)' }
			return 'v1.0.0'
		})
	})
	afterEach(() => { delete project.flash_mode; delete project.flash_led })

	it.each([true, false])('switching follows the light check: level sent %s', async sent => {
		reportsLightLevel.mockResolvedValueOnce(sent)
		const { result } = await mount()

		await start(result)

		expect(reportsLightLevel).toHaveBeenCalledTimes(1)
		expect(configured().dayNightSwitching).toBe(sent)
	})

	it('after a model change only the first check sleeps the camera', async () => {
		;(pipeline.syncAiModel as jest.Mock).mockResolvedValueOnce(true)
		reportsLightLevel.mockResolvedValueOnce(true)
		const { result } = await mount()

		await start(result)

		expect(reportsLightLevel.mock.calls[0][2]).toEqual({ afterModelChange: true })
		expect(measureLight.mock.calls[0][2]).toEqual({ afterModelChange: false })
	})
})
