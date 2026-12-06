/**
 * The sticky default end to end (#345): the real choices and the real pass,
 * over a fake database, the phone's storage in memory and no signal. Only the
 * caches' file operations are stand-ins.
 */
import AsyncStorage from '@react-native-async-storage/async-storage'
import NetInfo from '@react-native-community/netinfo'
import OfflinePrefetchService from '../OfflinePrefetchService'
import AiModelService from '../AiModelService'
import ProjectService from '../ProjectService'
import { getStoredUserId } from '../auth'
import { setProjectKept } from '../offlineChoices'
import { listOfflinePhotos, offlinePhotoName, removeOfflinePhoto } from '../offlinePhotoCache'
import { resetFakeDatabase, seedRows } from '../../../tests/setup/helpers/fakeDatabase'

jest.mock('../../database', () => ({
    __esModule: true,
    default: require('../../../tests/setup/helpers/fakeDatabase').fakeDatabase,
}))
jest.mock('../ProjectService', () => ({ __esModule: true, default: { getProjectRecordsForUser: jest.fn() } }))
jest.mock('../DeploymentService', () => ({ DEPLOYMENT_STATUS: { PLANNED: 1, STARTED: 2, ENDED: 3 } }))
jest.mock('../auth', () => ({ getStoredUserId: jest.fn() }))
jest.mock('../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))
jest.mock('../AiModelService', () => ({
    __esModule: true,
    default: { cachedFiles: jest.fn(), deleteCachedFile: jest.fn(), localFilenames: jest.fn() },
}))
jest.mock('../FirmwareService', () => ({ __esModule: true, default: { listCachedFiles: jest.fn() } }))
jest.mock('../ReferenceDataService', () => ({ __esModule: true, default: {} }))
jest.mock('../offlinePhotoCache', () => {
    const actual = jest.requireActual('../offlinePhotoCache')
    return {
        offlinePhotoName: actual.offlinePhotoName,
        isPhotoOfProject: actual.isPhotoOfProject,
        hasOfflinePhoto: jest.fn(),
        downloadOfflinePhoto: jest.fn(),
        listOfflinePhotos: jest.fn(),
        removeOfflinePhoto: jest.fn(),
    }
})

const STARTED = 2
const ENDED = 3
const SITE_PHOTO = 'rat/d-rat/site.jpg'

const stored = new Map<string, string>()
/** The files in the model and photo caches, by name */
let modelFiles: Set<string>
let photoFiles: Set<string>
let ratDeployment: { deploymentStatusId: number }

const pass = () => OfflinePrefetchService.runOnce('test')

describe('a project kept by default, after its deployment ends (#345)', () => {
    beforeEach(() => {
        stored.clear()
        ;(AsyncStorage.getItem as jest.Mock).mockImplementation(async (key: string) => stored.get(key) ?? null)
        ;(AsyncStorage.setItem as jest.Mock).mockImplementation(async (key: string, value: string) => { stored.set(key, value) })
        ;(NetInfo.fetch as jest.Mock).mockResolvedValue({ isConnected: false })
        ;(getStoredUserId as jest.Mock).mockResolvedValue('user-1')
        ;(ProjectService.getProjectRecordsForUser as jest.Mock).mockResolvedValue([
            { id: 'rat', name: 'Rat Watch', modelId: 'm-rat', isActive: true, isArchived: false },
            { id: 'kea', name: 'Kea Survey', modelId: 'm-kea', isActive: true, isArchived: false },
        ])

        resetFakeDatabase()
        seedRows('ai_models', [{ id: 'm-rat', name: 'Rat' }, { id: 'm-kea', name: 'Kea' }])
        ;[ratDeployment] = seedRows('deployments', [
            { id: 'd-rat', projectId: 'rat', deploymentStatusId: STARTED, cameraLocationImagePaths: [SITE_PHOTO] },
        ]) as any[]

        modelFiles = new Set(['m-rat.tflite', 'm-kea.tflite'])
        photoFiles = new Set([offlinePhotoName(SITE_PHOTO)])
        const models = AiModelService as jest.Mocked<typeof AiModelService>
        models.localFilenames.mockImplementation((m: any) => [`${m.id}.tflite`])
        models.cachedFiles.mockImplementation(async () => Array.from(modelFiles, name => ({ name, size: 1 })))
        models.deleteCachedFile.mockImplementation(async (name: string) => modelFiles.delete(name))
        ;(listOfflinePhotos as jest.Mock).mockImplementation(async () => Array.from(photoFiles, name => ({ name, size: 1 })))
        ;(removeOfflinePhoto as jest.Mock).mockImplementation(async (name: string) => { photoFiles.delete(name) })
    })

    it('keeps its model, while the photo copies of the ended deployment go', async () => {
        await pass()
        expect(modelFiles).toEqual(new Set(['m-rat.tflite']))
        expect(photoFiles.size).toBe(1)

        ratDeployment.deploymentStatusId = ENDED
        await pass()

        expect(modelFiles).toEqual(new Set(['m-rat.tflite']))
        expect(photoFiles.size).toBe(0)
    })

    it('loses its model once switched off', async () => {
        await pass()
        ratDeployment.deploymentStatusId = ENDED

        await setProjectKept('rat', false)
        await pass()

        expect(modelFiles.size).toBe(0)
    })

    it('is not kept when the phone never saw it active', async () => {
        ratDeployment.deploymentStatusId = ENDED

        await pass()

        expect(modelFiles.size).toBe(0)
        expect(photoFiles.size).toBe(0)
    })
})
