/**
 * The reference pull fills the tables the phone chooses from offline: the
 * firmware catalogue the update screens pick an image from, and the AI models
 * whose ids a deployment writes to op14 and op15. These run against a real
 * WatermelonDB, in memory through LokiJS, as storedDates.test.ts does, so the
 * upserts, the server ids and the removals are the database's own.
 */
import database from '../../database'
import type AiModel from '../../database/models/AiModel'
import type Firmware from '../../database/models/Firmware'
import ReferenceDataService from '../ReferenceDataService'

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
			modelClasses: ['CaptureMethod', 'ActivitySensitivity', 'AiModel', 'AiModelFamily', 'SamplingDesign', 'Firmware'].map(model),
		}),
	}
})
jest.mock('../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))
jest.mock('../../utils/networkErrors', () => ({ logCloudFailure: jest.fn() }))
jest.mock('../OfflinePrefetchService', () => ({ __esModule: true, default: { request: jest.fn() } }))

// What the server holds for each table, which tables it refuses, and who is signed in
const mockServer = {
	rows: {} as Record<string, any[]>,
	refused: {} as Record<string, { message: string }>,
	users: [] as Array<{ id: string } | null>,
	calls: [] as Array<[string, string, unknown[]]>,
}

jest.mock('../supabase', () => ({
	getSupabaseClient: () => ({
		auth: { getUser: jest.fn(async () => ({ data: { user: mockServer.users.length > 1 ? mockServer.users.shift() : mockServer.users[0] } })) },
		from: (table: string) => {
			const chain: any = {}
			for (const method of ['select', 'is', 'eq', 'in', 'order']) {
				chain[method] = (...args: unknown[]) => {
					mockServer.calls.push([table, method, args])
					return chain
				}
			}
			chain.then = (resolve: any, reject: any) => Promise.resolve(
				mockServer.refused[table]
					? { data: null, error: mockServer.refused[table] }
					: { data: (mockServer.rows[table] ?? []).map((row) => ({ ...row })), error: null },
			).then(resolve, reject)
			return chain
		},
	}),
}))

const prefetch = require('../OfflinePrefetchService').default.request as jest.Mock

const firmwareRow = (id: string, fields: Record<string, unknown> = {}) => ({
	id,
	name: `Build ${id}`,
	version: 'WW500_C02 10:56:08 Oct  9 2026',
	type: 'himax',
	location_path: `himax/${id}.img`,
	file_size_bytes: 487424,
	release_notes: null,
	is_active: true,
	crc_checksum: '0x1A2B',
	build_date: 'Oct  9 2026',
	camera_variant: 'RP3',
	modified_by: 'release-bot',
	...fields,
})

const family = (id: string, firmwareModelId: number) => ({
	id, name: `Family ${id}`, description: null, firmware_model_id: firmwareModelId, organisation_id: 'org-1', created_by: null,
})

const aiModel = (id: string, fields: Record<string, unknown> = {}) => ({
	id,
	name: `Rodents ${id}`,
	version: 'v1.1',
	description: null,
	organisation_id: 'org-1',
	model_path: `models/${id}.tfl`,
	labels_path: `models/${id}.txt`,
	file_size_bytes: 310000,
	file_type: 'tflite',
	file_hash: 'abc123',
	status: 'deployed',
	model_family_id: 'fam-1',
	version_number: 3,
	...fields,
})

const firmwares = () => database.get<Firmware>('firmware').query().fetch()
const aiModels = () => database.get<AiModel>('ai_models').query().fetch()

/**
 * Await a full sync. Its six tables write at once, and WatermelonDB starts
 * each queued writer on a setTimeout(0), which the root fake timers hold back
 * and, set during a tick, schedule 1 ms on.
 */
const settle = async <T>(promise: Promise<T>): Promise<T> => {
	let done = false
	promise.then(() => { done = true }, () => { done = true })
	while (!done) await jest.advanceTimersByTimeAsync(1)
	return promise
}

beforeEach(async () => {
	mockServer.rows = {}
	mockServer.refused = {}
	mockServer.users = [{ id: 'user-1' }]
	mockServer.calls = []
	prefetch.mockClear()
	await database.write(() => database.unsafeResetDatabase())
})

describe('ReferenceDataService.getAiModels', () => {
	it('marks a model with no family as one no camera can run', async () => {
		mockServer.rows = {
			ai_models: [aiModel('camera'), aiModel('server', { model_family_id: null, model_path: 'cloud://bioclip/2' })],
		}
		await settle((ReferenceDataService as any).syncAiModels())

		const models = await ReferenceDataService.getAiModels()
		expect(models.map((m) => [m.id, m.runsOnCamera]).sort()).toEqual([['camera', true], ['server', false]])
	})
})

describe('ReferenceDataService.syncReferenceData', () => {
	it('pulls every reference table, then asks for the model and firmware files', async () => {
		mockServer.rows = {
			capture_methods: [{ id: 1, value: 'Motion detection', description: 'Wakes on motion' }],
			activity_sensitivity: [{ id: 2, value: 'Medium', description: 'Most sites', is_active: true }],
			sampling_designs: [{ id: 3, value: 'Systematic', description: 'A grid', is_active: true }],
			ai_model_families: [family('fam-1', 7)],
			ai_models: [aiModel('model-1')],
			firmware: [firmwareRow('fw-1')],
		}

		await settle(ReferenceDataService.syncReferenceData())

		expect(await ReferenceDataService.getCaptureMethods()).toEqual([{ id: 1, value: 'Motion detection', description: 'Wakes on motion' }])
		expect(await ReferenceDataService.getActivitySensitivity()).toEqual([{ id: 2, value: 'Medium', description: 'Most sites' }])
		expect(await ReferenceDataService.getSamplingDesigns()).toEqual([{ id: 3, value: 'Systematic', description: 'A grid' }])
		expect(await ReferenceDataService.getAiModels()).toEqual([{ id: 'model-1', name: 'Rodents model-1', version: 'v1.1', description: null, runsOnCamera: true }])
		expect((await firmwares()).map((fw) => fw.id)).toEqual(['fw-1'])
		expect(prefetch).toHaveBeenCalledWith('reference data')
	})

	it('waits for the signed-in user, three tries a second apart', async () => {
		mockServer.users = [null, null, { id: 'user-1' }]
		mockServer.rows = { capture_methods: [{ id: 1, value: 'Time lapse', description: 'Every 15 min' }] }

		const sync = ReferenceDataService.syncReferenceData()
		await jest.advanceTimersByTimeAsync(999)
		expect(mockServer.calls).toEqual([])
		await jest.advanceTimersByTimeAsync(1001)
		await settle(sync)

		expect((await ReferenceDataService.getCaptureMethods()).map((m) => m.value)).toEqual(['Time lapse'])
	})

	it('pulls nothing when nobody is signed in after three tries', async () => {
		mockServer.users = [null]

		const sync = ReferenceDataService.syncReferenceData()
		await jest.advanceTimersByTimeAsync(2000)
		await settle(sync)

		expect(mockServer.calls).toEqual([])
		expect(prefetch).not.toHaveBeenCalled()
	})

	it('keeps a table the server refuses as it was, and syncs the others', async () => {
		mockServer.rows = { firmware: [firmwareRow('fw-1')] }
		await settle(ReferenceDataService.syncReferenceData())

		mockServer.rows = {
			capture_methods: [{ id: 1, value: 'Motion detection', description: 'Wakes on motion' }],
			firmware: [firmwareRow('fw-2')],
		}
		mockServer.refused = { firmware: { message: 'TypeError: Network request failed' } }
		await settle(ReferenceDataService.syncReferenceData())

		expect((await firmwares()).map((fw) => fw.id)).toEqual(['fw-1'])
		expect(await ReferenceDataService.getCaptureMethods()).toHaveLength(1)
		expect(prefetch).toHaveBeenCalledTimes(2)
	})
})

describe('ReferenceDataService.syncFirmware, the catalogue the updates choose from', () => {
	it('asks for the active builds only', async () => {
		await ReferenceDataService.syncFirmware()

		expect(mockServer.calls).toEqual(expect.arrayContaining([
			['firmware', 'is', ['deleted_at', null]],
			['firmware', 'eq', ['is_active', true]],
		]))
	})

	it('keeps each build under its server id, with what an update needs to pick it and check it', async () => {
		mockServer.rows = {
			firmware: [
				firmwareRow('b0c1-rp3'),
				firmwareRow('b0c1-ble', {
					type: 'ble', version: '0.30.64', camera_variant: null, crc_checksum: null, build_date: null,
					file_size_bytes: null, location_path: 'ble/0.30.64.zip', modified_by: null,
				}),
			],
		}

		await ReferenceDataService.syncFirmware()

		const rp3 = await database.get<Firmware>('firmware').find('b0c1-rp3')
		expect(rp3).toMatchObject({
			type: 'himax',
			version: 'WW500_C02 10:56:08 Oct  9 2026',
			cameraVariant: 'RP3',
			locationPath: 'himax/b0c1-rp3.img',
			crcChecksum: '0x1A2B',
			fileSizeBytes: 487424,
			buildDate: 'Oct  9 2026',
			isActive: true,
		})
		const ble = await database.get<Firmware>('firmware').find('b0c1-ble')
		expect(ble).toMatchObject({ type: 'ble', cameraVariant: null, crcChecksum: null, buildDate: null, fileSizeBytes: 0, modifiedBy: 'system' })
		expect((await ReferenceDataService.getLatestFirmware('ble'))?.id).toBe('b0c1-ble')
	})

	it('updates a build the phone has, and drops one the server no longer offers', async () => {
		mockServer.rows = { firmware: [firmwareRow('kept'), firmwareRow('withdrawn', { camera_variant: 'HM0360' })] }
		await ReferenceDataService.syncFirmware()

		mockServer.rows = { firmware: [firmwareRow('kept', { crc_checksum: '0xBEEF', file_size_bytes: 500000 }), firmwareRow('new', { camera_variant: 'HM0360' })] }
		await ReferenceDataService.syncFirmware()

		const local = await firmwares()
		expect(local.map((fw) => fw.id).sort()).toEqual(['kept', 'new'])
		expect(local.find((fw) => fw.id === 'kept')).toMatchObject({ crcChecksum: '0xBEEF', fileSizeBytes: 500000 })
		expect((await ReferenceDataService.getLatestHimaxByVariant('HM0360'))?.id).toBe('new')
	})

	// An empty answer is not taken as "withdraw everything": the update screen
	// would have nothing to offer, offline, until the next good pull
	it('keeps the catalogue when the server sends no builds, or fails', async () => {
		mockServer.rows = { firmware: [firmwareRow('fw-1')] }
		await ReferenceDataService.syncFirmware()

		mockServer.rows = { firmware: [] }
		await ReferenceDataService.syncFirmware()
		mockServer.refused = { firmware: { message: 'TypeError: Network request failed' } }
		await ReferenceDataService.syncFirmware()

		expect((await firmwares()).map((fw) => fw.id)).toEqual(['fw-1'])
	})
})

describe('ReferenceDataService, the AI model a deployment loads', () => {
	const syncModels = async () => {
		await (ReferenceDataService as any).syncAiModelFamilies()
		await (ReferenceDataService as any).syncAiModels()
	}

	it('gives the family firmware id for op14 and the model version number for op15', async () => {
		mockServer.rows = { ai_model_families: [family('fam-1', 7)], ai_models: [aiModel('model-1')] }
		await syncModels()

		const [model] = await aiModels()

		expect(model).toMatchObject({ serverId: 'model-1', modelFamilyId: 'fam-1', versionNumber: 3, status: 'deployed', fileHash: 'abc123' })
		expect(await ReferenceDataService.getFirmwareIds(model)).toEqual({ firmwareModelId: 7, versionNumber: 3 })
	})

	it('updates a model and its family in place, and drops a model the server no longer offers', async () => {
		mockServer.rows = {
			ai_model_families: [family('fam-1', 7)],
			ai_models: [aiModel('model-1'), aiModel('model-2')],
		}
		await syncModels()

		mockServer.rows = {
			ai_model_families: [family('fam-1', 8)],
			ai_models: [aiModel('model-1', { version: 'v1.2', version_number: 4, file_hash: 'def456', model_path: null })],
		}
		await syncModels()

		const models = await aiModels()
		expect(models).toHaveLength(1)
		expect(models[0]).toMatchObject({ serverId: 'model-1', version: 'v1.2', versionNumber: 4, fileHash: 'def456' })
		expect(models[0].modelPath).toBeFalsy()
		expect(await ReferenceDataService.getFirmwareIds(models[0])).toEqual({ firmwareModelId: 8, versionNumber: 4 })
	})

	it.each([
		['no version number', { version_number: null }, 'AI model "Rodents model-1" has no version_number. Sync may be stale.'],
		['no family', { model_family_id: null }, 'AI model "Rodents model-1" has no model_family_id. Cannot determine firmware ID.'],
	])('refuses a model with %s', async (_case, fields, message) => {
		mockServer.rows = { ai_model_families: [family('fam-1', 7)], ai_models: [aiModel('model-1', fields)] }
		await syncModels()

		const [model] = await aiModels()

		await expect(ReferenceDataService.getFirmwareIds(model)).rejects.toThrow(message)
	})

	// WatermelonDB's find rejects on a missing row rather than returning null,
	// so Start Monitoring showed "Record ai_model_families#fam-2 not found" (#605)
	it('refuses a model whose family is not on the phone, saying a sync may be stale', async () => {
		mockServer.rows = { ai_model_families: [family('fam-1', 7)], ai_models: [aiModel('model-1', { model_family_id: 'fam-2' })] }
		await syncModels()

		const [model] = await aiModels()

		await expect(ReferenceDataService.getFirmwareIds(model)).rejects.toThrow('AI model family fam-2 not found locally. Sync may be stale.')
	})

	it('refuses a model whose family has no firmware id', async () => {
		mockServer.rows = { ai_model_families: [family('fam-1', 0)], ai_models: [aiModel('model-1')] }
		await syncModels()

		const [model] = await aiModels()

		await expect(ReferenceDataService.getFirmwareIds(model)).rejects.toThrow('AI model family "Family fam-1" has no firmware_model_id.')
	})

	it('keeps the models when the server refuses the pull', async () => {
		mockServer.rows = { ai_model_families: [family('fam-1', 7)], ai_models: [aiModel('model-1')] }
		await syncModels()

		mockServer.refused = { ai_models: { message: 'JWT expired' }, ai_model_families: { message: 'JWT expired' } }
		await syncModels()

		expect((await aiModels()).map((m) => m.serverId)).toEqual(['model-1'])
	})
})

describe('ReferenceDataService, the lookup lists', () => {
	it("replaces each list with the server's, updating what it has and dropping what it lost", async () => {
		mockServer.rows = {
			capture_methods: [{ id: 1, value: 'Motion detection', description: 'old' }, { id: 2, value: 'Time lapse', description: 'gone' }],
			activity_sensitivity: [{ id: 1, value: 'Low', description: 'old', is_active: true }, { id: 2, value: 'High', description: 'gone', is_active: true }],
			sampling_designs: [{ id: 1, value: 'Random', description: 'old', is_active: true }, { id: 2, value: 'Grid', description: 'gone', is_active: true }],
		}
		await settle(ReferenceDataService.syncReferenceData())

		mockServer.rows = {
			capture_methods: [{ id: 1, value: 'Motion detection', description: 'new' }],
			activity_sensitivity: [{ id: 1, value: 'Low', description: 'new', is_active: true }],
			sampling_designs: [{ id: 1, value: 'Random', description: 'new', is_active: true }],
		}
		await settle(ReferenceDataService.syncReferenceData())

		expect(await ReferenceDataService.getCaptureMethods()).toEqual([{ id: 1, value: 'Motion detection', description: 'new' }])
		expect(await ReferenceDataService.getActivitySensitivity()).toEqual([{ id: 1, value: 'Low', description: 'new' }])
		expect(await ReferenceDataService.getSamplingDesigns()).toEqual([{ id: 1, value: 'Random', description: 'new' }])
	})

	it('keeps each list when the server refuses it', async () => {
		mockServer.rows = {
			capture_methods: [{ id: 1, value: 'Motion detection', description: 'kept' }],
			activity_sensitivity: [{ id: 1, value: 'Low', description: 'kept', is_active: true }],
			sampling_designs: [{ id: 1, value: 'Random', description: 'kept', is_active: true }],
		}
		await settle(ReferenceDataService.syncReferenceData())

		const refused = { message: 'TypeError: Network request failed' }
		mockServer.refused = { capture_methods: refused, activity_sensitivity: refused, sampling_designs: refused }
		await settle(ReferenceDataService.syncReferenceData())

		expect(await ReferenceDataService.getCaptureMethods()).toHaveLength(1)
		expect(await ReferenceDataService.getActivitySensitivity()).toHaveLength(1)
		expect(await ReferenceDataService.getSamplingDesigns()).toHaveLength(1)
	})
})
