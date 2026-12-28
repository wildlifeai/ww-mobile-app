import { renderHook, act } from '@testing-library/react-native'

import { useDeviceDiscovery } from '../useDeviceDiscovery'
import ProjectService from '../../../../services/ProjectService'
import { DeploymentService } from '../../../../services/DeploymentService'
import { deviceLocationText, parseDeviceLocation } from '../../../../ble/protocol/commandRegistry'
import { formatGPSString } from '../../../../utils/gpsUtils'

/**
 * #601: connecting to a camera whose deployment is open in a project that
 * records GPS reads the camera's location after the scanner's own checks, and
 * sets the deployment's when they differ, before End Deployment opens. The
 * activity log there says so.
 */

const mockState = {
	devices: {},
	scanning: { isEngineerConsoleActive: false },
	authentication: { user: { id: 'user-1' }, currentOrganisation: { id: 'org-1' } },
	sync: { hasCompletedInitialSync: true, isGlobalSyncing: false },
}
const mockNavigation = { navigate: jest.fn(), isFocused: jest.fn(() => true) }
const mockBleActions = {
	isBleConnecting: false,
	stopScan: jest.fn(async () => {}),
	connectDevice: jest.fn(async (device: any) => ({ ...device, connected: true })),
	disconnectDevice: jest.fn(async () => {}),
}
const mockAutoConnect = { resetAll: jest.fn(), transition: jest.fn(), canAutoConnect: jest.fn(() => true), resetDevice: jest.fn() }
const mockInitialize = jest.fn()
const mockSent: string[] = []
const mockAnswers: unknown[] = []

jest.mock('@react-navigation/native', () => ({
	useNavigation: () => mockNavigation,
	useRoute: () => ({ params: {} }),
	useIsFocused: () => true,
}))
jest.mock('../../../../redux', () => ({ useAppSelector: (select: (state: any) => any) => select(mockState) }))
jest.mock('../../../../redux/slices/authSlice', () => ({
	selectCurrentOrganisation: (state: any) => state.authentication.currentOrganisation,
}))
jest.mock('../../../../providers/BleEngineProvider', () => ({ useBleActions: () => mockBleActions }))
jest.mock('../../../../hooks/useDevicePreDeploymentChecks', () => ({ useDevicePreDeploymentChecks: () => ({ runChecks: jest.fn() }) }))
jest.mock('../../../../hooks/useBleInitialization', () => ({ useBleInitialization: () => ({ initialize: mockInitialize }) }))
jest.mock('../../../../ble/session/createBleSession', () => ({
	createBleSession: () => ({
		execute: jest.fn(async (command: () => { build: () => string }) => {
			const text = command().build()
			// The one read that compares the DevEUI with the record's (#743), not this test's subject
			if (text === 'get deveui') return '70B3D57ED0000001'
			mockSent.push(text)
			return mockAnswers.shift()
		}),
	}),
}))
jest.mock('../../../../services/DeviceService', () => ({
	DeviceService: {
		// A DevEUI on the record, the one the camera reports, so nothing is filled or said (#620, #743)
		getDeviceByBluetoothId: jest.fn(async () => ({ id: 'device-1', deviceEui: '70B3D57ED0000001' })),
		calculateDeviceStatus: jest.fn(async () => 'deployed'),
	},
}))
jest.mock('../../../../services/DeploymentService', () => ({
	DEPLOYMENT_STATUS: { STARTED: 2, ENDED: 3 },
	DeploymentService: { getActiveDeploymentForDeviceId: jest.fn(), checkServerForOpenDeployment: jest.fn() },
}))
jest.mock('../../../../services/ProjectService', () => ({ __esModule: true, default: { getProjectById: jest.fn() } }))
jest.mock('../useAutoConnectStateMachine', () => ({ useAutoConnectStateMachine: () => mockAutoConnect }))
jest.mock('../../../../hooks/useScanLoop', () => ({ useScanLoop: () => ({ isScanning: false, flushBleCache: jest.fn() }) }))
jest.mock('../../../../services/SyncBarrier', () => ({ waitForInitialSync: jest.fn() }))
jest.mock('../../../../utils/helpers', () => ({ sleep: jest.fn(async () => {}) }))
jest.mock('../../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

const OPEN = { id: 'dep-1', projectId: 'project-1', deploymentStatusId: 2, latitude: -45.51, longitude: 167.76, altitude: 320 }
const SET = `AI setgps ${formatGPSString(OPEN.latitude, OPEN.longitude, OPEN.altitude)}`
const cameraAt = (latitude: number) => parseDeviceLocation(deviceLocationText(formatGPSString(latitude, OPEN.longitude, OPEN.altitude))!)

const connect = async ({ gps = true, initOk = true } = {}) => {
	jest.mocked(ProjectService.getProjectById).mockResolvedValue({ id: 'project-1', record_gps_in_images: gps } as any)
	mockInitialize.mockResolvedValue({ success: initOk, errors: initOk ? {} : { setUtc: 'Device initialization failed.' } })
	const { result } = await renderHook(() => useDeviceDiscovery())
	await act(async () => {
		await result.current.handleDeviceSelect({ id: 'AA:BB:CC:DD:EE:01', name: 'WILD-TEST' } as any)
	})
}

const initPayload = () => mockNavigation.navigate.mock.calls.find(([name]) => name === 'StopMonitoringDetailsStep')?.[1]?.initPayload

beforeEach(() => {
	mockSent.length = 0
	mockAnswers.length = 0
	mockNavigation.navigate.mockClear()
	jest.mocked(DeploymentService.getActiveDeploymentForDeviceId).mockResolvedValue(OPEN as any)
})

describe('the camera\'s GPS on connection (#601)', () => {
	it('reads it after the scanner\'s checks and writes nothing when it has the deployment\'s point', async () => {
		mockAnswers.push(cameraAt(OPEN.latitude))

		await connect()

		expect(mockInitialize).toHaveBeenCalled()
		expect(mockSent).toEqual(['AI getgps'])
		expect(initPayload().connectNotes).toBeUndefined()
	})

	it('sets the deployment\'s point when the camera is elsewhere, and End Deployment\'s log says so', async () => {
		mockAnswers.push(cameraAt(OPEN.latitude + 0.001), true)

		await connect()

		expect(mockSent).toEqual(['AI getgps', SET])
		expect(initPayload().connectNotes).toEqual(['Camera GPS set to the deployment\'s location'])
	})

	it('sends nothing for a project with GPS off', async () => {
		await connect({ gps: false })

		expect(mockSent).toEqual([])
		expect(mockNavigation.navigate).toHaveBeenCalledWith('StopMonitoringDetailsStep', expect.anything())
	})

	it('sends nothing when the scanner\'s own checks failed', async () => {
		await connect({ initOk: false })

		expect(mockSent).toEqual([])
		expect(mockNavigation.navigate).toHaveBeenCalledWith('StopMonitoringDetailsStep', expect.anything())
	})
})
