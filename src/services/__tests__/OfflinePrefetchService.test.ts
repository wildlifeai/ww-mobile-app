import AsyncStorage from '@react-native-async-storage/async-storage'
import NetInfo from '@react-native-community/netinfo'
import OfflinePrefetchService, {
    firmwareFilesToRemove,
    measureOfflineFiles,
    mobileDataDownloadsAllowed,
    setMobileDataDownloadsAllowed,
    SYNC_MODE_KEY,
} from '../OfflinePrefetchService'
import AiModelService from '../AiModelService'
import FirmwareService from '../FirmwareService'
import ReferenceDataService from '../ReferenceDataService'
import { activeDeploymentPhotoPaths, firmwareKept, offlineProjects } from '../offlineChoices'
import { downloadOfflinePhoto, hasOfflinePhoto, listOfflinePhotos, offlinePhotoName, removeOfflinePhoto } from '../offlinePhotoCache'
import database from '../../database'

jest.mock('../../utils/logger', () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))
jest.mock('../../database', () => ({ __esModule: true, default: { get: jest.fn() } }))
jest.mock('../AiModelService', () => ({
    __esModule: true,
    default: {
        isDownloaded: jest.fn(),
        ensureFilesDownloaded: jest.fn(),
        cachedFiles: jest.fn(),
        deleteCachedFile: jest.fn(),
        localFilenames: jest.fn(),
    },
}))
jest.mock('../FirmwareService', () => ({
    __esModule: true,
    default: {
        isCacheHeld: jest.fn(),
        getLocalFilename: jest.fn(),
        isFirmwareDownloaded: jest.fn(),
        ensureFirmwareDownloaded: jest.fn(),
        listCachedFiles: jest.fn(),
        cachedFiles: jest.fn(),
        deleteCachedFile: jest.fn(),
    },
}))
jest.mock('../ReferenceDataService', () => ({
    __esModule: true,
    default: { getFirmwareIds: jest.fn(), getLatestFirmware: jest.fn(), getLatestHimaxByVariant: jest.fn() },
}))
// The choices themselves are tested in offlineChoices.test.ts
jest.mock('../offlineChoices', () => ({
    offlineProjects: jest.fn(),
    firmwareKept: jest.fn(),
    activeDeploymentPhotoPaths: jest.fn(),
}))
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

const models = AiModelService as jest.Mocked<typeof AiModelService>
const firmware = FirmwareService as jest.Mocked<typeof FirmwareService>
const refData = ReferenceDataService as jest.Mocked<typeof ReferenceDataService>
const projectsOnPhone = offlineProjects as jest.Mock
const softwareUpdatesKept = firmwareKept as jest.Mock
const photoPaths = activeDeploymentPhotoPaths as jest.Mock
const photoHere = hasOfflinePhoto as jest.Mock
const downloadPhoto = downloadOfflinePhoto as jest.Mock
const photosOnPhone = listOfflinePhotos as jest.Mock
const removePhoto = removeOfflinePhoto as jest.Mock

/** The same naming as FirmwareService.getLocalFilename. */
const cacheName = (fw: any) => `${fw.type}_${fw.version}_${fw.locationPath.split('/').pop()}`
const fw = (type: string, version: string, variant: string | null) => ({
    id: `${type}-${variant ?? 'none'}-${version}`,
    type,
    version,
    cameraVariant: variant,
    locationPath: `${type}/${variant ? `${variant}_` : ''}${version}_output.img`,
})

const BLE = fw('ble', '0.30.50', null)
const RP3 = fw('himax', 'B2', 'RP3')
const HM0360 = fw('himax', 'B2', 'HM0360')
const OLD_BLE = cacheName(fw('ble', '0.30.40', null))
const OLD_RP3 = cacheName(fw('himax', 'B1', 'RP3'))
const OLD_HM0360 = cacheName(fw('himax', 'B1', 'HM0360'))

const WIFI = { type: 'wifi', isConnected: true, isInternetReachable: true, details: { isConnectionExpensive: false } }
const CELLULAR = { type: 'cellular', isConnected: true, isInternetReachable: true, details: { isConnectionExpensive: true } }
const OFFLINE = { type: 'none', isConnected: false, isInternetReachable: false, details: null }
const givenConnection = (state: object) => (NetInfo.fetch as jest.Mock).mockResolvedValue(state)
const givenSyncMode = (mode: string | null) =>
    (AsyncStorage.getItem as jest.Mock).mockImplementation(async (key: string) => (key === SYNC_MODE_KEY ? mode : null))

