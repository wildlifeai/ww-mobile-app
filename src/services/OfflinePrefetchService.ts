/**
 * OfflinePrefetchService
 *
 * Puts the files a field visit needs on the phone while it still has a
 * connection (#333), and only the ones chosen in Settings, Offline (#345):
 * the AI model of each project kept there, copies of the uploaded site photos
 * of its active deployments, and, unless Software updates is off, the latest
 * BLE (nRF) firmware and the latest Himax image for each camera variant. What
 * is not kept is removed. The deployment pipeline and the firmware update
 * read the same caches they always have, `AiModelService.ensureFilesDownloaded`
 * and `FirmwareService.ensureFirmwareDownloaded`, and the photo strip reads the
 * copies through `DeploymentPhotoService.getDisplayUrl`, so none of them needs
 * a signal in the field once this has run.
 *
 * Until this existed a model's files were fetched only during a deployment, so
 * the first deployment of a model somewhere without signal ran without it.
 *
 * Runs after a successful sync and after each change in Settings, Offline, in
 * the background, one file at a time. It never throws and never blocks its
 * caller. Removing needs no connection and runs first; downloading does nothing
 * offline, nor on mobile data while Settings keeps downloads to Wi-Fi, and keeps
 * its failures to a warning: the next sync tries again. It never removes a file
 * a running flow holds, nor a photo not yet uploaded, and never starts a
 * firmware update.
 */

import NetInfo from '@react-native-community/netinfo'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { Q } from '@nozbe/watermelondb'
import database from '../database'
import AiModel from '../database/models/AiModel'
import Firmware from '../database/models/Firmware'
import AiModelService from './AiModelService'
import FirmwareService from './FirmwareService'
import ReferenceDataService from './ReferenceDataService'
import { activeDeploymentPhotoPaths, firmwareKept, OfflineProject, offlineProjects } from './offlineChoices'
import {
    downloadOfflinePhoto,
    hasOfflinePhoto,
    isPhotoOfProject,
    listOfflinePhotos,
    offlinePhotoName,
    removeOfflinePhoto,
} from './offlinePhotoCache'
import { totalSize } from '../utils/cacheFiles'
import { log, logWarn } from '../utils/logger'

/**
 * Where Settings keeps its "Download offline files on mobile data" switch, on
 * by default. The key and values are those of the three sync choices it
 * replaced (#573), so an earlier choice carries over: 'auto', or nothing, is
 * on, and 'wifi' or 'ask' is off. The switch writes 'auto' or 'wifi'.
 */
export const SYNC_MODE_KEY = '@settings_sync_mode'

/** Whether the pre-download may use mobile data. An unreadable setting reads as on, the default. */
export async function mobileDataDownloadsAllowed(): Promise<boolean> {
    try {
        return ((await AsyncStorage.getItem(SYNC_MODE_KEY)) ?? 'auto') === 'auto'
    } catch {
        return true
    }
}

export async function setMobileDataDownloadsAllowed(allowed: boolean): Promise<void> {
    await AsyncStorage.setItem(SYNC_MODE_KEY, allowed ? 'auto' : 'wifi')
}

const TAG = '[OfflineCache]'
const HIMAX_VARIANTS = ['RP3', 'HM0360'] as const

type Connection = 'ok' | 'offline' | 'metered'

interface Tally { downloaded: number; cached: number; failed: number; skipped: number }

export interface PrefetchSummary {
    connection: Connection
    models: Tally
    firmware: Tally
    photos: Tally
    removed: string[]
}

/** What a pass keeps, from the choices in Settings, Offline. */
interface Plan {
    /**
     * The models and photos of the kept projects, or null to leave both caches
     * alone: nobody is signed in, or no project of theirs is on the phone yet
     * (a first sync before the roles), and removing everything then would only
     * fetch it again.
     */
    files: {
        /** The kept projects' model ids, in order, and the rows the phone has for them */
        modelIds: string[]
        models: Map<string, AiModel>
        /** The bucket paths of the uploaded site photos of their active deployments */
        photoPaths: string[]
    } | null
    firmware: boolean
}

/** A firmware image the pre-download keeps on the phone. */
export interface FirmwareTarget {
    filename: string
    type: string
    variant: string | null
}

/** What Settings, Offline shows: the bytes each item takes on the phone, and all of them. */
export interface OfflineSizes {
    firmware: number
    /** By project id: its model's files and its photo copies */
    projects: Record<string, number>
    /** Everything in the model, firmware and photo caches, each file counted once */
    total: number
}

/**
 * The cached firmware files that are older versions of a target and can go.
 *
 * The firmware table keeps one active row per type and camera variant, so an
 * older image has usually lost its row by the time this runs and is known only
 * by its file name. The Himax name carries the variant (`himax_<version>_RP3_…`,
 * from the upload's storage path), so an older image is removed only once the
 * newer image of the same variant is complete. A file whose variant cannot be
 * told waits until every image of its type is complete. Files of a type with no
 * target are left alone.
 */
