import { DeploymentPhotoService } from '../DeploymentPhotoService'
import { mayChangeDeployment } from '../deploymentAccess'
import { isProjectKept } from '../offlineChoices'
import { keepUploadedPhoto } from '../offlinePhotoCache'

/**
 * #347: Start Monitoring starts a photo upload for the new deployment and the
 * sync it triggers starts another. Side by side, the second found the file the
 * first had just uploaded and deleted, dropped it, and wrote its own path list
 * over the first's, so the photo sat in the bucket with nothing pointing at it.
 */

const LOCAL = 'file:///docs/deployment-photos/1-a.jpeg'
const LOCAL_2 = 'file:///docs/deployment-photos/2-b.jpeg'

const mockFiles = new Set<string>()
const mockRecord: { id: string; projectId: string; cameraLocationImagePaths: string[]; modifiedBy?: string } = {
    id: 'dep-1',
    projectId: 'proj-1',
    cameraLocationImagePaths: [],
}
let mockReleaseUpload: (() => void) | null = null
const mockUpload = jest.fn(() => new Promise<{ error: null }>(resolve => {
    mockReleaseUpload = () => resolve({ error: null })
}))
const mockBucket = new Set<string>()
const mockList = jest.fn(async (folder: string, { search }: { search: string }) =>
    mockBucket.has(`${folder}/${search}`) ? { data: [{ name: search }], error: null } : { data: [], error: null })

jest.mock('expo-file-system/legacy', () => ({
    documentDirectory: 'file:///docs/',
    EncodingType: { Base64: 'base64' },
    getInfoAsync: jest.fn(async (path: string) => ({ exists: mockFiles.has(path) })),
    readAsStringAsync: jest.fn(async () => 'AAAA'),
    deleteAsync: jest.fn(async (path: string) => { mockFiles.delete(path) }),
}))

jest.mock('../../database', () => ({
    __esModule: true,
    default: {
        get: () => ({
            find: async () => ({
                ...mockRecord,
                cameraLocationImagePaths: [...mockRecord.cameraLocationImagePaths],
                prepareUpdate: (fn: (r: typeof mockRecord) => void) => {
                    fn(mockRecord)
                    return { kind: 'update' }
                },
            }),
        }),
        write: async (fn: () => Promise<void>) => fn(),
        batch: async () => undefined,
    },
}))

