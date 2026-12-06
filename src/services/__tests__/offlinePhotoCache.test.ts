import * as FileSystem from 'expo-file-system/legacy'
import NetInfo from '@react-native-community/netinfo'
import OfflinePrefetchService from '../OfflinePrefetchService'
import AiModelService from '../AiModelService'
import { activeDeploymentPhotoPaths, firmwareKept, offlineProjects } from '../offlineChoices'
import {
    downloadOfflinePhoto,
    hasOfflinePhoto,
    keepUploadedPhoto,
    listOfflinePhotos,
    offlinePhotoName,
    offlinePhotoUri,
} from '../offlinePhotoCache'
import { getSupabaseClient } from '../supabase'

jest.mock('../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))
jest.mock('../../database', () => ({
    __esModule: true,
    default: { get: () => ({ query: () => ({ fetch: async () => [] }) }) },
}))
jest.mock('../AiModelService', () => ({
    __esModule: true,
    default: { cachedFiles: jest.fn(), deleteCachedFile: jest.fn(), localFilenames: jest.fn() },
}))
jest.mock('../FirmwareService', () => ({ __esModule: true, default: { listCachedFiles: jest.fn(), deleteCachedFile: jest.fn() } }))
jest.mock('../ReferenceDataService', () => ({ __esModule: true, default: {} }))
jest.mock('../offlineChoices', () => ({
    offlineProjects: jest.fn(),
    firmwareKept: jest.fn(),
    activeDeploymentPhotoPaths: jest.fn(),
}))
// '../supabase', 'expo-file-system/legacy' and NetInfo are mocked globally

const fs = FileSystem as jest.Mocked<typeof FileSystem>
const DOCS = FileSystem.documentDirectory
const PENDING = `${DOCS}deployment-photos/1-a.jpeg`

/** The phone's files, by URI, with their sizes. */
const files = new Map<string, number>()

function givenFileSystem() {
    fs.getInfoAsync.mockImplementation(async (uri: string) => {
        if (uri.endsWith('/')) return { exists: [...files.keys()].some(f => f.startsWith(uri)), isDirectory: true, uri } as any
        return (files.has(uri) ? { exists: true, isDirectory: false, size: files.get(uri), uri } : { exists: false, isDirectory: false, uri }) as any
    })
    fs.readDirectoryAsync.mockImplementation(async (dir: string) =>
        [...files.keys()].filter(f => f.startsWith(dir) && !f.slice(dir.length).includes('/')).map(f => f.slice(dir.length)))
    fs.deleteAsync.mockImplementation(async (uri: string) => {
        for (const f of [...files.keys()]) if (f === uri || (uri.endsWith('/') && f.startsWith(uri))) files.delete(f)
    })
    fs.moveAsync.mockImplementation(async ({ from, to }: { from: string, to: string }) => {
        if (!files.has(from)) throw new Error(`No file ${from}`)
        files.set(to, files.get(from)!)
        files.delete(from)
    })
    fs.makeDirectoryAsync.mockResolvedValue(undefined as any)
}

describe('offlinePhotoCache (#345)', () => {
    let createSignedUrl: jest.Mock

    beforeEach(() => {
        jest.resetAllMocks()
        files.clear()
        givenFileSystem()
        createSignedUrl = jest.fn(async () => ({ data: { signedUrl: 'https://storage/signed' }, error: null }))
        ;(getSupabaseClient as jest.Mock).mockReturnValue({ storage: { from: () => ({ createSignedUrl }) } })
    })

    it('names a copy after its bucket path, so it starts with the project id', () => {
        expect(offlinePhotoName('proj-1/dep-1/1-a.jpeg')).toBe('proj-1_dep-1_1-a.jpeg')
        expect(offlinePhotoUri('proj-1/dep-1/1 a?.jpeg')).toBe(`${DOCS}offline-photos/proj-1_dep-1_1_a_.jpeg`)
    })

    it('moves an uploaded photo to its copy instead of deleting it', async () => {
        files.set(PENDING, 300)

        await expect(keepUploadedPhoto(PENDING, 'proj-1/dep-1/1-a.jpeg')).resolves.toBe(true)

        expect(files.has(PENDING)).toBe(false)
        await expect(hasOfflinePhoto('proj-1/dep-1/1-a.jpeg')).resolves.toBe(true)
        await expect(listOfflinePhotos()).resolves.toEqual([{ name: 'proj-1_dep-1_1-a.jpeg', size: 300 }])
    })

    it('says so when the photo cannot be moved, so the caller deletes it as before', async () => {
        await expect(keepUploadedPhoto(PENDING, 'proj-1/dep-1/1-a.jpeg')).resolves.toBe(false)
    })

    it('downloads a copy through a .part file, and keeps no error page', async () => {
        fs.downloadAsync.mockImplementation(async (_url: string, to: string) => {
            files.set(to, 500)
            return { uri: to, status: 200 } as any
        })
        await downloadOfflinePhoto('proj-1/dep-1/b.jpg')
        expect(createSignedUrl).toHaveBeenCalledWith('proj-1/dep-1/b.jpg', 60)
        expect(fs.downloadAsync).toHaveBeenCalledWith('https://storage/signed', `${offlinePhotoUri('proj-1/dep-1/b.jpg')}.part`)
        await expect(listOfflinePhotos()).resolves.toEqual([{ name: 'proj-1_dep-1_b.jpg', size: 500 }])

        fs.downloadAsync.mockImplementation(async (_url: string, to: string) => {
            files.set(to, 120)
            return { uri: to, status: 400 } as any
        })
        await expect(downloadOfflinePhoto('proj-1/dep-1/c.jpg')).rejects.toThrow('HTTP 400')
        await expect(listOfflinePhotos()).resolves.toEqual([{ name: 'proj-1_dep-1_b.jpg', size: 500 }])
    })

    describe('switching a project off', () => {
        beforeEach(() => {
            ;(NetInfo.fetch as jest.Mock).mockResolvedValue({ type: 'none', isConnected: false, isInternetReachable: false, details: null })
            ;(offlineProjects as jest.Mock).mockResolvedValue([{ id: 'proj-1', name: 'Kea', modelId: null, kept: false }])
            ;(firmwareKept as jest.Mock).mockResolvedValue(true)
            ;(activeDeploymentPhotoPaths as jest.Mock).mockResolvedValue([])
            ;(AiModelService.cachedFiles as jest.Mock).mockResolvedValue([])
        })

        it('removes its photo copies at once, offline too, and never a photo not yet uploaded', async () => {
            files.set(`${DOCS}offline-photos/proj-1_dep-1_b.jpg`, 500)
            files.set(PENDING, 300)

            await OfflinePrefetchService.runOnce('Settings, Offline')

            await expect(listOfflinePhotos()).resolves.toEqual([])
            expect(files.has(PENDING)).toBe(true)
        })
    })
})