/** The model cache names, as AiModelService.localFilenames gives them. */
const modelFiles = (m: { id: string }) => [`model_${m.id}.tfl`, `labels_${m.id}.txt`]

const RAT = { id: 'model-rat', name: 'Rat Detection', version: 'v1', modelPath: 'o/rat.tfl' }
const SKINK = { id: 'model-skink', name: 'Skink', version: 'v2', modelPath: 'o/skink.tfl' }

/** A project of this account, as offlineChoices.offlineProjects gives it. */
const project = (id: string, modelId: string | null, kept = true) => ({ id, name: id, modelId, kept })

/** The ai_models rows, as WatermelonDB would return them for the ids asked. */
function givenModels(aiModels: any[]) {
    ;(database.get as jest.Mock).mockImplementation(() => ({
        query: () => ({ fetch: async () => aiModels }),
    }))
}

describe('OfflinePrefetchService', () => {
    beforeEach(() => {
        jest.resetAllMocks()
        givenConnection(WIFI)
        givenSyncMode(null)

        projectsOnPhone.mockResolvedValue([project('p-rat', RAT.id), project('p-skink', SKINK.id), project('p-rat-2', RAT.id)])
        softwareUpdatesKept.mockResolvedValue(true)
        photoPaths.mockResolvedValue([])
        givenModels([RAT, SKINK])
        refData.getFirmwareIds.mockResolvedValue({ firmwareModelId: 7, versionNumber: 1 })
        models.isDownloaded.mockResolvedValue(false)
        models.ensureFilesDownloaded.mockResolvedValue({ modelUri: 'm', labelsUri: 'l' })
        models.localFilenames.mockImplementation(modelFiles as any)
        models.cachedFiles.mockResolvedValue([])
        models.deleteCachedFile.mockResolvedValue(true)

        refData.getLatestFirmware.mockImplementation(async (type: string) => (type === 'ble' ? BLE : RP3) as any)
        refData.getLatestHimaxByVariant.mockImplementation(async (v: string) => (v === 'RP3' ? RP3 : HM0360) as any)
        firmware.isCacheHeld.mockReturnValue(false)
        firmware.getLocalFilename.mockImplementation(cacheName as any)
        firmware.isFirmwareDownloaded.mockResolvedValue(false)
        firmware.ensureFirmwareDownloaded.mockResolvedValue('uri')
        firmware.listCachedFiles.mockResolvedValue([])
        firmware.deleteCachedFile.mockResolvedValue(true)

        photoHere.mockResolvedValue(false)
        downloadPhoto.mockResolvedValue(undefined)
        photosOnPhone.mockResolvedValue([])
        removePhoto.mockResolvedValue(undefined)
    })

    it('downloads nothing offline', async () => {
        givenConnection(OFFLINE)
        photoPaths.mockResolvedValue(['p-rat/dep-1/a.jpg'])

        const summary = await OfflinePrefetchService.runOnce('test')

        expect(summary.connection).toBe('offline')
        expect(models.ensureFilesDownloaded).not.toHaveBeenCalled()
        expect(firmware.ensureFirmwareDownloaded).not.toHaveBeenCalled()
        expect(downloadPhoto).not.toHaveBeenCalled()
        expect(firmware.deleteCachedFile).not.toHaveBeenCalled()
    })

    it('downloads each kept project model once, and not the ones already on the phone', async () => {
        models.isDownloaded.mockImplementation(async (m: any) => m.id === RAT.id)

        const summary = await OfflinePrefetchService.runOnce('test')

        expect(models.ensureFilesDownloaded).toHaveBeenCalledTimes(1)
        expect(models.ensureFilesDownloaded).toHaveBeenCalledWith(SKINK)
        expect(summary.models).toEqual({ downloaded: 1, cached: 1, failed: 0, skipped: 0 })
    })

    // #345: the cache grew with every project an account belongs to
    it('fetches only the models of the projects kept offline', async () => {
        projectsOnPhone.mockResolvedValue([project('p-rat', RAT.id, false), project('p-skink', SKINK.id, true)])
        givenModels([SKINK])

        await OfflinePrefetchService.runOnce('test')

        expect(models.ensureFilesDownloaded.mock.calls.map(([m]) => m)).toEqual([SKINK])
    })

    it('skips a model the phone cannot resolve or load, as the deployment would refuse it', async () => {
        projectsOnPhone.mockResolvedValue([project('a', RAT.id), project('b', 'model-gone'), project('c', SKINK.id)])
        refData.getFirmwareIds.mockImplementation(async (m: any) => {
            if (m.id === SKINK.id) throw new Error('no version_number')
            return { firmwareModelId: 7, versionNumber: 1 }
        })

        const summary = await OfflinePrefetchService.runOnce('test')

        expect(models.ensureFilesDownloaded).toHaveBeenCalledTimes(1)
        expect(models.ensureFilesDownloaded).toHaveBeenCalledWith(RAT)
        expect(summary.models.skipped).toBe(2)
    })

    it('keeps going quietly past a model that fails to download', async () => {
        models.ensureFilesDownloaded.mockRejectedValueOnce(new Error('Network request failed'))

        const summary = await OfflinePrefetchService.runOnce('test')

        expect(models.ensureFilesDownloaded).toHaveBeenCalledTimes(2)
        expect(summary.models).toEqual({ downloaded: 1, cached: 0, failed: 1, skipped: 0 })
        expect(firmware.ensureFirmwareDownloaded).toHaveBeenCalled()
    })

    it('fetches the latest BLE image and one Himax image per camera variant, then removes the older ones', async () => {
        firmware.listCachedFiles.mockResolvedValue([OLD_BLE, OLD_RP3, OLD_HM0360, cacheName(RP3)])
        firmware.isFirmwareDownloaded.mockImplementation(async (f: any) => f === RP3)

        const summary = await OfflinePrefetchService.runOnce('test')

        // RP3 is already here, so only BLE and HM0360 are fetched
        expect(firmware.ensureFirmwareDownloaded.mock.calls.map(([f]) => f)).toEqual([BLE, HM0360])
        expect(firmware.deleteCachedFile.mock.calls.map(([f]) => f).sort()).toEqual([OLD_BLE, OLD_HM0360, OLD_RP3].sort())
        expect(summary.firmware).toEqual({ downloaded: 2, cached: 1, failed: 0, skipped: 0 })
    })

    it('keeps the older image of a variant whose new image did not arrive', async () => {
        firmware.listCachedFiles.mockResolvedValue([OLD_RP3, OLD_HM0360])
        firmware.ensureFirmwareDownloaded.mockImplementation(async (f: any) => {
            if (f === HM0360) throw new Error('Network request failed')
            return 'uri'
        })

        await OfflinePrefetchService.runOnce('test')

        expect(firmware.deleteCachedFile).toHaveBeenCalledWith(OLD_RP3)
        expect(firmware.deleteCachedFile).not.toHaveBeenCalledWith(OLD_HM0360)
    })

    it('neither fetches nor removes firmware while an update holds the cache', async () => {
        firmware.isCacheHeld.mockReturnValue(true)
        firmware.listCachedFiles.mockResolvedValue([OLD_BLE])

        await OfflinePrefetchService.runOnce('test')

        expect(firmware.ensureFirmwareDownloaded).not.toHaveBeenCalled()
        expect(firmware.deleteCachedFile).not.toHaveBeenCalled()
        // Models are unaffected by a firmware update
        expect(models.ensureFilesDownloaded).toHaveBeenCalled()
    })

    describe('Software updates switched off (#345)', () => {
        beforeEach(() => softwareUpdatesKept.mockResolvedValue(false))

        it('fetches no firmware and removes the images on the phone', async () => {
            firmware.listCachedFiles.mockResolvedValue([cacheName(BLE), cacheName(RP3)])

            const summary = await OfflinePrefetchService.runOnce('test')

            expect(firmware.ensureFirmwareDownloaded).not.toHaveBeenCalled()
            expect(firmware.deleteCachedFile.mock.calls.map(([f]) => f)).toEqual([cacheName(BLE), cacheName(RP3)])
            expect(summary.removed).toEqual([cacheName(BLE), cacheName(RP3)])
            // The models still come
            expect(models.ensureFilesDownloaded).toHaveBeenCalled()
        })

        it('leaves an image an update is using, as FirmwareService refuses to delete it', async () => {
            firmware.listCachedFiles.mockResolvedValue([cacheName(BLE)])
            firmware.deleteCachedFile.mockResolvedValue(false)

            const summary = await OfflinePrefetchService.runOnce('test')

            expect(summary.removed).toEqual([])
        })
    })

    describe('removing what is not kept (#345)', () => {
        const RAT_FILES = modelFiles(RAT).map(name => ({ name, size: 10 }))
        const SKINK_FILES = modelFiles(SKINK).map(name => ({ name, size: 10 }))

        it('removes the model files no kept project uses, and keeps a model a kept project shares', async () => {
            // Two projects use the rat model and one of them is still kept
            projectsOnPhone.mockResolvedValue([project('p-rat', RAT.id, false), project('p-rat-2', RAT.id, true), project('p-skink', SKINK.id, false)])
            givenModels([RAT])
            models.cachedFiles.mockResolvedValue([...RAT_FILES, ...SKINK_FILES, { name: 'model_x.tfl.part', size: 3 }])

            const summary = await OfflinePrefetchService.runOnce('test')

            expect(models.deleteCachedFile.mock.calls.map(([f]) => f)).toEqual([...modelFiles(SKINK), 'model_x.tfl.part'])
            expect(summary.removed).toEqual(expect.arrayContaining(modelFiles(SKINK)))
        })

        it('leaves a model file a running Start Monitoring holds, for the next pass', async () => {
            projectsOnPhone.mockResolvedValue([project('p-skink', SKINK.id, false)])
            givenModels([])
            models.cachedFiles.mockResolvedValue(SKINK_FILES)
            // AiModelService refuses while syncAiModel holds the cache
            models.deleteCachedFile.mockResolvedValue(false)

            const held = await OfflinePrefetchService.runOnce('test')
            expect(held.removed).toEqual([])

            models.deleteCachedFile.mockResolvedValue(true)
            const after = await OfflinePrefetchService.runOnce('test')
            expect(after.removed).toEqual(modelFiles(SKINK))
        })

        it('removes even offline, where a switch in Settings is applied at once', async () => {
            givenConnection(OFFLINE)
            projectsOnPhone.mockResolvedValue([project('p-skink', SKINK.id, false)])
            givenModels([])
            models.cachedFiles.mockResolvedValue(SKINK_FILES)
            photosOnPhone.mockResolvedValue([{ name: offlinePhotoName('p-skink/dep-1/a.jpg'), size: 5 }])

            const summary = await OfflinePrefetchService.runOnce('test')

            expect(summary.removed).toEqual([...modelFiles(SKINK), offlinePhotoName('p-skink/dep-1/a.jpg')])
        })

        it('removes the photo copies of deployments no longer kept, and keeps the kept ones', async () => {
            photoPaths.mockResolvedValue(['p-rat/dep-1/kept.jpg'])
            photosOnPhone.mockResolvedValue([
                { name: offlinePhotoName('p-rat/dep-1/kept.jpg'), size: 5 },
                { name: offlinePhotoName('p-skink/dep-2/gone.jpg'), size: 5 },
            ])
            photoHere.mockResolvedValue(true)

            await OfflinePrefetchService.runOnce('test')

            expect(removePhoto.mock.calls.map(([name]) => name)).toEqual([offlinePhotoName('p-skink/dep-2/gone.jpg')])
        })

        it('leaves the model and photo caches alone when no project of this account is on the phone', async () => {
            projectsOnPhone.mockResolvedValue([])
            models.cachedFiles.mockResolvedValue(RAT_FILES)
            photosOnPhone.mockResolvedValue([{ name: 'p-rat_dep-1_a.jpg', size: 5 }])

            await OfflinePrefetchService.runOnce('test')

            expect(models.deleteCachedFile).not.toHaveBeenCalled()
            expect(removePhoto).not.toHaveBeenCalled()
            expect(models.ensureFilesDownloaded).not.toHaveBeenCalled()
        })

        it('tells a screen that files went, so its sizes follow', async () => {
            projectsOnPhone.mockResolvedValue([project('p-skink', SKINK.id, false)])
            givenModels([])
            models.cachedFiles.mockResolvedValue(SKINK_FILES)
            const listener = jest.fn()
            const unsubscribe = OfflinePrefetchService.subscribe(listener)

            await OfflinePrefetchService.runOnce('test')
            unsubscribe()

            expect(listener).toHaveBeenCalled()
        })
    })

    describe('site photos (#345)', () => {
        it('downloads copies of the kept projects\' active deployment photos it does not have', async () => {
            photoPaths.mockResolvedValue(['p-rat/dep-1/a.jpg', 'p-rat/dep-1/b.jpg'])
            photoHere.mockImplementation(async (path: string) => path.endsWith('a.jpg'))

            const summary = await OfflinePrefetchService.runOnce('test')

            expect(photoPaths).toHaveBeenCalledWith(['p-rat', 'p-skink', 'p-rat-2'])
            expect(downloadPhoto.mock.calls.map(([path]) => path)).toEqual(['p-rat/dep-1/b.jpg'])
            expect(summary.photos).toEqual({ downloaded: 1, cached: 1, failed: 0, skipped: 0 })
        })

        it('asks only for the photos of the kept projects', async () => {
            projectsOnPhone.mockResolvedValue([project('p-rat', RAT.id, true), project('p-skink', SKINK.id, false)])

            await OfflinePrefetchService.runOnce('test')

            expect(photoPaths).toHaveBeenCalledWith(['p-rat'])
        })

        it('keeps going quietly past a photo that fails to download', async () => {
            photoPaths.mockResolvedValue(['p-rat/dep-1/a.jpg', 'p-rat/dep-1/b.jpg'])
            downloadPhoto.mockRejectedValueOnce(new Error('Network request failed'))

            const summary = await OfflinePrefetchService.runOnce('test')

            expect(downloadPhoto).toHaveBeenCalledTimes(2)
            expect(summary.photos).toEqual({ downloaded: 1, cached: 0, failed: 1, skipped: 0 })
        })
    })

    describe('the mobile data switch, for each kind of download', () => {
        beforeEach(() => {
            photoPaths.mockResolvedValue(['p-rat/dep-1/a.jpg'])
        })

        it.each([null, 'auto'])('uses mobile data while the Settings switch is on (stored %p)', async mode => {
            givenConnection(CELLULAR)
            givenSyncMode(mode)

            const summary = await OfflinePrefetchService.runOnce('test')

            expect(summary.connection).toBe('ok')
            expect(models.ensureFilesDownloaded).toHaveBeenCalled()
            expect(firmware.ensureFirmwareDownloaded).toHaveBeenCalled()
            expect(downloadPhoto).toHaveBeenCalled()
        })

        // 'ask' is left from the three sync choices the switch replaced (#573)
        it.each(['wifi', 'ask'])('fetches nothing on mobile data while the switch is off (stored %p)', async mode => {
            givenConnection(CELLULAR)
            givenSyncMode(mode)

            const summary = await OfflinePrefetchService.runOnce('test')

            expect(summary.connection).toBe('metered')
            expect(models.ensureFilesDownloaded).not.toHaveBeenCalled()
            expect(firmware.ensureFirmwareDownloaded).not.toHaveBeenCalled()
            expect(downloadPhoto).not.toHaveBeenCalled()
        })

        it('still fetches on Wi-Fi while the switch is off', async () => {
            givenSyncMode('wifi')

            const summary = await OfflinePrefetchService.runOnce('test')

            expect(summary.connection).toBe('ok')
            expect(models.ensureFilesDownloaded).toHaveBeenCalled()
            expect(firmware.ensureFirmwareDownloaded).toHaveBeenCalled()
            expect(downloadPhoto).toHaveBeenCalled()
        })

        it('stops the photos when the phone moves to mobile data with the switch off', async () => {
            givenSyncMode('wifi')
            photoPaths.mockResolvedValue(['p-rat/dep-1/a.jpg', 'p-rat/dep-1/b.jpg'])
            downloadPhoto.mockImplementationOnce(async () => { givenConnection(CELLULAR) })

            await OfflinePrefetchService.runOnce('test')

            expect(downloadPhoto).toHaveBeenCalledTimes(1)
        })
    })

    it('runs one pass at a time and goes round once more for a request made during it', async () => {
        const gate: { release?: () => void } = {}
        models.ensureFilesDownloaded.mockImplementationOnce(() => new Promise(resolve => {
            gate.release = () => resolve({ modelUri: 'm', labelsUri: 'l' })
        }))
        const runOnce = jest.spyOn(OfflinePrefetchService, 'runOnce')

        OfflinePrefetchService.request('sync')
        // Until the first pass is waiting on its first download
        for (let i = 0; i < 100 && !gate.release; i++) await Promise.resolve()
        OfflinePrefetchService.request('reference data')
        OfflinePrefetchService.request('sync')
        gate.release?.()
        await OfflinePrefetchService.whenIdle()

        expect(runOnce.mock.calls.map(([reason]) => reason)).toEqual(['sync', 'sync'])
    })
})

