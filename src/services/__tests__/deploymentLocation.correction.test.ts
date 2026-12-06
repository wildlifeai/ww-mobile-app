import { DeploymentService, DEPLOYMENT_STATUS } from '../DeploymentService'
import SupabaseSyncService from '../SupabaseSyncService'
import { getSupabaseClient } from '../supabase'
import { resetFakeDatabase, seedRows, rowsIn } from '../../../tests/setup/helpers/fakeDatabase'

/**
 * A location correction on the phone (#601). push_changes passes an UPDATE
 * carrying a non-null `location_changed_at` to set_deployment_location, which
 * any member may call and where keys left out keep their stored values
 * (ww-backend issue 416). So the UPDATE carries the point whole and the time,
 * and nothing else: never `location_changed_by`, which the server sets.
 */

jest.mock('../../database', () => ({
	__esModule: true,
	default: require('../../../tests/setup/helpers/fakeDatabase').fakeDatabase,
}))
jest.mock('../SupabaseSyncService', () => ({
	__esModule: true,
	default: { requestSync: jest.fn(), debouncedSync: jest.fn() },
}))
jest.mock('../ProjectService', () => ({ __esModule: true, default: { getProjectById: jest.fn() } }))
jest.mock('../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

const seedDeployment = (fields: Record<string, any> = {}) => seedRows('deployments', [{
	id: 'dep-1',
	projectId: 'project-1',
	deviceId: 'device-1',
	setupBy: 'user-starter',
	deploymentStart: new Date('2026-11-01T00:00:00Z'),
	deploymentEnd: null,
	deploymentStatusId: DEPLOYMENT_STATUS.STARTED,
	locationName: 'Ridge',
	latitude: -41.29,
	longitude: 174.78,
	altitude: 120,
	accuracy: 45,
	cameraLocationImagePaths: [],
	createdAt: Date.parse('2026-11-01T00:00:00Z'),
	updatedAt: Date.parse('2026-11-01T00:00:00Z'),
	...fields,
}])[0]

const queued = () => rowsIn('sync_outbox').map((op) => ({ type: op.operationType, status: op.status, payload: JSON.parse(op.payload) }))

const CHANGED_AT = new Date('2026-12-06T01:02:03.000Z')

beforeEach(() => {
	resetFakeDatabase()
	jest.clearAllMocks()
})

describe('DeploymentService.correctLocation (#601)', () => {
	it('with the pin left on the fix: the fix\'s point, altitude and accuracy, and the time', async () => {
		seedDeployment()

		await DeploymentService.correctLocation('dep-1', 'user-member', { latitude: -41.3, longitude: 174.79, altitude: 98.5, accuracy: 6 }, CHANGED_AT)

		const [{ type, payload }] = queued()
		expect(type).toBe('UPDATE')
		expect(Object.keys(payload).sort()).toEqual([
			'accuracy', 'altitude', 'id', 'latitude', 'location_changed_at', 'longitude', 'updated_at',
		])
		expect(payload).toEqual(expect.objectContaining({
			id: 'dep-1',
			latitude: -41.3,
			longitude: 174.79,
			altitude: 98.5,
			accuracy: 6,
			location_changed_at: '2026-12-06T01:02:03.000Z',
		}))
		expect(payload).not.toHaveProperty('location_changed_by')
	})

	it('with the pin dragged: no altitude or accuracy, sent as null so the old ones go', async () => {
		seedDeployment()

		await DeploymentService.correctLocation('dep-1', 'user-member', { latitude: -41.31, longitude: 174.8, altitude: null, accuracy: null }, CHANGED_AT)

		const [{ payload }] = queued()
		expect(payload).toEqual(expect.objectContaining({ latitude: -41.31, longitude: 174.8, altitude: null, accuracy: null }))
		// WatermelonDB stores the undefined an optional number column is given as null
		const row = rowsIn('deployments')[0]
		expect([row.latitude, row.altitude ?? null, row.accuracy ?? null]).toEqual([-41.31, null, null])
	})

	it('sends the whole point even when only part of it moved', async () => {
		seedDeployment()

		await DeploymentService.correctLocation('dep-1', 'user-member', { latitude: -41.29, longitude: 174.781, altitude: 120, accuracy: 45 }, CHANGED_AT)

		expect(Object.keys(queued()[0].payload)).toEqual(expect.arrayContaining(['latitude', 'longitude', 'altitude', 'accuracy']))
	})

	it('works offline: written to the phone and queued, nothing sent until the sync', async () => {
		seedDeployment()

		await DeploymentService.correctLocation('dep-1', 'user-member', { latitude: -41.3, longitude: 174.79, altitude: null, accuracy: null }, CHANGED_AT)

		expect(rowsIn('deployments')[0]).toEqual(expect.objectContaining({
			latitude: -41.3,
			longitude: 174.79,
			locationChangedAt: '2026-12-06T01:02:03.000Z',
			locationChangedBy: 'user-member',
		}))
		expect(queued()).toEqual([expect.objectContaining({ type: 'UPDATE', status: 'pending' })])
		// The setup's mock client: no request made
		expect(getSupabaseClient).not.toHaveBeenCalled()
		expect(SupabaseSyncService.requestSync).toHaveBeenCalled()
	})

	it('corrects an ended deployment the same way', async () => {
		seedDeployment({ deploymentStatusId: DEPLOYMENT_STATUS.ENDED, deploymentEnd: new Date('2026-11-20T00:00:00Z') })

		await DeploymentService.correctLocation('dep-1', 'user-member', { latitude: -41.3, longitude: 174.79, altitude: null, accuracy: null }, CHANGED_AT)

		expect(queued()[0].payload).toEqual(expect.objectContaining({ location_changed_at: '2026-12-06T01:02:03.000Z' }))
	})

	it('a later update, such as the end, does not send the correction\'s time again', async () => {
		seedDeployment()
		await DeploymentService.correctLocation('dep-1', 'user-member', { latitude: -41.3, longitude: 174.79, altitude: null, accuracy: null }, CHANGED_AT)

		await DeploymentService.endDeployment('dep-1', 'user-starter', 'Retrieved')

		const end = queued()[1].payload
		expect(end).not.toHaveProperty('location_changed_at')
		expect(end).not.toHaveProperty('latitude')
	})

	it('never sends a pulled correction\'s time with the phone\'s own updates', async () => {
		// Corrected on the website, and pulled
		seedDeployment({ locationChangedAt: '2026-12-01T00:00:00.000Z', locationChangedBy: 'user-web' })

		await DeploymentService.endDeployment('dep-1', 'user-starter', 'Retrieved')

		expect(queued()[0].payload).not.toHaveProperty('location_changed_at')
		expect(queued()[0].payload).not.toHaveProperty('location_changed_by')
	})
})
