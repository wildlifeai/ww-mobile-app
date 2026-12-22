/**
 * Which deployments are open (#681). The server's rule is started with no end
 * (`deployments_one_open_per_device`, ww-backend PR 324). On 7 December 2026
 * production held 154 deployments ended between January and May whose status
 * was still started, and the app read the status alone: WILD-SIFK opened on
 * the Monitoring screen at 5555 hours, and each Stop Monitoring brought up the
 * next one.
 *
 * These run against a real WatermelonDB, in memory through LokiJS with the
 * generated schema, so the null and 0 ends are stored as a phone stores them.
 */
import database from '../../database'
import type Deployment from '../../database/models/Deployment'
import type Device from '../../database/models/Device'
import { DeploymentService } from '../DeploymentService'
import { DeviceService } from '../DeviceService'
import { DEPLOYMENT_STATUS, isOpenDeployment } from '../deploymentStatus'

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
			modelClasses: ['Deployment', 'Device', 'Project', 'ProjectInvitation', 'SyncOutbox', 'User', 'UserRole'].map(model),
		}),
	}
})
jest.mock('../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))
jest.mock('../../utils/networkErrors', () => ({ logCloudFailure: jest.fn(), isNetworkOrRetryable: jest.fn(() => true) }))

const CAMERA = 'device-sifk'
const { STARTED, ENDED } = DEPLOYMENT_STATUS

/** One deployment of the camera; `end` null is no end, a number is stored raw. */
async function deployment(id: string, status: number, start: string, end: string | number | null) {
	await database.write(async () => {
		await database.get<Deployment>('deployments').create((d) => {
			d._raw.id = id
			d.projectId = 'project-1'
			d.deviceId = CAMERA
			d.deploymentStatusId = status
			d.deploymentStart = new Date(start)
			;(d._raw as any).deployment_end = typeof end === 'string' ? new Date(end).getTime() : end
		})
	})
}

beforeEach(async () => {
	await database.write(async () => {
		await database.unsafeResetDatabase()
	})
	await database.write(async () => {
		await database.get<Device>('devices').create((d) => {
			d._raw.id = CAMERA
			d.name = 'WILD-SIFK'
			d.bluetoothId = 'F5:3F:88:C6:81:06'
		})
	})
})

describe('a camera whose started deployments all have an end', () => {
	beforeEach(async () => {
		// As WILD-SIFK on 7 December: started rows ended in April and May
		await deployment('apr-19-0615', STARTED, '2026-04-19T06:15:10Z', '2026-04-19T06:40:00Z')
		await deployment('apr-19-0720', STARTED, '2026-04-19T07:20:33Z', '2026-04-19T08:00:00Z')
		await deployment('may-02', STARTED, '2026-05-02T04:30:28Z', '2026-05-02T05:00:00Z')
	})

	it('is not deployed, so the scanner opens Start Monitoring', async () => {
		await expect(DeviceService.calculateDeviceStatus(CAMERA)).resolves.toBe('prepared')
		await expect(DeploymentService.getActiveDeploymentForDeviceId(CAMERA)).resolves.toBeUndefined()
	})

	it('shows the latest of them as its last session', async () => {
		const last = await DeploymentService.getLastEndedDeploymentForDeviceId(CAMERA)
		expect(last?.id).toBe('may-02')

		const withStatus = await DeviceService.getDeviceWithStatus(CAMERA)
		expect(withStatus?.status).toBe('prepared')
		expect(withStatus?.activeDeployment).toBeUndefined()
		expect(withStatus?.lastDeployment?.id).toBe('may-02')
	})
})

describe('a camera with one open deployment among ended ones', () => {
	it('opens on that one, not on a newer started row that has an end', async () => {
		await deployment('open', STARTED, '2026-12-01T00:00:00Z', null)
		await deployment('newer-ended', STARTED, '2026-12-03T00:00:00Z', '2026-12-04T00:00:00Z')
		await deployment('ended', ENDED, '2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z')

		await expect(DeviceService.calculateDeviceStatus(CAMERA)).resolves.toBe('deployed')
		expect((await DeploymentService.getActiveDeploymentForDeviceId(CAMERA))?.id).toBe('open')
		expect((await DeviceService.getDeviceWithStatus(CAMERA))?.activeDeployment?.id).toBe('open')
	})

	it('counts an end stored as 0 as no end', async () => {
		await deployment('zero-end', STARTED, '2026-12-01T00:00:00Z', 0)

		expect((await DeploymentService.getActiveDeploymentForDeviceId(CAMERA))?.id).toBe('zero-end')
	})
})

describe('isOpenDeployment', () => {
	it('is started with no end', () => {
		expect(isOpenDeployment({ deploymentStatusId: STARTED, deploymentEnd: null })).toBe(true)
		expect(isOpenDeployment({ deploymentStatusId: STARTED })).toBe(true)
		expect(isOpenDeployment({ deploymentStatusId: STARTED, deploymentEnd: new Date(0) })).toBe(true)
	})

	it('is not started with an end, nor any other status', () => {
		expect(isOpenDeployment({ deploymentStatusId: STARTED, deploymentEnd: new Date('2026-05-02T05:00:00Z') })).toBe(false)
		expect(isOpenDeployment({ deploymentStatusId: ENDED, deploymentEnd: null })).toBe(false)
		expect(isOpenDeployment({ deploymentStatusId: DEPLOYMENT_STATUS.PLANNED })).toBe(false)
	})
})