describe('measureOfflineFiles, the sizes Settings shows (#345)', () => {
    beforeEach(() => {
        jest.resetAllMocks()
        models.localFilenames.mockImplementation(modelFiles as any)
    })

    it('gives each project its model and photo copies, Software updates the firmware, and a total of every file once', async () => {
        givenModels([RAT])
        models.cachedFiles.mockResolvedValue([
            { name: 'model_model-rat.tfl', size: 1000 },
            { name: 'labels_model-rat.txt', size: 10 },
            // A leftover the next pass removes still takes space
            { name: 'model_model-old.tfl', size: 500 },
        ])
        firmware.cachedFiles.mockResolvedValue([{ name: 'ble_a', size: 2000 }, { name: 'himax_b', size: 3000 }])
        photosOnPhone.mockResolvedValue([
            { name: offlinePhotoName('p1/dep-1/a.jpg'), size: 100 },
            { name: offlinePhotoName('p3/dep-3/b.jpg'), size: 200 },
        ])

        const sizes = await measureOfflineFiles([project('p1', RAT.id), project('p2', RAT.id), project('p3', null, false)])

        expect(sizes).toEqual({
            firmware: 5000,
            // The rat model shows under both projects that use it
            projects: { p1: 1110, p2: 1010, p3: 200 },
            total: 1510 + 5000 + 300,
        })
    })

    it('is all zeros on a phone that keeps nothing', async () => {
        givenModels([])
        models.cachedFiles.mockResolvedValue([])
        firmware.cachedFiles.mockResolvedValue([])
        photosOnPhone.mockResolvedValue([])

        await expect(measureOfflineFiles([project('p1', null, false)])).resolves.toEqual({ firmware: 0, projects: { p1: 0 }, total: 0 })
    })
})