jest.mock('../DeploymentService', () => ({
    prepareDeploymentUpdate: jest.fn((record: any, _userId: string, change: (r: any) => void) =>
        [record.prepareUpdate(change), { kind: 'outbox' }]),
}))
// The uploader may change the deployment; the role rule is tested in deploymentAccess.test.ts (#467)
jest.mock('../deploymentAccess', () => ({ mayChangeDeployment: jest.fn(async () => true) }))
jest.mock('../SupabaseSyncService', () => ({ __esModule: true, default: { debouncedSync: jest.fn() } }))
jest.mock('../supabase', () => ({ getSupabaseClient: () => ({ storage: { from: () => ({ upload: mockUpload, list: mockList }) } }) }))
jest.mock('../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))
// Whether the project is kept offline is tested in offlineChoices.test.ts (#345)
jest.mock('../offlineChoices', () => ({ isProjectKept: jest.fn(async () => false) }))
jest.mock('../offlinePhotoCache', () => ({
    keepUploadedPhoto: jest.fn(async (from: string) => {
        mockFiles.delete(from)
        mockFiles.add(`kept:${from}`)
        return true
    }),
    hasOfflinePhoto: jest.fn(async () => false),
    offlinePhotoUri: jest.fn(),
}))

/** Let the pending promise chains run as far as they can. */
const settle = async () => {
    for (let i = 0; i < 50; i++) await Promise.resolve()
}

describe('DeploymentPhotoService.uploadPendingPhotos', () => {
    beforeEach(() => {
        mockFiles.clear()
        mockBucket.clear()
        mockReleaseUpload = null
        mockUpload.mockClear()
        mockList.mockClear()
    })

    it('keeps the photo when two uploads for the same deployment start together', async () => {
        mockFiles.add(LOCAL)
        mockRecord.cameraLocationImagePaths = [LOCAL]

        const fromStartMonitoring = DeploymentPhotoService.uploadPendingPhotos('dep-1', 'user-1')
        const fromSync = DeploymentPhotoService.uploadPendingPhotos('dep-1', 'user-1')
        await settle()
        mockReleaseUpload?.()
        await Promise.all([fromStartMonitoring, fromSync])

        expect(mockUpload).toHaveBeenCalledTimes(1)
        expect(mockRecord.cameraLocationImagePaths).toEqual(['proj-1/dep-1/1-a.jpeg'])
    })

    it('keeps a photo added while an upload was running', async () => {
        mockFiles.add(LOCAL)
        mockRecord.cameraLocationImagePaths = [LOCAL]

        const pass = DeploymentPhotoService.uploadPendingPhotos('dep-1', 'user-1')
        await settle()
        mockFiles.add(LOCAL_2)
        mockRecord.cameraLocationImagePaths = [LOCAL, LOCAL_2]
        mockReleaseUpload?.()
        await pass

        expect(mockRecord.cameraLocationImagePaths).toEqual(['proj-1/dep-1/1-a.jpeg', LOCAL_2])
    })

    // Seen on the bench: a sync pull put the record's older copy back, with the
    // local path of a photo already uploaded and deleted from the phone
    it('points a local photo whose file is gone at its copy in the bucket', async () => {
        mockBucket.add('proj-1/dep-1/1-a.jpeg')
        mockRecord.cameraLocationImagePaths = [LOCAL]

        await DeploymentPhotoService.uploadPendingPhotos('dep-1', 'user-1')

        expect(mockUpload).not.toHaveBeenCalled()
        expect(mockRecord.cameraLocationImagePaths).toEqual(['proj-1/dep-1/1-a.jpeg'])
    })

    it('drops a local photo whose file is gone and that the bucket does not have', async () => {
        mockRecord.cameraLocationImagePaths = [LOCAL, 'proj-1/dep-1/0-old.jpeg']

        await DeploymentPhotoService.uploadPendingPhotos('dep-1', 'user-1')

        expect(mockUpload).not.toHaveBeenCalled()
        expect(mockRecord.cameraLocationImagePaths).toEqual(['proj-1/dep-1/0-old.jpeg'])
    })

    it('keeps a local photo whose file is gone when the bucket cannot be asked', async () => {
        mockList.mockResolvedValueOnce({ data: null, error: { message: 'Network request failed' } } as any)
        mockRecord.cameraLocationImagePaths = [LOCAL]

        await DeploymentPhotoService.uploadPendingPhotos('dep-1', 'user-1')

        expect(mockRecord.cameraLocationImagePaths).toEqual([LOCAL])
    })

    // #467: storage would take the upload, the path update would be refused,
    // and the photo would sit in the bucket with no record pointing at it
    it('uploads nothing for an account that may not change the deployment, and keeps the file', async () => {
        ;(mayChangeDeployment as jest.Mock).mockResolvedValueOnce(false)
        mockFiles.add(LOCAL)
        mockRecord.cameraLocationImagePaths = [LOCAL]

        await DeploymentPhotoService.uploadPendingPhotos('dep-1', 'user-other')

        expect(mayChangeDeployment).toHaveBeenCalledWith('user-other', expect.objectContaining({ id: 'dep-1', projectId: 'proj-1' }))
        expect(mockUpload).not.toHaveBeenCalled()
        expect(mockList).not.toHaveBeenCalled()
        expect(mockFiles.has(LOCAL)).toBe(true)
        expect(mockRecord.cameraLocationImagePaths).toEqual([LOCAL])
    })

    // #345: a project kept offline keeps the photo it uploads, so the photo
    // still shows without a signal; any other project's goes, as before
    describe('a project kept offline', () => {
        beforeEach(() => {
            ;(isProjectKept as jest.Mock).mockResolvedValue(true)
        })
        afterEach(() => {
            ;(isProjectKept as jest.Mock).mockResolvedValue(false)
        })

        it('keeps the uploaded photo as its offline copy instead of deleting it', async () => {
            mockFiles.add(LOCAL)
            mockRecord.cameraLocationImagePaths = [LOCAL]
            const pass = DeploymentPhotoService.uploadPendingPhotos('dep-1', 'user-1')
            await settle()
            mockReleaseUpload?.()
            await pass

            expect(isProjectKept).toHaveBeenCalledWith('proj-1')
            expect(keepUploadedPhoto).toHaveBeenCalledWith(LOCAL, 'proj-1/dep-1/1-a.jpeg')
            expect(mockFiles.has(`kept:${LOCAL}`)).toBe(true)
            expect(mockRecord.cameraLocationImagePaths).toEqual(['proj-1/dep-1/1-a.jpeg'])
        })

        it('deletes the uploaded photo as before when it cannot be kept', async () => {
            ;(keepUploadedPhoto as jest.Mock).mockResolvedValueOnce(false)
            mockFiles.add(LOCAL)
            mockRecord.cameraLocationImagePaths = [LOCAL]
            const pass = DeploymentPhotoService.uploadPendingPhotos('dep-1', 'user-1')
            await settle()
            mockReleaseUpload?.()
            await pass

            expect(mockFiles.has(LOCAL)).toBe(false)
            expect(mockRecord.cameraLocationImagePaths).toEqual(['proj-1/dep-1/1-a.jpeg'])
        })

        it('keeps nothing and deletes nothing when the upload fails', async () => {
            mockUpload.mockResolvedValueOnce({ error: { message: 'Network request failed' } } as any)
            mockFiles.add(LOCAL)
            mockRecord.cameraLocationImagePaths = [LOCAL]

            await DeploymentPhotoService.uploadPendingPhotos('dep-1', 'user-1')

            expect(keepUploadedPhoto).not.toHaveBeenCalled()
            expect(mockFiles.has(LOCAL)).toBe(true)
            expect(mockRecord.cameraLocationImagePaths).toEqual([LOCAL])
        })
    })

    it('deletes the uploaded photo of a project not kept offline', async () => {
        mockFiles.add(LOCAL)
        mockRecord.cameraLocationImagePaths = [LOCAL]
        const pass = DeploymentPhotoService.uploadPendingPhotos('dep-1', 'user-1')
        await settle()
        mockReleaseUpload?.()
        await pass

        expect(keepUploadedPhoto).not.toHaveBeenCalled()
        expect(mockFiles.has(LOCAL)).toBe(false)
    })
})
