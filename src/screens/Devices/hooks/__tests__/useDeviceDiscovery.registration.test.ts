import { Alert } from 'react-native'
import { renderHook, act } from '@testing-library/react-native'

import { useDeviceDiscovery } from '../useDeviceDiscovery'
import { DeviceService } from '../../../../services/DeviceService'

/**
 * A camera this phone has not met is asked of the server before the scanner
 * registers it (#451). Since ww-backend #346 a camera belongs to no
 * organisation, so any signed-in account registers one the server lacks, an
 * account with no organisation included (#501), with the DevEUI it reads from
 * the camera (#536).
 */

const mockState: any = {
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
const mockRunChecks = jest.fn(async () => ({}))
const EUI = '70B3D57ED0070001'
// The camera's session; every command it is sent is answered with the DevEUI
const mockExecute = jest.fn(async (_make: () => any): Promise<any> => EUI)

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
jest.mock('../../../../hooks/useDevicePreDeploymentChecks', () => ({ useDevicePreDeploymentChecks: () => ({ runChecks: mockRunChecks }) }))
jest.mock('../../../../hooks/useBleInitialization', () => ({ useBleInitialization: () => ({ initialize: jest.fn() }) }))
jest.mock('../../../../ble/session/createBleSession', () => ({ createBleSession: () => ({ execute: mockExecute }) }))
jest.mock('../../../../services/DeviceService', () => ({
	DeviceService: {
		getDeviceByBluetoothId: jest.fn(),
		adoptFromServer: jest.fn(),
		createDevice: jest.fn(),
		calculateDeviceStatus: jest.fn(),
	},
}))
jest.mock('../../../../services/DeploymentService', () => ({
	DeploymentService: {
		getActiveDeploymentForDeviceId: jest.fn(),
		getLastEndedDeploymentForDeviceId: jest.fn(),
	},
}))
jest.mock('../../../../services/ProjectService', () => ({
	__esModule: true,
	default: { getProjectsForUserInOrganisation: jest.fn() },
}))
jest.mock('../useAutoConnectStateMachine', () => ({ useAutoConnectStateMachine: () => mockAutoConnect }))
jest.mock('../../../../hooks/useScanLoop', () => ({ useScanLoop: () => ({ isScanning: false, flushBleCache: jest.fn() }) }))
jest.mock('../../../../services/SyncBarrier', () => ({ waitForInitialSync: jest.fn() }))
jest.mock('../../../../utils/helpers', () => ({ sleep: jest.fn(async () => {}) }))
jest.mock('../../../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

const deviceService = DeviceService as jest.Mocked<typeof DeviceService>
const ProjectService = require('../../../../services/ProjectService').default

const selectCamera = async () => {
	const { result } = await renderHook(() => useDeviceDiscovery())
	await act(async () => {
		await result.current.handleDeviceSelect({ id: 'ble-1', name: 'WILD-TEST' } as any)
	})
}

let alert: jest.SpyInstance

beforeEach(() => {
	mockState.authentication = { user: { id: 'user-1' }, currentOrganisation: { id: 'org-1' } }
	alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {})
	deviceService.getDeviceByBluetoothId.mockResolvedValue(undefined)
	deviceService.adoptFromServer.mockResolvedValue({ kind: 'none' })
	deviceService.createDevice.mockResolvedValue({ id: 'device-new' } as any)
	mockExecute.mockClear()
	mockExecute.mockResolvedValue(EUI)
	deviceService.calculateDeviceStatus.mockResolvedValue('needs_preparation')
	ProjectService.getProjectsForUserInOrganisation.mockResolvedValue([{ id: 'project-1' }])
})

describe('the scanner and a camera this phone has not met (#451)', () => {
	it("uses the server's device when this account may read it, and registers nothing", async () => {
		deviceService.adoptFromServer.mockResolvedValue({ kind: 'found', device: { id: 'device-server' } as any })

		await selectCamera()

		expect(deviceService.adoptFromServer).toHaveBeenCalledWith('ble-1')
		expect(deviceService.createDevice).not.toHaveBeenCalled()
		expect(mockExecute).not.toHaveBeenCalled()
		expect(mockNavigation.navigate).toHaveBeenCalledWith('StartMonitoringDetailsStep', expect.objectContaining({
			deviceId: 'device-server',
		}))
	})

	it('uses a readable camera with no organisation too', async () => {
		mockState.authentication.currentOrganisation = null
		deviceService.adoptFromServer.mockResolvedValue({ kind: 'found', device: { id: 'device-server' } as any })

		await selectCamera()

		expect(alert).not.toHaveBeenCalled()
		expect(deviceService.calculateDeviceStatus).toHaveBeenCalledWith('device-server')
	})

	it('registers it, in no organisation, with its DevEUI, when the server has none', async () => {
		await selectCamera()

		expect(mockExecute).toHaveBeenCalledTimes(1)
		expect(mockExecute.mock.calls[0][0]().build()).toBe('get deveui')
		expect(deviceService.createDevice).toHaveBeenCalledWith('ble-1', 'WILD-TEST', 'user-1', EUI)
		expect(mockNavigation.navigate).toHaveBeenCalledWith('StartMonitoringDetailsStep', expect.objectContaining({
			deviceId: 'device-new',
		}))
	})

	// A field user invited to one project holds no organisation role
	it('registers it for an account with no organisation too', async () => {
		mockState.authentication.currentOrganisation = null

		await selectCamera()

		expect(deviceService.createDevice).toHaveBeenCalledWith('ble-1', 'WILD-TEST', 'user-1', EUI)
		expect(alert).not.toHaveBeenCalledWith('Cannot register this camera', expect.anything())
	})

	// A second id for a camera the server has is settled at the push (23505)
	it('registers it when the server could not be asked', async () => {
		mockState.authentication.currentOrganisation = null
		deviceService.adoptFromServer.mockResolvedValue({ kind: 'unchecked' })

		await selectCamera()

		expect(deviceService.createDevice).toHaveBeenCalledWith('ble-1', 'WILD-TEST', 'user-1', EUI)
	})

	it('registers it without a DevEUI when the camera does not give one (#536)', async () => {
		mockExecute.mockRejectedValue(new Error('deveui failed: Failed 2'))

		await selectCamera()

		expect(deviceService.createDevice).toHaveBeenCalledWith('ble-1', 'WILD-TEST', 'user-1', undefined)
		expect(mockNavigation.navigate).toHaveBeenCalledWith('StartMonitoringDetailsStep', expect.objectContaining({
			deviceId: 'device-new',
		}))
	})

	it('asks to sign in, and asks the server nothing, when no one is signed in', async () => {
		mockState.authentication.user = null

		await selectCamera()

		expect(deviceService.adoptFromServer).not.toHaveBeenCalled()
		expect(alert).toHaveBeenCalledWith('Not signed in', expect.any(String))
	})

	it('does not ask the server about a camera already on this phone', async () => {
		deviceService.getDeviceByBluetoothId.mockResolvedValue({ id: 'device-here' } as any)

		await selectCamera()

		expect(deviceService.adoptFromServer).not.toHaveBeenCalled()
		expect(deviceService.calculateDeviceStatus).toHaveBeenCalledWith('device-here')
	})
})

/**
 * Before the first sync, no projects on the phone means "can't know yet" only
 * offline. The scanner read Redux's network flag, which nothing ever set, so an
 * online phone said its projects were unavailable offline too.
 */
describe('the scanner with no projects on the phone before the first sync', () => {
	const netInfo = require('@react-native-community/netinfo')

	beforeEach(() => {
		mockState.sync = { hasCompletedInitialSync: false, isGlobalSyncing: false }
		ProjectService.getProjectsForUserInOrganisation.mockResolvedValue([])
	})
	afterEach(() => {
		mockState.sync = { hasCompletedInitialSync: true, isGlobalSyncing: false }
		netInfo.__resetNetworkState()
	})

	const routedTo = async () => {
		const { result } = await renderHook(() => useDeviceDiscovery())
		await act(async () => {
			await result.current.handleDeviceSelect({ id: 'ble-1', name: 'WILD-TEST' } as any)
		})
		return result.current.routingState
	}

	it('says the account has no projects when the phone is online', async () => {
		expect(await routedTo()).toBe('no_projects')
	})

	it('says the projects cannot be known yet when the phone is offline', async () => {
		netInfo.__setNetworkState({ isConnected: false })

		expect(await routedTo()).toBe('projects_unavailable_offline')
	})
})