describe('the mobile data switch in Settings', () => {
    it('reads as on when nothing is stored or the store fails, as before the switch', async () => {
        givenSyncMode(null)
        await expect(mobileDataDownloadsAllowed()).resolves.toBe(true)

        ;(AsyncStorage.getItem as jest.Mock).mockRejectedValue(new Error('storage unavailable'))
        await expect(mobileDataDownloadsAllowed()).resolves.toBe(true)
    })

    it('stores on and off as the old sync modes, so an older build reads the same choice', async () => {
        await setMobileDataDownloadsAllowed(false)
        await setMobileDataDownloadsAllowed(true)

        expect((AsyncStorage.setItem as jest.Mock).mock.calls).toEqual([[SYNC_MODE_KEY, 'wifi'], [SYNC_MODE_KEY, 'auto']])
    })
})

describe('firmwareFilesToRemove', () => {
    const targets = [
        { filename: 'ble_0.30.50_0.30.50_app.zip', type: 'ble', variant: null },
        { filename: 'himax_B2_RP3_B2_output.img', type: 'himax', variant: 'RP3' },
        { filename: 'himax_B2_HM0360_B2_output.img', type: 'himax', variant: 'HM0360' },
    ]
    const all = new Set(targets.map(t => t.filename))

    it('never removes a target, or a file of a type it does not manage', () => {
        const files = [...all, 'config_1_CONFIG.TXT', 'notes.txt']
        expect(firmwareFilesToRemove(files, targets, all)).toEqual([])
    })

    it('removes an older image of a variant once the new one is complete', () => {
        const complete = new Set(['himax_B2_RP3_B2_output.img'])
        expect(firmwareFilesToRemove(['himax_B1_RP3_B1_output.img', 'himax_B1_HM0360_B1_output.img'], targets, complete))
            .toEqual(['himax_B1_RP3_B1_output.img'])
    })

    it('keeps a Himax image of unknown variant until both new images are complete', () => {
        const legacy = 'himax_A9_A9_output.img'
        expect(firmwareFilesToRemove([legacy], targets, new Set(['himax_B2_RP3_B2_output.img']))).toEqual([])
        expect(firmwareFilesToRemove([legacy], targets, all)).toEqual([legacy])
    })
})
