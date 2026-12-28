/**
 * A camera the server has under another id (#451), against a real
 * WatermelonDB, in memory through LokiJS with the generated schema. The fake
 * database takes any batch, so it cannot show that the one write which swaps
 * the local device for the server's is one WatermelonDB accepts, nor that the
 * deployment change already read for this push carries the server's id.
 * Also how a camera the phone lacks gets its row, for the scanner and the Dev
 * Deployment Test alike, and that no deployment is saved without one (#480),
 * and how a record with no DevEUI gets the camera's (#620).
 */
import { Q } from '@nozbe/watermelondb'

import database from '../../database'
import type Deployment from '../../database/models/Deployment'
import type Device from '../../database/models/Device'
import type SyncOutbox from '../../database/models/SyncOutbox'
import SupabaseSyncService from '../SupabaseSyncService'
import { DeploymentService } from '../DeploymentService'
import { DeviceService } from '../DeviceService'
import ProjectService from '../ProjectService'
import { fillDeviceEui, resolveCamera } from '../cameraRegistration'
import { prepareDeviceRow } from '../serverDevices'
import type { CommandContext } from '../../ble/protocol/commandRegistry'
import { logWarn } from '../../utils/logger'

jest.mock('../../database', () => {
	const { Database } = require('@nozbe/watermelondb')
	const LokiJSAdapter = require('@nozbe/watermelondb/adapters/lokijs').default
	require('@nozbe/watermelondb/utils/common/logger').default.silence()
	const model = (name: string) => require(`../../database/models/${name}`).default
	return {
		__esModule: true,
		default: new Database({
			adapter: new LokiJSAdapter({
				schema: require('../../database/schema').default,
				useWebWorker: false,
				useIncrementalIndexedDB: false,
				// Loki saves every 500 ms by default, which keeps Jest from exiting
				extraLokiOptions: { autosave: false },
			}),
			modelClasses: ['Deployment', 'Device', 'Project', 'ProjectInvitation', 'SyncOutbox', 'SyncState', 'User', 'UserRole'].map(model),
		}),
	}
})
jest.mock('../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))
jest.mock('../../utils/networkErrors', () => ({ logCloudFailure: jest.fn(), isNetworkOrRetryable: jest.fn(() => true) }))

const ME = 'user-me'
const PROJECT = 'project-1'
const SERVER = 'device-server'
// What the server lists for this account, the camera unless a test says otherwise
let mockDevicesOnServer: any[] = []
const mockServerDevice = { id: SERVER, bluetooth_id: 'D4:5E:01:02:03:04', name: 'WILD-LENT',
	device_eui: null, deleted_at: null, merged_into: null, modified_by: null, created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-02T00:00:00Z' }
// Every push_changes call, and what the server answers
const mockPushes: any[] = []
// The phone has no signal: every push_changes call fails before the server
let mockNetworkDown = false
// A test's own server, in place of the one below
let mockPushHandler: ((changes: any) => any) | null = null
const mockPush = (changes: any) => {
	if (mockPushHandler) return mockPushHandler(changes)
	if (mockNetworkDown) return { data: null, status: 0, error: { message: 'TypeError: Network request failed' } }
	if (changes.devices.created.length > 0) {
		return { data: null, status: 409, error: {
			code: '23505', message: 'duplicate key value violates unique constraint "devices_bluetooth_id_key"',
			details: 'Key (bluetooth_id)=(D4:5E:01:02:03:04) already exists.' } }
	}
	if (changes.deployments.created.some((row: any) => row.device_id !== SERVER)) {
		return { data: null, status: 409, error: { code: '23503', message: 'violates foreign key constraint "deployments_device_id_fkey"' } }
	}
	return { data: { processed: 1, conflicts: [] }, error: null, status: 200 }
}

jest.mock('../supabase', () => ({
	getSupabaseClient: () => ({
		rpc: async (name: string, args: any) => {
			if (name !== 'push_changes') return { data: null, error: null }
			mockPushes.push(args.changes)
			return mockPush(args.changes)
		},
		from: (table: string) => {
			const chain: any = {
				select: () => chain,
				eq: () => chain,
				gt: () => chain,
				is: () => chain,
				in: () => chain,
				then: (resolve: any, reject: any) => Promise.resolve(
					table === 'devices' ? { data: mockDevicesOnServer.map((row) => ({ ...row })), error: null }
						: table === 'projects' ? { data: [{ id: PROJECT }], error: null }
							: { data: [], error: null },
				).then(resolve, reject),
			}
			return chain
		},
	}),
}))

const outbox = (table: string) => database.get<SyncOutbox>('sync_outbox').query(Q.where('table_name', table)).fetch()

// A connected camera that answers every command with `reply`, or never
const cameraAnswering = (reply: string | Error) => {
	const sent: string[] = []
	const session = {
		execute: async <T>(make: () => CommandContext<T>): Promise<T> => {
			const cmd = make()
			sent.push(cmd.build())
			if (reply instanceof Error) throw reply
			cmd.collect(reply)
			return cmd.parser()
		},
	}
	return { sent, session }
}

beforeEach(async () => {
	await database.write(() => database.unsafeResetDatabase())
	mockPushes.length = 0
	mockNetworkDown = false
	mockPushHandler = null
	mockDevicesOnServer = [mockServerDevice]
	jest.spyOn(ProjectService, 'getProjectById').mockResolvedValue(null)
	jest.spyOn(SupabaseSyncService, 'requestSync').mockImplementation(() => {})
})

it("takes the server's row when the scanner asks for a camera the phone lacks", async () => {
	const result = await DeviceService.adoptFromServer({ address: 'D4:5E:01:02:03:04' })

	expect(result.kind).toBe('found')
	const stored = await database.get<Device>('devices').find(SERVER)
	expect(stored.bluetoothId).toBe('D4:5E:01:02:03:04')
	expect(stored.name).toBe('WILD-LENT')
	expect(await outbox('devices')).toEqual([])
})

it('swaps a local device for the server one in one write, and pushes its deployment with the server id', async () => {
	// Registered on this phone while the server could not be asked, then deployed
	const local = await DeviceService.createDevice('D4:5E:01:02:03:04', 'WILD-LENT', ME)
	const deployment = await DeploymentService.createDeployment({
		name: 'Ridge', projectId: PROJECT, deviceId: local.id, setupBy: ME, locationName: 'Ridge track',
	})

	await expect((SupabaseSyncService as any).uploadOutbox(ME)).resolves.toBeUndefined()

	const [deviceCreate] = await outbox('devices')
	expect(deviceCreate.status).toBe('synced')
	expect(deviceCreate.errorMessage).toContain(`replaced: the server already has this camera as ${SERVER}`)
	expect((await database.get<Device>('devices').query().fetch()).map((d) => d.id)).toEqual([SERVER])
	expect((await database.get<Deployment>('deployments').find(deployment.id)).deviceId).toBe(SERVER)

	const [deploymentCreate] = await outbox('deployments')
	expect(JSON.parse(deploymentCreate.payload).device_id).toBe(SERVER)
	expect(deploymentCreate.status).toBe('synced')
	expect(mockPushes.flatMap((changes) => changes.deployments.created.map((row: any) => row.device_id))).toEqual([SERVER])
})

describe('a deployment refused because the server lost its camera (#294, #702)', () => {
	const refusedForCamera = { data: null, status: 409, error: {
		code: '23503', message: 'insert or update on table "deployments" violates foreign key constraint "deployments_device_id_fkey"' } }
	const saved = { data: { processed: 1, conflicts: [] }, error: null, status: 200 }
	// The camera ids the server holds, none until a CREATE lands
	let onServer: Set<string>
	let deviceAnswer: (() => any) | null
	const sentTables = () => mockPushes.map((changes) =>
		['devices', 'deployments'].filter((table) => changes[table].created.length > 0).join('+'))

	// A camera this phone registered long ago, and a deployment started on it
	const deployOnLostCamera = async () => {
		const device = await database.write(() => database.get<Device>('devices').create((d) => {
			d.bluetoothId = 'D4:5E:01:02:03:04'
			d.name = 'WILD-LENT'
		}))
		const deployment = await DeploymentService.createDeployment({
			name: 'Ridge', projectId: PROJECT, deviceId: device.id, setupBy: ME, locationName: 'Ridge track',
		})
		return { device, deployment }
	}

	beforeEach(() => {
		mockDevicesOnServer = []
		onServer = new Set()
		deviceAnswer = null
		mockPushHandler = (changes) => {
			if (changes.devices.created.length > 0) {
				if (deviceAnswer) return deviceAnswer()
				changes.devices.created.forEach((row: any) => onServer.add(row.id))
				return saved
			}
			if (changes.deployments.created.some((row: any) => !onServer.has(row.device_id))) return refusedForCamera
			return saved
		}
	})

	it('sends the camera record and the deployment again in the same sync', async () => {
		const { device, deployment } = await deployOnLostCamera()

		await expect((SupabaseSyncService as any).uploadOutbox(ME)).resolves.toBeUndefined()

		expect(sentTables()).toEqual(['deployments', 'devices', 'deployments'])
		const [deviceCreate] = await outbox('devices')
		expect(deviceCreate.recordId).toBe(device.id)
		expect(deviceCreate.status).toBe('synced')
		const [deploymentCreate] = await outbox('deployments')
		expect(deploymentCreate.recordId).toBe(deployment.id)
		expect(deploymentCreate.status).toBe('synced')
	})

	it('leaves the deployment for the next sync when the camera record is refused too', async () => {
		await deployOnLostCamera()
		deviceAnswer = () => ({ data: null, status: 403, error: { code: '42501', message: 'new row violates row-level security policy' } })

		await expect((SupabaseSyncService as any).uploadOutbox(ME)).rejects.toThrow('deployments: 1 refused by the server (23503')

		expect(sentTables()).toEqual(['deployments', 'devices'])
		expect((await outbox('deployments'))[0].status).toBe('failed')
		expect((await outbox('devices'))[0].status).toBe('refused')
	})

	it('tries the deployment once more only, when the server still refuses it', async () => {
		await deployOnLostCamera()
		mockPushHandler = (changes) => (changes.devices.created.length > 0 ? saved : refusedForCamera)

		await expect((SupabaseSyncService as any).uploadOutbox(ME)).rejects.toThrow('deployments: 1 refused by the server (23503')

		expect(sentTables()).toEqual(['deployments', 'devices', 'deployments'])
		expect((await outbox('deployments'))[0].status).toBe('failed')
		// No second copy of the camera's CREATE
		expect(await outbox('devices')).toHaveLength(1)
	})
})

describe('resolveCamera on Android, shared by the scanner and the Dev Deployment Test (#480, #685)', () => {
	const camera = { peripheralId: 'D4:5E:01:02:03:04', name: 'WILD-LENT', userId: ME }

	it("takes the server's row, and queues nothing", async () => {
		const result = await resolveCamera(camera)

		expect(result).toEqual({ kind: 'registered', device: expect.objectContaining({ id: SERVER }) })
		expect(await outbox('devices')).toEqual([])
	})

	// Since ww-backend #346 a camera belongs to no organisation, so a field user
	// invited to one project registers the camera in their hand (#501).
	it('creates one in no organisation, with its CREATE queued, when the server has none', async () => {
		mockDevicesOnServer = []

		const result = await resolveCamera(camera)

		if (result.kind !== 'registered') throw new Error(`expected registered, got ${result.kind}`)
		expect(result.device.bluetoothId).toBe('D4:5E:01:02:03:04')
		const [create] = await outbox('devices')
		expect(create.recordId).toBe(result.device.id)
		expect(create.operationType).toBe('CREATE')
		expect(JSON.parse(create.payload)).not.toHaveProperty('organisation_id')
	})

	describe("the camera's DevEUI (#536)", () => {
		const createPayload = async () => JSON.parse((await outbox('devices'))[0].payload)

		beforeEach(() => { mockDevicesOnServer = [] })

		it('reads it with `get deveui` and puts it in the CREATE and on the row', async () => {
			const { sent, session } = cameraAnswering('DevEui: 70:B3:D5:7E:D0:07:00:01')

			const result = await resolveCamera({ ...camera, session })

			if (result.kind !== 'registered') throw new Error(`expected registered, got ${result.kind}`)
			expect(sent).toEqual(['get deveui'])
			expect(result.device.deviceEui).toBe('70B3D57ED0070001')
			expect(await createPayload()).toEqual(expect.objectContaining({ bluetooth_id: 'D4:5E:01:02:03:04', device_eui: '70B3D57ED0070001' }))
		})

		it.each([
			['refuses it', 'Failed 2'],
			['reports all zeros', 'DevEui: 00:00:00:00:00:00:00:00'],
			// Every camera not given its own reports the firmware's default
			['reports the firmware default', 'DevEui: 00:80:E1:01:01:01:01:01'],
			['does not answer', new Error('deveui: Timeout after 3000ms')],
		])('registers the camera without one when it %s', async (_, reply) => {
			const { sent, session } = cameraAnswering(reply)

			const result = await resolveCamera({ ...camera, session })

			if (result.kind !== 'registered') throw new Error(`expected registered, got ${result.kind}`)
			expect(sent).toEqual(['get deveui'])
			expect(result.device.deviceEui).toBeFalsy()
			expect((await createPayload()).device_eui).toBeNull()
		})

		// Registered before 0.0.72, as WILD-JEI5 was (#620)
		it("fills it on the server's row when that has none, with an UPDATE", async () => {
			mockDevicesOnServer = [mockServerDevice]
			const { sent, session } = cameraAnswering('DevEui: 70:B3:D5:7E:D0:07:00:01')

			const result = await resolveCamera({ ...camera, session })

			expect(result).toEqual({ kind: 'registered', device: expect.objectContaining({ id: SERVER }) })
			expect(sent).toEqual(['get deveui'])
			expect((await database.get<Device>('devices').find(SERVER)).deviceEui).toBe('70B3D57ED0070001')
			const [update] = await outbox('devices')
			expect(update.operationType).toBe('UPDATE')
		})

		// One read per connection, to compare (#743)
		it("reads it from a camera whose server row has the same one, and reports no difference", async () => {
			mockDevicesOnServer = [{ ...mockServerDevice, device_eui: '70b3d57ed0070001' }]
			const { sent, session } = cameraAnswering('DevEui: 70:B3:D5:7E:D0:07:00:01')

			const result = await resolveCamera({ ...camera, session })

			if (result.kind !== 'registered') throw new Error(`expected registered, got ${result.kind}`)
			expect(sent).toEqual(['get deveui'])
			expect(result.devEuiDiffers).toBeUndefined()
			expect(await outbox('devices')).toEqual([])
		})

		it("says so when the camera reports another one, refuses nothing, and keeps the row as it is", async () => {
			mockDevicesOnServer = [{ ...mockServerDevice, device_eui: 'D0C324FEFF1C0FE2' }]
			const { sent, session } = cameraAnswering('DevEui: 70:B3:D5:7E:D0:07:00:01')

			const result = await resolveCamera({ ...camera, session })

			expect(result).toEqual({
				kind: 'registered',
				device: expect.objectContaining({ id: SERVER }),
				devEuiDiffers: { onCamera: '70B3D57ED0070001', onRecord: 'D0C324FEFF1C0FE2' },
			})
			expect(sent).toEqual(['get deveui'])
			expect((await database.get<Device>('devices').find(SERVER)).deviceEui).toBe('D0C324FEFF1C0FE2')
			expect(await outbox('devices')).toEqual([])
		})

		it.each([
			['refuses it', 'Failed 2'],
			['reports all zeros', 'DevEui: 00:00:00:00:00:00:00:00'],
			['reports the firmware default', 'DevEui: 00:80:E1:01:01:01:01:01'],
			['does not answer', new Error('deveui: Timeout after 3000ms')],
		])('reports no difference from the record when the camera %s', async (_, reply) => {
			mockDevicesOnServer = [{ ...mockServerDevice, device_eui: 'D0C324FEFF1C0FE2' }]
			const { session } = cameraAnswering(reply)

			const result = await resolveCamera({ ...camera, session })

			if (result.kind !== 'registered') throw new Error(`expected registered, got ${result.kind}`)
			expect(result.devEuiDiffers).toBeUndefined()
			expect((await database.get<Device>('devices').find(SERVER)).deviceEui).toBe('D0C324FEFF1C0FE2')
		})

		it('asks nothing without a session', async () => {
			mockDevicesOnServer = [{ ...mockServerDevice, device_eui: 'D0C324FEFF1C0FE2' }]

			const result = await resolveCamera(camera)

			expect(result).toEqual({ kind: 'registered', device: expect.objectContaining({ id: SERVER }) })
		})
	})

	it('writes nothing when cancelled after the server lookup', async () => {
		mockDevicesOnServer = []

		const result = await resolveCamera({ ...camera, isCancelled: () => true })

		expect(result).toEqual({ kind: 'cancelled' })
		expect(await database.get<Device>('devices').query().fetch()).toEqual([])
		expect(await outbox('devices')).toEqual([])
	})
})

/**
 * A camera the phone has met whose record has no DevEUI, registered before
 * 0.0.72 as WILD-JEI5 was (#620). The scanner reads it from the camera, and the
 * next sync takes it up in the device's UPDATE, where push_changes passes it to
 * fill_device_eui (ww-backend #420).
 */
describe('fillDeviceEui, a record with no DevEUI (#620)', () => {
	const EUI = 'D0C324FEFF1C0FE2'
	const JEI5_REPLY = 'DevEui: D0:C3:24:FE:FF:1C:0F:E2'
	// The server's row on the phone, as a sync left it: no DevEUI, nothing queued
	const cameraOnPhone = async () => {
		const found = await DeviceService.adoptFromServer({ address: 'D4:5E:01:02:03:04' })
		if (found.kind !== 'found') throw new Error(`expected found, got ${found.kind}`)
		return found.device
	}
	const storedEui = async () => (await database.get<Device>('devices').find(SERVER)).deviceEui

	it('reads it, saves it on the record and queues an UPDATE carrying the stored name, sending nothing yet', async () => {
		const device = await cameraOnPhone()
		const { sent, session } = cameraAnswering(JEI5_REPLY)

		await fillDeviceEui(device, session, ME)

		expect(sent).toEqual(['get deveui'])
		expect(await storedEui()).toBe(EUI)
		const [update] = await outbox('devices')
		expect(update.operationType).toBe('UPDATE')
		expect(update.status).toBe('pending')
		expect(JSON.parse(update.payload)).toEqual({ id: SERVER, name: 'WILD-LENT', device_eui: EUI, modified_by: ME })
		expect(mockPushes).toEqual([])
	})

	it('pushes it in the device update at the next sync', async () => {
		await fillDeviceEui(await cameraOnPhone(), cameraAnswering(JEI5_REPLY).session, ME)

		await expect((SupabaseSyncService as any).uploadOutbox(ME)).resolves.toBeUndefined()

		expect(mockPushes).toHaveLength(1)
		expect(mockPushes[0].devices.created).toEqual([])
		expect(mockPushes[0].devices.updated).toEqual([
			expect.objectContaining({ id: SERVER, name: 'WILD-LENT', device_eui: EUI, modified_by: ME }),
		])
		expect((await outbox('devices'))[0].status).toBe('synced')
	})

	it('keeps it on the phone through a failed push and a pull, and pushes it once the phone is back online', async () => {
		await fillDeviceEui(await cameraOnPhone(), cameraAnswering(JEI5_REPLY).session, ME)

		mockNetworkDown = true
		await expect((SupabaseSyncService as any).uploadOutbox(ME)).rejects.toThrow('Push incomplete')
		expect((await outbox('devices'))[0].status).toBe('failed')
		// The server's row, newer and still without one, does not write over it
		mockDevicesOnServer = [{ ...mockServerDevice, updated_at: '2026-12-06T00:00:00Z' }]
		await (SupabaseSyncService as any).syncDevices()
		expect(await storedEui()).toBe(EUI)

		mockNetworkDown = false
		await expect((SupabaseSyncService as any).uploadOutbox(ME)).resolves.toBeUndefined()

		expect(mockPushes[mockPushes.length - 1].devices.updated).toEqual([expect.objectContaining({ id: SERVER, device_eui: EUI })])
		expect((await outbox('devices'))[0].status).toBe('synced')
	})

	it('never writes over a DevEUI the record has, and asks the camera nothing', async () => {
		mockDevicesOnServer = [{ ...mockServerDevice, device_eui: '70B3D57ED0070001' }]
		const { sent, session } = cameraAnswering(JEI5_REPLY)

		await fillDeviceEui(await cameraOnPhone(), session, ME)

		expect(sent).toEqual([])
		expect(await storedEui()).toBe('70B3D57ED0070001')
		expect(await outbox('devices')).toEqual([])
	})

	it("keeps one the record gained during the read, and only logs the camera's other one", async () => {
		const device = await cameraOnPhone()
		// A sync brings a ww_admin's value while the camera answers
		const session = {
			execute: async <T>(make: () => CommandContext<T>): Promise<T> => {
				await database.write(async () => {
					await database.batch(await prepareDeviceRow({ ...mockServerDevice, device_eui: '70B3D57ED0070001' }))
				})
				const cmd = make()
				cmd.collect(JEI5_REPLY)
				return cmd.parser()
			},
		}

		await fillDeviceEui(device, session, ME)

		expect(await storedEui()).toBe('70B3D57ED0070001')
		expect(await outbox('devices')).toEqual([])
		expect(logWarn).toHaveBeenCalledWith(expect.stringContaining(`reports DevEUI ${EUI}, its record has 70B3D57ED0070001`))
	})

	it.each([
		['the firmware default', 'DevEui: 00:80:E1:01:01:01:01:01'],
		['all zeros', 'DevEui: 00:00:00:00:00:00:00:00'],
		['a refusal', 'Failed 2'],
		['no answer', new Error('deveui: Timeout after 3000ms')],
	])('records and queues nothing for %s', async (_, reply) => {
		const { sent, session } = cameraAnswering(reply)

		await expect(fillDeviceEui(await cameraOnPhone(), session, ME)).resolves.toBeUndefined()

		expect(sent).toEqual(['get deveui'])
		expect(await storedEui()).toBeFalsy()
		expect(await outbox('devices')).toEqual([])
	})
})

it('refuses a deployment without a camera, and saves nothing (#480)', async () => {
	await expect(DeploymentService.createDeployment({
		name: 'Dev Deployment Test', projectId: PROJECT, deviceId: '', setupBy: ME, locationName: 'Dev Deployment Test',
	})).rejects.toThrow('This phone has no record of the camera')

	expect(await database.get<Deployment>('deployments').query().fetch()).toEqual([])
	expect(await outbox('deployments')).toEqual([])
})

/**
 * An iPhone's peripheral id is its own, so the camera is found by the address
 * its DevEUI names (#685). The address is 66:55:44:33:22:11 for the DevEUI
 * 112233FEFF445566, a made-up camera.
 */
describe('resolveCamera on an iPhone (#685)', () => {
	const IPHONE_ID = '5A1C3E0F-1D2B-4C5D-8E9F-0123456789AB'
	const ADDRESS = '66:55:44:33:22:11'
	const CREDENTIALED = 'DevEui: 11:22:33:FE:FF:44:55:66'
	const KEPT = { ...mockServerDevice, id: 'device-kept', bluetooth_id: ADDRESS, device_eui: '112233FEFF445566' }
	const iphone = { peripheralId: IPHONE_ID, name: 'WILD-TEST', userId: ME }

	it("finds the server's row by the address the DevEUI names, and queues nothing", async () => {
		mockDevicesOnServer = [KEPT]
		const { sent, session } = cameraAnswering(CREDENTIALED)

		const result = await resolveCamera({ ...iphone, session })

		expect(result).toEqual({ kind: 'registered', device: expect.objectContaining({ id: 'device-kept', bluetoothId: ADDRESS }) })
		expect(sent).toEqual(['get deveui'])
		expect(await outbox('devices')).toEqual([])
	})

	it('registers a new camera under its address, never the iPhone id', async () => {
		mockDevicesOnServer = []
		const { session } = cameraAnswering(CREDENTIALED)

		const result = await resolveCamera({ ...iphone, session })

		if (result.kind !== 'registered') throw new Error(`expected registered, got ${result.kind}`)
		expect(result.device.bluetoothId).toBe(ADDRESS)
		const [create] = await outbox('devices')
		expect(JSON.parse(create.payload)).toEqual(expect.objectContaining({ bluetooth_id: ADDRESS, device_eui: '112233FEFF445566' }))
	})

	it('makes no row for a camera that gives no address, and writes nothing', async () => {
		mockDevicesOnServer = []
		const { session } = cameraAnswering('DevEui: 00:80:E1:01:01:01:01:01')

		const result = await resolveCamera({ ...iphone, session })

		expect(result).toEqual({ kind: 'no_address' })
		expect(await database.get<Device>('devices').query().fetch()).toEqual([])
		expect(await outbox('devices')).toEqual([])
	})

	it('finds the row it resolved before when the camera gives no address this time', async () => {
		mockDevicesOnServer = [KEPT]
		await resolveCamera({ ...iphone, session: cameraAnswering(CREDENTIALED).session })

		const result = await resolveCamera({ ...iphone, session: cameraAnswering(new Error('deveui: Timeout after 3000ms')).session })

		expect(result).toEqual({ kind: 'registered', device: expect.objectContaining({ id: 'device-kept' }) })
	})

	it('moves the open deployment of a row ww-backend #474 merged away onto the kept row, and drops the stale row', async () => {
		// The row this iPhone made under its own id before #685, deleted on the server
		const stale = await DeviceService.createDevice(IPHONE_ID, 'WILD-TEST', ME, '112233FEFF445566')
		const deployment = await DeploymentService.createDeployment({
			name: 'Ridge', projectId: PROJECT, deviceId: stale.id, setupBy: ME, locationName: 'Ridge track',
		})
		mockDevicesOnServer = [KEPT]

		const result = await resolveCamera({ ...iphone, session: cameraAnswering(CREDENTIALED).session })

		expect(result).toEqual({ kind: 'registered', device: expect.objectContaining({ id: 'device-kept' }) })
		expect((await database.get<Device>('devices').query().fetch()).map((d) => d.id)).toEqual(['device-kept'])
		expect((await database.get<Deployment>('deployments').find(deployment.id)).deviceId).toBe('device-kept')
		const [deploymentCreate] = await outbox('deployments')
		expect(JSON.parse(deploymentCreate.payload).device_id).toBe('device-kept')
		const [deviceCreate] = await outbox('devices')
		expect(deviceCreate.status).toBe('synced')
	})
})

/**
 * An iPhone that registered a camera under its own id before #685, and whose
 * row ww-backend #474 merged away, had its CREATE refused as "deleted on the
 * server" and its deployments held. The update tries those once more, and the
 * settle finds the kept row by the DevEUI the CREATE carries.
 */
describe('a CREATE refused before #685, settled by its DevEUI', () => {
	const IPHONE_ID = '5A1C3E0F-1D2B-4C5D-8E9F-0123456789AB'
	const KEPT = { ...mockServerDevice, bluetooth_id: '66:55:44:33:22:11', device_eui: '112233FEFF445566' }

	it('puts it back once, takes the kept row, and pushes the deployment onto it', async () => {
		const local = await DeviceService.createDevice(IPHONE_ID, 'WILD-TEST', ME, '112233FEFF445566')
		const deployment = await DeploymentService.createDeployment({
			name: 'Ridge', projectId: PROJECT, deviceId: local.id, setupBy: ME, locationName: 'Ridge track',
		})
		const [create] = await outbox('devices')
		await database.write(() => create.update(o => {
			o.status = 'refused'
			o.errorMessage = '23505 This camera was deleted on the server, which still holds its Bluetooth id, so it cannot be registered again'
		}))
		mockDevicesOnServer = [KEPT]

		await expect((SupabaseSyncService as any).uploadOutbox(ME)).resolves.toBeUndefined()

		expect((await database.get<Device>('devices').query().fetch()).map((d) => d.id)).toEqual([SERVER])
		expect((await database.get<Deployment>('deployments').find(deployment.id)).deviceId).toBe(SERVER)
		expect(mockPushes.flatMap((changes) => changes.deployments.created.map((row: any) => row.device_id))).toEqual([SERVER])
	})
})
