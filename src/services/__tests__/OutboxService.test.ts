/**
 * The outbox is where a change made offline waits for the server, so a bug
 * here loses field data. These run against a real WatermelonDB, in memory
 * through LokiJS with the generated schema, as storedDates.test.ts does: the
 * queries (status, the clock order, the age cutoff) are what is under test,
 * and the fake database would answer them however it was told to.
 */
import database from '../../database'
import type SyncOutbox from '../../database/models/SyncOutbox'
import OutboxService, { type OperationType } from '../OutboxService'

jest.mock('../../database', () => {
	const { Database } = require('@nozbe/watermelondb')
	const LokiJSAdapter = require('@nozbe/watermelondb/adapters/lokijs').default
	require('@nozbe/watermelondb/utils/common/logger').default.silence()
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
			modelClasses: [require('../../database/models/SyncOutbox').default],
		}),
	}
})
jest.mock('../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))
// jest.setup.js answers every randomUUID with the same string, and the
// operation id is what each status change looks an operation up by
jest.mock('../../utils/uuid', () => {
	let next = 0
	return { generateUUID: () => `op-${++next}` }
})

const DAY = 24 * 60 * 60 * 1000
const START = new Date('2026-12-01T09:00:00Z').getTime()

/** Queue one operation the way the services do: prepared, then batched with the change */
const queue = async (fields: { table?: string; record?: string; operation?: OperationType; payload?: unknown; at?: number; userId?: string; deviceId?: string; version?: number } = {}) => {
	if (fields.at !== undefined) jest.setSystemTime(fields.at)
	const op = OutboxService.recordOperation({
		operation: fields.operation ?? 'UPDATE',
		tableName: fields.table ?? 'deployments',
		recordId: fields.record ?? 'dep-1',
		payload: fields.payload ?? { notes: 'Fence line, east gate' },
		userId: fields.userId,
		deviceId: fields.deviceId,
		version: fields.version,
	})
	await database.write(() => database.batch(op))
	return op
}

const all = () => database.get<SyncOutbox>('sync_outbox').query().fetch()
const statusOf = async (operationId: string) => (await all()).find((op) => op.operationId === operationId)?.status

beforeEach(async () => {
	jest.setSystemTime(START)
	await database.write(() => database.unsafeResetDatabase())
})

describe('OutboxService.recordOperation', () => {
	it('queues the whole change as pending, with nothing retried yet', async () => {
		const payload = { id: 'dep-1', notes: 'Fence line, east gate', latitude: -41.29, longitude: 174.78 }
		await queue({ operation: 'CREATE', payload, userId: 'user-1', deviceId: 'device-1' })

		const [op] = await all()
		expect(op).toMatchObject({
			operationType: 'CREATE',
			tableName: 'deployments',
			recordId: 'dep-1',
			status: 'pending',
			retryCount: 0,
			version: 0,
			lamportClock: START,
			userId: 'user-1',
			deviceId: 'device-1',
		})
		expect(JSON.parse(op.payload)).toEqual(payload)
	})

	it('writes nothing until the caller batches it with its own change', async () => {
		OutboxService.recordOperation({ operation: 'UPDATE', tableName: 'deployments', recordId: 'dep-1', payload: {} })

		expect(await all()).toHaveLength(0)
	})

	it('gives every operation its own id, so the server can tell a resend from a new change', async () => {
		const first = await queue()
		const second = await queue()

		expect(first.operationId).toEqual(expect.any(String))
		expect(first.operationId).not.toBe(second.operationId)
		expect(await all()).toHaveLength(2)
	})
})

describe('OutboxService, what goes up next', () => {
	it('sends the pending operations oldest first, whatever order they were stored in', async () => {
		const later = await queue({ record: 'dep-2', at: START + 2000 })
		const earlier = await queue({ record: 'dep-1', at: START + 1000 })
		const sent = await queue({ record: 'dep-3', at: START })
		await OutboxService.markAsSynced([sent.operationId])

		const pending = await OutboxService.getPendingOperations()

		expect(pending.map((op) => op.operationId)).toEqual([earlier.operationId, later.operationId])
	})

	it('narrows the pending operations to one table and to one record', async () => {
		await queue({ table: 'deployments', record: 'dep-1', at: START + 2 })
		await queue({ table: 'deployments', record: 'dep-2', at: START + 1 })
		await queue({ table: 'projects', record: 'proj-1' })

		expect((await OutboxService.getPendingOperationsForTable('deployments')).map((op) => op.recordId)).toEqual(['dep-2', 'dep-1'])
		expect((await OutboxService.getPendingOperationsForRecord('deployments', 'dep-1')).map((op) => op.recordId)).toEqual(['dep-1'])
		expect(await OutboxService.hasPendingOperations('projects', 'proj-1')).toBe(true)
		expect(await OutboxService.hasPendingOperations('projects', 'proj-2')).toBe(false)
	})

	it('takes an operation out of the queue while it is being sent, and once it has landed', async () => {
		const op = await queue()

		await OutboxService.markAsSyncing([op.operationId])
		expect(await statusOf(op.operationId)).toBe('syncing')
		expect(await OutboxService.hasPendingOperations('deployments', 'dep-1')).toBe(false)

		await OutboxService.markAsSynced([op.operationId])
		expect(await statusOf(op.operationId)).toBe('synced')
		expect(await OutboxService.getPendingOperations()).toHaveLength(0)
	})
})

describe('OutboxService, a change the server did not take', () => {
	it('keeps a failed operation with its reason and counts each failure', async () => {
		const op = await queue({ payload: { notes: 'Kept' } })

		await OutboxService.markAsFailed(op.operationId, 'TypeError: Network request failed')
		await OutboxService.markAsFailed(op.operationId, 'Gateway timeout')

		const [failed] = await OutboxService.getFailedOperations()
		expect(failed.operationId).toBe(op.operationId)
		expect(failed.retryCount).toBe(2)
		expect(failed.errorMessage).toBe('Gateway timeout')
		expect(JSON.parse(failed.payload)).toEqual({ notes: 'Kept' })
		expect(await OutboxService.getPendingOperations()).toHaveLength(0)
	})

	it('puts a failed operation back in the queue for a retry, its count kept and its reason cleared', async () => {
		const op = await queue()
		await OutboxService.markAsFailed(op.operationId, 'Gateway timeout')

		await OutboxService.retryFailedOperation(op.operationId)

		const [pending] = await OutboxService.getPendingOperations()
		expect(pending.operationId).toBe(op.operationId)
		expect(pending.retryCount).toBe(1)
		expect(pending.errorMessage).toBeFalsy()
		expect(await OutboxService.getFailedOperations()).toHaveLength(0)
	})

	it('sets a conflicting operation apart from the queue', async () => {
		const op = await queue()

		await OutboxService.markAsConflict(op.operationId)

		expect((await OutboxService.getConflictOperations()).map((o) => o.operationId)).toEqual([op.operationId])
		expect(await OutboxService.getPendingOperations()).toHaveLength(0)
	})

	it('lists the orphaned operations, which are kept and never retried (#330)', async () => {
		const orphan = await queue({ record: 'dep-1' })
		await queue({ record: 'dep-2' })
		await database.write(() => orphan.update((o) => {
			o.status = 'orphaned'
			o.errorMessage = 'Project Kapiti Island is no longer on the server for this account'
		}))

		const orphaned = await OutboxService.getOrphanedOperations()

		expect(orphaned.map((op) => op.recordId)).toEqual(['dep-1'])
		expect(orphaned[0].errorMessage).toContain('Kapiti Island')
	})

	it('watches the refused operations, oldest first, as Settings lists them (#449)', async () => {
		const later = await queue({ record: 'dep-2', at: START + 1000 })
		const earlier = await queue({ record: 'dep-1', at: START })
		await queue({ record: 'dep-3' })
		await database.write(async () => {
			for (const op of [later, earlier]) await op.update((o) => { o.status = 'refused' })
		})

		const seen: string[][] = []
		const subscription = OutboxService.observeRefusedOperations().subscribe((ops) => seen.push(ops.map((op) => op.recordId)))
		await jest.advanceTimersByTimeAsync(0)
		subscription.unsubscribe()

		expect(seen[seen.length - 1]).toEqual(['dep-1', 'dep-2'])
	})
})

describe('OutboxService.cleanupSyncedOperations', () => {
	it('removes only operations that landed more than the given days ago', async () => {
		const oldSynced = await queue({ record: 'old-synced', at: START })
		const oldPending = await queue({ record: 'old-pending', at: START })
		const oldFailed = await queue({ record: 'old-failed', at: START })
		await OutboxService.markAsSynced([oldSynced.operationId])
		await OutboxService.markAsFailed(oldFailed.operationId, 'Gateway timeout')
		const recentSynced = await queue({ record: 'recent-synced', at: START + 6 * DAY })
		await OutboxService.markAsSynced([recentSynced.operationId])
		jest.setSystemTime(START + 8 * DAY)

		const removed = await OutboxService.cleanupSyncedOperations(7)

		expect(removed).toBe(1)
		const left = (await all()).map((op) => op.recordId).sort()
		expect(left).toEqual(['old-failed', 'old-pending', 'recent-synced'])
		expect(oldPending.status).toBe('pending')
	})

	it('keeps a refused or orphaned operation however old it is', async () => {
		const refused = await queue({ record: 'refused', at: START })
		const orphaned = await queue({ record: 'orphaned', at: START })
		await database.write(async () => {
			await refused.update((o) => { o.status = 'refused' })
			await orphaned.update((o) => { o.status = 'orphaned' })
		})
		jest.setSystemTime(START + 365 * DAY)

		expect(await OutboxService.cleanupSyncedOperations()).toBe(0)
		expect(await all()).toHaveLength(2)
	})
})

describe('OutboxService.getStatistics', () => {
	it('counts the operations by status', async () => {
		const ops: SyncOutbox[] = []
		for (const record of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) ops.push(await queue({ record }))
		await OutboxService.markAsSyncing([ops[1].operationId])
		await OutboxService.markAsSynced([ops[2].operationId])
		await OutboxService.markAsFailed(ops[3].operationId, 'Gateway timeout')
		await OutboxService.markAsConflict(ops[4].operationId)
		await database.write(async () => {
			await ops[5].update((o) => { o.status = 'refused' })
			await ops[6].update((o) => { o.status = 'orphaned' })
		})

		expect(await OutboxService.getStatistics()).toEqual({
			pending: 1, syncing: 1, synced: 1, failed: 1, conflict: 1, refused: 1, orphaned: 1, total: 7,
		})
	})
})

describe('OutboxService, removing operations', () => {
	it('deletes one operation and leaves the rest', async () => {
		const gone = await queue({ record: 'dep-1' })
		await queue({ record: 'dep-2' })

		await OutboxService.deleteOperation(gone.operationId)

		expect((await all()).map((op) => op.recordId)).toEqual(['dep-2'])
	})

	it('clears the whole outbox', async () => {
		await queue({ record: 'dep-1' })
		await queue({ record: 'dep-2' })

		await OutboxService.clearAll()

		expect(await all()).toHaveLength(0)
	})
})

describe('OutboxService, when the database read fails', () => {
	// A sync asks for the queue on every run: a failed read is an empty
	// answer for this run, never a crash, and the queue is still there next time
	it('answers an empty queue and zero counts, and leaves the operations in place', async () => {
		await queue()
		const get = jest.spyOn(database, 'get').mockImplementation(() => { throw new Error('database is locked') })

		expect(await OutboxService.getPendingOperations()).toEqual([])
		expect(await OutboxService.getPendingOperationsForTable('deployments')).toEqual([])
		expect(await OutboxService.getPendingOperationsForRecord('deployments', 'dep-1')).toEqual([])
		expect(await OutboxService.getFailedOperations()).toEqual([])
		expect(await OutboxService.getConflictOperations()).toEqual([])
		expect(await OutboxService.getOrphanedOperations()).toEqual([])
		expect(await OutboxService.cleanupSyncedOperations()).toBe(0)
		expect((await OutboxService.getStatistics()).total).toBe(0)
		expect(() => OutboxService.recordOperation({ operation: 'UPDATE', tableName: 'deployments', recordId: 'dep-1', payload: {} }))
			.toThrow('database is locked')

		get.mockRestore()
		expect(await OutboxService.getPendingOperations()).toHaveLength(1)
	})

	it('does not throw from a status change the database refused, so the sync carries on', async () => {
		const op = await queue()
		const write = jest.spyOn(database, 'write').mockRejectedValue(new Error('database is locked'))

		await expect(OutboxService.markAsSyncing([op.operationId])).resolves.toBeUndefined()
		await expect(OutboxService.markAsSynced([op.operationId])).resolves.toBeUndefined()
		await expect(OutboxService.markAsFailed(op.operationId, 'x')).resolves.toBeUndefined()
		await expect(OutboxService.markAsConflict(op.operationId)).resolves.toBeUndefined()
		await expect(OutboxService.retryFailedOperation(op.operationId)).resolves.toBeUndefined()
		await expect(OutboxService.deleteOperation(op.operationId)).resolves.toBeUndefined()
		await expect(OutboxService.clearAll()).resolves.toBeUndefined()

		write.mockRestore()
		// Still pending, so the next sync sends it
		expect(await statusOf(op.operationId)).toBe('pending')
	})
})