export function firmwareFilesToRemove(
    files: string[],
    targets: FirmwareTarget[],
    complete: Set<string>,
): string[] {
    const keep = new Set(targets.map(t => t.filename))
    const isComplete = (group: FirmwareTarget[]) => group.length > 0 && group.every(t => complete.has(t.filename))

    return files.filter(file => {
        if (keep.has(file)) return false
        const sameType = targets.filter(t => file.startsWith(`${sanitize(t.type)}_`))
        if (sameType.length === 0) return false
        const variant = HIMAX_VARIANTS.find(v => sameType.some(t => t.variant === v) && file.includes(`_${v}_`))
        const sameSlot = variant ? sameType.filter(t => t.variant === variant) : sameType
        return isComplete(sameSlot)
    })
}

/** The same sanitising `FirmwareService.getLocalFilename` applies to the type. */
function sanitize(type: string): string {
    return type.replace(/[^a-zA-Z0-9.-]/g, '_')
}

async function checkConnection(): Promise<Connection> {
    const state = await NetInfo.fetch()
    if (state.isConnected !== true || state.isInternetReachable === false) return 'offline'
    const metered = state.type === 'cellular' || (state.details as { isConnectionExpensive?: boolean } | null)?.isConnectionExpensive === true
    if (!metered) return 'ok'
    return (await mobileDataDownloadsAllowed()) ? 'ok' : 'metered'
}

function describeFirmware(fw: Firmware): string {
    return `${fw.type}${fw.cameraVariant ? ` ${fw.cameraVariant}` : ''} firmware ${fw.version}`
}

async function modelRows(modelIds: string[]): Promise<AiModel[]> {
    if (modelIds.length === 0) return []
    return database.get<AiModel>('ai_models').query(Q.where('id', Q.oneOf(modelIds))).fetch()
}

const uniqueModelIds = (projects: OfflineProject[]): string[] =>
    Array.from(new Set(projects.map(p => p.modelId).filter((id): id is string => !!id)))

/**
 * The space Settings, Offline shows: Software updates is the firmware cache,
 * a project its model's files (counted under each project that uses the
 * model) and its photo copies, and the total every file in the three caches
 * once, a leftover the next pass removes included.
 */
export async function measureOfflineFiles(projects: OfflineProject[]): Promise<OfflineSizes> {
    const [modelFiles, firmwareFiles, photoFiles, models] = await Promise.all([
        AiModelService.cachedFiles(),
        FirmwareService.cachedFiles(),
        listOfflinePhotos(),
        modelRows(uniqueModelIds(projects)),
    ])
    const fileSize = new Map(modelFiles.map(f => [f.name, f.size]))
    const modelBytes = new Map(models.map(m => [
        m.id,
        AiModelService.localFilenames(m).reduce((sum, name) => sum + (fileSize.get(name) ?? 0), 0),
    ]))

    const sizes: Record<string, number> = {}
    for (const project of projects) {
        const model = project.modelId ? modelBytes.get(project.modelId) ?? 0 : 0
        sizes[project.id] = model + totalSize(photoFiles.filter(f => isPhotoOfProject(f.name, project.id)))
    }
    return {
        firmware: totalSize(firmwareFiles),
        projects: sizes,
        total: totalSize(modelFiles) + totalSize(firmwareFiles) + totalSize(photoFiles),
    }
}

class OfflinePrefetchService {
    private running: Promise<void> | null = null
    private pendingReason: string | null = null
    private listeners = new Set<() => void>()

    /**
     * Starts a pass in the background, or asks the one already running to go
     * round once more when it finishes. Returns at once and never throws, so a
     * caller can fire it from the end of a sync or a switch in Settings.
     */
    request(reason: string): void {
        if (this.running) {
            this.pendingReason = reason
            return
        }
        this.running = this.drain(reason)
    }

    /** Resolves when no pass is running. For tests, and for anything that has to wait. */
    whenIdle(): Promise<void> {
        return this.running ?? Promise.resolve()
    }

    /** Called after each file lands on the phone or a pass removes files, so a screen can refresh what it shows. */
    subscribe(listener: () => void): () => void {
        this.listeners.add(listener)
        return () => { this.listeners.delete(listener) }
    }

    private notify(): void {
        for (const listener of this.listeners) {
            try {
                listener()
            } catch (e) {
                logWarn(`${TAG} A listener failed:`, e)
            }
        }
    }

    private async drain(reason: string): Promise<void> {
        let next: string | null = reason
        try {
            while (next) {
                this.pendingReason = null
                await this.runOnce(next)
                next = this.pendingReason
            }
        } finally {
            this.running = null
        }
    }

