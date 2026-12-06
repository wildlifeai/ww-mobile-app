import { DeploymentPhotoService } from '../DeploymentPhotoService'
import { hasOfflinePhoto } from '../offlinePhotoCache'

const mockCreateSignedUrl = jest.fn(async (path: string) => ({ data: { signedUrl: `https://storage/signed/${path}` }, error: null }))

jest.mock('../../database', () => ({ __esModule: true, default: {} }))
jest.mock('../SupabaseSyncService', () => ({ __esModule: true, default: { debouncedSync: jest.fn() } }))
jest.mock('../DeploymentService', () => ({ prepareDeploymentUpdate: jest.fn() }))
jest.mock('../deploymentAccess', () => ({ mayChangeDeployment: jest.fn() }))
jest.mock('../offlineChoices', () => ({ isProjectKept: jest.fn() }))
jest.mock('../supabase', () => ({ getSupabaseClient: () => ({ storage: { from: () => ({ createSignedUrl: mockCreateSignedUrl }) } }) }))
jest.mock('../offlinePhotoCache', () => ({
    hasOfflinePhoto: jest.fn(),
    offlinePhotoUri: (path: string) => `file:///docs/offline-photos/${path.replace(/\//g, '_')}`,
    keepUploadedPhoto: jest.fn(),
}))
jest.mock('../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))

const copyHere = hasOfflinePhoto as jest.Mock

/**
 * #345: the photos of a deployment of a project kept offline show without a
 * signal, from the copy on the phone; any other uploaded photo is still a
 * signed URL, which needs a connection.
 */
describe('DeploymentPhotoService.getDisplayUrl', () => {
    it('shows the copy on the phone for a photo kept offline, without asking the server', async () => {
        copyHere.mockResolvedValue(true)

        await expect(DeploymentPhotoService.getDisplayUrl('proj-1/dep-1/a.jpg')).resolves.toBe('file:///docs/offline-photos/proj-1_dep-1_a.jpg')
        expect(mockCreateSignedUrl).not.toHaveBeenCalled()
    })

    it('signs a URL for an uploaded photo with no copy, as before', async () => {
        copyHere.mockResolvedValue(false)

        await expect(DeploymentPhotoService.getDisplayUrl('proj-1/dep-1/a.jpg')).resolves.toBe('https://storage/signed/proj-1/dep-1/a.jpg')
    })

    it('still signs a URL when the copy cannot be checked', async () => {
        copyHere.mockRejectedValue(new Error('disk error'))

        await expect(DeploymentPhotoService.getDisplayUrl('proj-1/dep-1/a.jpg')).resolves.toBe('https://storage/signed/proj-1/dep-1/a.jpg')
    })

    it('shows a photo not yet uploaded from its own file', async () => {
        await expect(DeploymentPhotoService.getDisplayUrl('file:///docs/deployment-photos/1-a.jpeg')).resolves.toBe('file:///docs/deployment-photos/1-a.jpeg')
        expect(copyHere).not.toHaveBeenCalled()
    })
})
