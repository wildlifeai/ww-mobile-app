import AsyncStorage from '@react-native-async-storage/async-storage'
import {
    activeDeploymentPhotoPaths,
    firmwareKept,
    isKept,
    isProjectKept,
    OFFLINE_PROJECTS_KEY,
    OFFLINE_SEEN_ACTIVE_KEY,
    offlineProjects,
    setFirmwareKept,
    setProjectKept,
} from '../offlineChoices'
import ProjectService from '../ProjectService'
import { getStoredUserId } from '../auth'
import { GONE_FROM_SERVER } from '../goneFromServer'
import { resetFakeDatabase, seedRows } from '../../../tests/setup/helpers/fakeDatabase'

jest.mock('../../database', () => ({
    __esModule: true,
    default: require('../../../tests/setup/helpers/fakeDatabase').fakeDatabase,
}))
// The role rules behind the list are ProjectService's, tested in ProjectService.roleAccess.test.ts
jest.mock('../ProjectService', () => ({ __esModule: true, default: { getProjectRecordsForUser: jest.fn() } }))
jest.mock('../DeploymentService', () => ({ DEPLOYMENT_STATUS: { PLANNED: 1, STARTED: 2, ENDED: 3 } }))
jest.mock('../auth', () => ({ getStoredUserId: jest.fn() }))
jest.mock('../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

const STARTED = 2
const ENDED = 3

/** The phone's AsyncStorage, kept across a restart of the module. */
const stored = new Map<string, string>()
const onPhone = (storage: any) => {
    ;(storage.getItem as jest.Mock).mockImplementation(async (key: string) => stored.get(key) ?? null)
    ;(storage.setItem as jest.Mock).mockImplementation(async (key: string, value: string) => { stored.set(key, value) })
}

const project = (id: string, name: string, extra: object = {}) =>
    ({ id, name, modelId: `model-${id}`, isActive: true, isArchived: false, ...extra })

describe('offlineChoices (#345)', () => {
    beforeEach(() => {
        stored.clear()
        onPhone(AsyncStorage)
        ;(getStoredUserId as jest.Mock).mockResolvedValue('user-1')
        ;(ProjectService.getProjectRecordsForUser as jest.Mock).mockResolvedValue([
            project('kea', 'Kea Survey'),
            project('rat', 'Rat Watch'),
            project('skink', 'Skink Survey'),
        ])
        resetFakeDatabase()
        seedRows('deployments', [
            { id: 'd-rat', projectId: 'rat', deploymentStatusId: STARTED, cameraLocationImagePaths: [] },
            { id: 'd-skink-old', projectId: 'skink', deploymentStatusId: ENDED, cameraLocationImagePaths: [] },
        ])
    })

    const keptNow = async () => Object.fromEntries((await offlineProjects()).map(p => [p.id, p.kept]))

    describe('the default', () => {
        it('is on for a project with an active deployment, off for one this phone never saw active', async () => {
            // skink's deployment ended before this phone saw it running
            expect(await keptNow()).toEqual({ kea: false, rat: true, skink: false })
        })

        it('is the rule: a choice wins, else an active deployment now or seen before', () => {
            expect(isKept(undefined, true, false)).toBe(true)
            expect(isKept(undefined, false, true)).toBe(true)
            expect(isKept(undefined, false, false)).toBe(false)
            expect(isKept(false, true, true)).toBe(false)
            expect(isKept(true, false, false)).toBe(true)
        })
    })

    describe('a project seen with an active deployment', () => {
        const endRatDeployment = () => {
            resetFakeDatabase()
            seedRows('deployments', [{ id: 'd-rat', projectId: 'rat', deploymentStatusId: ENDED, cameraLocationImagePaths: [] }])
        }

        it('stays kept after its deployment ends, seen by the Settings list', async () => {
            expect((await keptNow()).rat).toBe(true)

            endRatDeployment()

            expect((await keptNow()).rat).toBe(true)
            await expect(isProjectKept('rat')).resolves.toBe(true)
        })

        it('stays kept after its deployment ends, seen by a photo upload', async () => {
            await expect(isProjectKept('rat')).resolves.toBe(true)

            endRatDeployment()

            await expect(isProjectKept('rat')).resolves.toBe(true)
        })

        it('is still kept after a restart of the app', async () => {
            await keptNow()
            endRatDeployment()

            // A fresh copy of every module, AsyncStorage's store aside
            let restarted: typeof import('../offlineChoices') | undefined
            jest.isolateModules(() => {
                onPhone(require('@react-native-async-storage/async-storage'))
                restarted = require('../offlineChoices')
            })

            await expect(restarted!.isProjectKept('rat')).resolves.toBe(true)
            await expect(restarted!.isProjectKept('kea')).resolves.toBe(false)
        })

        it('goes when switched off, and comes back when switched on', async () => {
            await keptNow()
            endRatDeployment()

            await setProjectKept('rat', false)
            expect((await keptNow()).rat).toBe(false)
            await expect(isProjectKept('rat')).resolves.toBe(false)

            await setProjectKept('rat', true)
            expect((await keptNow()).rat).toBe(true)
        })

        it('is switched off by an explicit off even while its deployment is active', async () => {
            await keptNow()
            await setProjectKept('rat', false)

            expect((await keptNow()).rat).toBe(false)
        })

        it('is recorded once, alongside a switch flipped at the same moment', async () => {
            await Promise.all([keptNow(), setProjectKept('kea', true), isProjectKept('rat')])

            expect(JSON.parse(stored.get(OFFLINE_SEEN_ACTIVE_KEY)!)).toEqual(['rat'])
            expect(JSON.parse(stored.get(OFFLINE_PROJECTS_KEY)!)).toEqual({ kea: true })
        })

        it('is kept while active even if what was seen cannot be read', async () => {
            stored.set(OFFLINE_SEEN_ACTIVE_KEY, 'not json')

            expect(await keptNow()).toEqual({ kea: false, rat: true, skink: false })
        })
    })

    describe('installing this build on a phone that has deployments', () => {
        // Nothing stored yet is a phone coming from a build that kept every model
        const ownDeployments = () => {
            resetFakeDatabase()
            seedRows('deployments', [
                { id: 'd-kea-mine', projectId: 'kea', setupBy: 'user-1', deploymentStatusId: ENDED, cameraLocationImagePaths: [] },
                { id: 'd-skink-theirs', projectId: 'skink', setupBy: 'user-2', deploymentStatusId: ENDED, cameraLocationImagePaths: [] },
            ])
        }

        it('keeps the projects this account has deployed, ended deployments included', async () => {
            ownDeployments()

            expect(await keptNow()).toEqual({ kea: true, rat: false, skink: false })
            expect(JSON.parse(stored.get(OFFLINE_SEEN_ACTIVE_KEY)!)).toEqual(['kea'])
        })

        it('starts from them once: a project deployed and ended later is not added', async () => {
            ownDeployments()
            await keptNow()

            seedRows('deployments', [
                { id: 'd-rat-mine', projectId: 'rat', setupBy: 'user-1', deploymentStatusId: ENDED, cameraLocationImagePaths: [] },
            ])

            expect(await keptNow()).toEqual({ kea: true, rat: false, skink: false })
        })

        it("looks again next time while the phone has none of this account's deployments", async () => {
            resetFakeDatabase()

            expect(await keptNow()).toEqual({ kea: false, rat: false, skink: false })
            expect(stored.has(OFFLINE_SEEN_ACTIVE_KEY)).toBe(false)

            ownDeployments()
            expect((await keptNow()).kea).toBe(true)
        })

        it('answers the photo upload the same way', async () => {
            ownDeployments()

            expect(await isProjectKept('kea')).toBe(true)
            expect(await isProjectKept('skink')).toBe(false)
        })
    })

    describe('a project never seen with an active deployment', () => {
        it('stays off however often the phone looks', async () => {
            await keptNow()
            await isProjectKept('kea')
            await isProjectKept('skink')

            expect(await keptNow()).toEqual({ kea: false, rat: true, skink: false })
            expect(JSON.parse(stored.get(OFFLINE_SEEN_ACTIVE_KEY)!)).toEqual(['rat'])
        })
    })

    describe('a choice made in Settings', () => {
        it('overrides the default either way', async () => {
            await setProjectKept('rat', false)
            await setProjectKept('kea', true)

            const kept = Object.fromEntries((await offlineProjects()).map(p => [p.id, p.kept]))
            expect(kept).toEqual({ kea: true, rat: false, skink: false })
            await expect(isProjectKept('rat')).resolves.toBe(false)
            await expect(isProjectKept('kea')).resolves.toBe(true)
        })

        it('survives a restart of the app', async () => {
            // Both against their defaults: kea has no active deployment
            await setProjectKept('kea', true)
            await setFirmwareKept(false)

            // A fresh copy of every module, AsyncStorage's store aside
            let restarted: typeof import('../offlineChoices') | undefined
            jest.isolateModules(() => {
                onPhone(require('@react-native-async-storage/async-storage'))
                restarted = require('../offlineChoices')
            })

            await expect(restarted!.isProjectKept('kea')).resolves.toBe(true)
            await expect(restarted!.firmwareKept()).resolves.toBe(false)
        })

        it('keeps both of two switches flipped one after the other without waiting', async () => {
            await Promise.all([setProjectKept('kea', true), setProjectKept('skink', true)])

            expect(JSON.parse(stored.get(OFFLINE_PROJECTS_KEY)!)).toEqual({ kea: true, skink: true })
        })

        it('falls back to the defaults when what is stored cannot be read', async () => {
            stored.set(OFFLINE_PROJECTS_KEY, 'not json')

            await expect(isProjectKept('rat')).resolves.toBe(true)
            await expect(isProjectKept('kea')).resolves.toBe(false)
        })
    })

    describe('Software updates', () => {
        it('is on until switched off, and on when the setting cannot be read', async () => {
            await expect(firmwareKept()).resolves.toBe(true)

            await setFirmwareKept(false)
            await expect(firmwareKept()).resolves.toBe(false)
            await setFirmwareKept(true)
            await expect(firmwareKept()).resolves.toBe(true)

            ;(AsyncStorage.getItem as jest.Mock).mockRejectedValue(new Error('storage unavailable'))
            await expect(firmwareKept()).resolves.toBe(true)
        })
    })

    describe('the projects listed', () => {
        it('are this account\'s active, unarchived projects, by name, with their model', async () => {
            ;(ProjectService.getProjectRecordsForUser as jest.Mock).mockResolvedValue([
                project('b', 'Bat Count'),
                project('arch', 'Archived', { isArchived: true }),
                project('off', 'Inactive', { isActive: false }),
                project('a', 'Albatross', { modelId: null }),
            ])

            const listed = await offlineProjects()

            expect(ProjectService.getProjectRecordsForUser).toHaveBeenCalledWith('user-1')
            expect(listed.map(p => [p.name, p.modelId])).toEqual([['Albatross', null], ['Bat Count', 'model-b']])
        })

        it('are none with nobody signed in', async () => {
            ;(getStoredUserId as jest.Mock).mockResolvedValue(null)

            await expect(offlineProjects()).resolves.toEqual([])
        })
    })

    describe('the site photos kept', () => {
        it('are the uploaded photos of the active deployments of the projects asked for', async () => {
            seedRows('deployments', [
                { id: 'd-1', projectId: 'kea', deploymentStatusId: STARTED, cameraLocationImagePaths: ['kea/d-1/a.jpg', 'file:///docs/deployment-photos/b.jpg'] },
                // As WatermelonDB may hand a @json column back
                { id: 'd-2', projectId: 'kea', deploymentStatusId: STARTED, cameraLocationImagePaths: JSON.stringify(['kea/d-2/c.jpg']) },
                { id: 'd-3', projectId: 'kea', deploymentStatusId: ENDED, cameraLocationImagePaths: ['kea/d-3/old.jpg'] },
                { id: 'd-4', projectId: 'kea', deploymentStatusId: STARTED, customSyncStatus: GONE_FROM_SERVER, cameraLocationImagePaths: ['kea/d-4/gone.jpg'] },
                { id: 'd-5', projectId: 'skink', deploymentStatusId: STARTED, cameraLocationImagePaths: ['skink/d-5/other.jpg'] },
            ])

            await expect(activeDeploymentPhotoPaths(['kea'])).resolves.toEqual(['kea/d-1/a.jpg', 'kea/d-2/c.jpg'])
            await expect(activeDeploymentPhotoPaths([])).resolves.toEqual([])
        })
    })
})