    /** One pass: what is no longer kept goes, then models, firmware and photos come. Never throws. */
    async runOnce(reason: string): Promise<PrefetchSummary> {
        const tally = (): Tally => ({ downloaded: 0, cached: 0, failed: 0, skipped: 0 })
        const summary: PrefetchSummary = {
            connection: 'offline',
            models: tally(),
            firmware: tally(),
            photos: tally(),
            removed: [],
        }
        try {
            const plan = await this.plan()
            await this.removeWhatIsNotKept(plan, summary)

            summary.connection = await checkConnection()
            if (summary.connection === 'offline') {
                log(`${TAG} Offline, nothing to fetch (${reason})`)
                return summary
            }
            if (summary.connection === 'metered') {
                log(`${TAG} On mobile data and Settings keeps downloads to Wi-Fi, nothing fetched (${reason})`)
                return summary
            }

            log(`${TAG} Checking models, firmware and site photos for offline use (${reason})`)
            if (await this.prefetchModels(plan, summary) && await this.prefetchFirmware(plan, summary)) {
                await this.prefetchPhotos(plan, summary)
            }

            const { models: m, firmware: f, photos: p } = summary
            log(`${TAG} Done: models ${m.downloaded} downloaded, ${m.cached} already here, ${m.failed} failed, ${m.skipped} skipped; ` +
                `firmware ${f.downloaded} downloaded, ${f.cached} already here, ${f.failed} failed; ` +
                `photos ${p.downloaded} downloaded, ${p.cached} already here, ${p.failed} failed; ${summary.removed.length} file(s) removed`)
        } catch (e) {
            logWarn(`${TAG} Stopped:`, e)
        }
        return summary
    }

    /**
     * The choices in Settings, Offline, applied to the projects this account
     * belongs to on the phone (`offlineChoices.offlineProjects`).
     */
    private async plan(): Promise<Plan> {
        const [projects, firmware] = await Promise.all([offlineProjects(), firmwareKept()])
        if (projects.length === 0) return { files: null, firmware }

        const kept = projects.filter(p => p.kept)
        const modelIds = uniqueModelIds(kept)
        const [models, photoPaths] = await Promise.all([
            modelRows(modelIds),
            activeDeploymentPhotoPaths(kept.map(p => p.id)),
        ])
        return { files: { modelIds, models: new Map(models.map(m => [m.id, m])), photoPaths }, firmware }
    }

    /**
     * Removes the model files no kept project uses, the photo copies of
     * deployments not kept, and, with Software updates off, the firmware
     * images. A model file a flow holds or a download is writing stays for the
     * next pass, as does firmware an update holds. Photos not yet uploaded are
     * not in the photo cache, so they are never touched.
     */
    private async removeWhatIsNotKept(plan: Plan, summary: PrefetchSummary): Promise<void> {
        if (plan.files) {
            const keepModels = new Set(Array.from(plan.files.models.values()).flatMap(m => AiModelService.localFilenames(m)))
            let inUse = 0
            for (const file of await AiModelService.cachedFiles()) {
                if (keepModels.has(file.name)) continue
                if (await AiModelService.deleteCachedFile(file.name)) {
                    summary.removed.push(file.name)
                    log(`${TAG} Removed ${file.name}, no project kept offline uses it`)
                } else {
                    inUse++
                }
            }
            if (inUse > 0) log(`${TAG} ${inUse} model file(s) in use, left for the next pass`)

            const keepPhotos = new Set(plan.files.photoPaths.map(offlinePhotoName))
            let photosRemoved = 0
            for (const file of await listOfflinePhotos()) {
                if (keepPhotos.has(file.name)) continue
                await removeOfflinePhoto(file.name)
                summary.removed.push(file.name)
                photosRemoved++
            }
            if (photosRemoved > 0) log(`${TAG} Removed ${photosRemoved} site photo copies no longer kept offline`)
        }

        if (!plan.firmware) {
            for (const file of await FirmwareService.listCachedFiles()) {
                if (await FirmwareService.deleteCachedFile(file)) {
                    summary.removed.push(file)
                    log(`${TAG} Removed ${file}, Software updates is off`)
                }
            }
        }

        if (summary.removed.length > 0) this.notify()
    }

