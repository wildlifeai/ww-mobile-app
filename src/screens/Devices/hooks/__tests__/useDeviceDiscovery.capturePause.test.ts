import { renderHook, act } from '@testing-library/react-native'
import AsyncStorage from '@react-native-async-storage/async-storage'

import { useDeviceDiscovery } from '../useDeviceDiscovery'
import ProjectService from '../../../../services/ProjectService'
import { DeploymentService } from '../../../../services/DeploymentService'
import { withCapturePause } from '../../../../ble/session/capturePause'

/**
 * #684: a photo the link dropped in the middle of leaves motion detection and
 * time-lapse off, and a deployed camera left like that takes no photos. The
 * scanner's next connection to the camera writes them back before anything
 * else, only where the camera still reads 0, and End Deployment's activity log
 * says so. The second write a connection makes, beside the GPS one (#601).
 */

// An in-memory store, as the hold tests use: the pause writes what it owes there.
jest.mock('@react-native-async-storage/async-storage', () => {
	const store = new Map<string, string>()
	return {
		__esModule: true,
		default: {
			setItem: async (key: string, value: string) => { store.set(key, value) },
			getItem: async (key: string) => store.get(key) ?? null,
			removeItem: async (key: string) => { store.delete(key) },
			clear: async () => { store.clear() },
		},
	}
})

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
/** Every command the connection sent, and `init` where the scanner's own checks ran */
const mockSent: string[] = []
const mockOps: string[] = []
const mockInitialize = jest.fn(async () => {
	mockSent.push('init')
	return { success: true, errors: {} }
})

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
		getOps: jest.fn(async () => {
			mockSent.push('AI getop -1')
			return mockOps.slice()
		}),
		execute: jest.fn(async (command: () => { build: () => string }) => {
			const text = command().build()
			// The one read that compares the DevEUI with the record's (#743), not this test's subject
			if (text === 'get deveui') return '70B3D57ED0000001'
			mockSent.push(text)
			const setop = /^AI setop (\d+) (\d+)$/.exec(text)
			if (setop) mockOps[+setop[1]] = setop[2]
			return true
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

const BLE_ID = 'AA:BB:CC:DD:EE:01'
const PUT_BACK = 'Motion detection and time-lapse put back after an interrupted photo'

/** A photo on this camera, at op11 500, whose link dropped before the write back */
const interruptedPhoto = async () => {
	const dropped = {
		getOps: async () => Object.assign(Array.from({ length: 37 }, () => '0'), { 11: '500' }),
		execute: async () => { throw new Error('DEVICE_DISCONNECTED') },
	}
	await withCapturePause(dropped as any, BLE_ID, async () => undefined)
}

const connect = async () => {
	const { result } = await renderHook(() => useDeviceDiscovery())
	await act(async () => {
		await result.current.handleDeviceSelect({ id: BLE_ID, name: 'WILD-TEST' } as any)
	})
}

const connectNotes = () => mockNavigation.navigate.mock.calls.find(([name]) => name === 'StopMonitoringDetailsStep')?.[1]?.initPayload?.connectNotes

beforeEach(async () => {
	await AsyncStorage.clear()
	mockSent.length = 0
	mockOps.splice(0, mockOps.length, ...Array.from({ length: 37 }, () => '0'))
	mockNavigation.navigate.mockClear()
	// GPS off, so the connection's only other write (#601) stays out of these
	jest.mocked(ProjectService.getProjectById).mockResolvedValue({ id: 'project-1', record_gps_in_images: false } as any)
	jest.mocked(DeploymentService.getActiveDeploymentForDeviceId).mockResolvedValue({ id: 'dep-1', projectId: 'project-1', deploymentStatusId: 2 } as any)
})

describe('motion detection owed on connection (#684)', () => {
	it('writes it back before anything else, and End Deployment\'s log says so', async () => {
		await interruptedPhoto()

		await connect()

		expect(mockSent).toEqual(['AI getop -1', 'AI setop 11 500', 'init'])
		expect(connectNotes()).toEqual([PUT_BACK])
	})

	it('sends nothing when nothing is owed', async () => {
		await connect()

		expect(mockSent).toEqual(['init'])
		expect(connectNotes()).toBeUndefined()
	})

	it('leaves a camera whose op11 has been set since alone', async () => {
		await interruptedPhoto()
		mockOps[11] = '1000'

		await connect()

		expect(mockSent).toEqual(['AI getop -1', 'init'])
		expect(connectNotes()).toBeUndefined()
	})
})