    /**
     * The model of every kept project. Returns false when the connection went,
     * so the rest is left for the next sync.
     */
    private async prefetchModels(plan: Plan, summary: PrefetchSummary): Promise<boolean> {
        if (!plan.files) return true
        const { modelIds, models } = plan.files

        for (const modelId of modelIds) {
            const model = models.get(modelId)
            if (!model || !model.modelPath) {
                // The deployment refuses such a project on its own (#290)
                log(`${TAG} Model ${modelId.substring(0, 8)} is not in this phone's reference data, skipped`)
                summary.models.skipped++
                continue
            }
            try {
                await ReferenceDataService.getFirmwareIds(model)
            } catch {
                log(`${TAG} Model "${model.name}" has no firmware IDs to load it under, skipped`)
                summary.models.skipped++
                continue
            }
            if (await AiModelService.isDownloaded(model)) {
                summary.models.cached++
                continue
            }
            if (await checkConnection() !== 'ok') {
                log(`${TAG} Connection gone, stopping until the next sync`)
                return false
            }

            log(`${TAG} Downloading model "${model.name}" ${model.version}`)
            try {
                await AiModelService.ensureFilesDownloaded(model)
                summary.models.downloaded++
                log(`${TAG} Model "${model.name}" is on the phone`)
                this.notify()
            } catch (e) {
                summary.models.failed++
                logWarn(`${TAG} Model "${model.name}" did not download, trying again after the next sync:`, e)
            }
        }
        return true
    }

    /**
     * The latest BLE firmware and the latest Himax image of each camera variant,
     * the images the firmware update screen flashes, then the older copies of
     * each once its replacement is complete. Nothing is fetched or removed while
     * an update holds the cache, and nothing at all with Software updates off.
     * Returns false when the connection went.
     */
    private async prefetchFirmware(plan: Plan, summary: PrefetchSummary): Promise<boolean> {
        if (!plan.firmware) return true
        if (FirmwareService.isCacheHeld()) {
            log(`${TAG} A firmware update is running, firmware left for the next sync`)
            return true
        }

        const targets = await this.latestFirmware()
        const complete = new Set<string>()

        for (const fw of targets) {
            const filename = FirmwareService.getLocalFilename(fw)
            if (await FirmwareService.isFirmwareDownloaded(fw)) {
                complete.add(filename)
                summary.firmware.cached++
                continue
            }
            if (FirmwareService.isCacheHeld()) {
                log(`${TAG} A firmware update started, stopping until the next sync`)
                return true
            }
            if (await checkConnection() !== 'ok') {
                log(`${TAG} Connection gone, stopping until the next sync`)
                return false
            }

            log(`${TAG} Downloading ${describeFirmware(fw)}`)
            try {
                await FirmwareService.ensureFirmwareDownloaded(fw)
                complete.add(filename)
                summary.firmware.downloaded++
                log(`${TAG} ${describeFirmware(fw)} is on the phone`)
                this.notify()
            } catch (e) {
                summary.firmware.failed++
                logWarn(`${TAG} ${describeFirmware(fw)} did not download, trying again after the next sync:`, e)
            }
        }

        const files = await FirmwareService.listCachedFiles()
        const removable = firmwareFilesToRemove(
            files,
            targets.map(fw => ({ filename: FirmwareService.getLocalFilename(fw), type: fw.type, variant: fw.cameraVariant ?? null })),
            complete,
        )
        for (const file of removable) {
            if (await FirmwareService.deleteCachedFile(file)) {
                summary.removed.push(file)
                log(`${TAG} Removed older firmware ${file}`)
            }
        }
        return true
    }

    /** Copies of the uploaded site photos of the kept projects' active deployments. */
    private async prefetchPhotos(plan: Plan, summary: PrefetchSummary): Promise<void> {
        for (const path of plan.files?.photoPaths ?? []) {
            if (await hasOfflinePhoto(path)) {
                summary.photos.cached++
                continue
            }
            if (await checkConnection() !== 'ok') {
                log(`${TAG} Connection gone, stopping until the next sync`)
                return
            }
            try {
                await downloadOfflinePhoto(path)
                summary.photos.downloaded++
                this.notify()
            } catch (e) {
                summary.photos.failed++
                logWarn(`${TAG} Site photo ${path} did not download, trying again after the next sync:`, e)
            }
        }
    }

    /**
     * What `useFirmwareUpdate` would flash: the latest BLE image, and the
     * latest Himax image per camera variant. A Himax image with no variant is
     * kept only when it is the newest of all, which is when a database from
     * before the variants makes the update use it.
     */
    private async latestFirmware(): Promise<Firmware[]> {
        const [ble, himax, ...variants] = await Promise.all([
            ReferenceDataService.getLatestFirmware('ble'),
            ReferenceDataService.getLatestFirmware('himax'),
            ...HIMAX_VARIANTS.map(v => ReferenceDataService.getLatestHimaxByVariant(v)),
        ])
        const legacyHimax = himax && !himax.cameraVariant ? himax : null
        const seen = new Set<string>()
        return [ble, ...variants, legacyHimax].filter((fw): fw is Firmware => {
            if (!fw || !fw.locationPath || seen.has(fw.id)) return false
            seen.add(fw.id)
            return true
        })
    }
}

export default new OfflinePrefetchService()
