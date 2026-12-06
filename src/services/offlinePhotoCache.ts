/**
 * Copies of uploaded site photos kept on the phone, so a deployment's photos
 * show without a signal (#345). Only for the active deployments of the
 * projects kept in Settings, Offline: `DeploymentPhotoService` moves a photo
 * here after its upload instead of deleting it, `OfflinePrefetchService`
 * downloads the ones uploaded elsewhere and removes the ones no longer kept.
 *
 * A photo not yet uploaded is never here. It stays in `deployment-photos/`,
 * under the local path on its deployment, until its upload, whatever the
 * choices; nothing here touches that directory.
 *
 * One file per bucket path, side by side, named after the path with each
 * character outside `[A-Za-z0-9._-]` made `_`. The bucket path starts with the
 * project id (`{project_id}/{deployment_id}/{file}`), so a copy's name does too.
 */

import * as FileSystem from 'expo-file-system/legacy'
import { getSupabaseClient } from './supabase'
import { CachedFile, filesIn } from '../utils/cacheFiles'
import { logWarn } from '../utils/logger'

const OFFLINE_PHOTOS_DIR = FileSystem.documentDirectory + 'offline-photos/'
const BUCKET = 'deployment-photos'
const SIGNED_URL_TTL_SECONDS = 60

/** The name of a photo's copy, from its bucket path. */
export const offlinePhotoName = (storagePath: string): string => storagePath.replace(/[^A-Za-z0-9._-]/g, '_')

/** Where a photo's copy is, or would be. */
export const offlinePhotoUri = (storagePath: string): string => OFFLINE_PHOTOS_DIR + offlinePhotoName(storagePath)

/** Whether a copy's name says it belongs to the project. */
export const isPhotoOfProject = (name: string, projectId: string): boolean =>
    name.startsWith(`${offlinePhotoName(projectId)}_`)

async function ensureDir(): Promise<void> {
    const info = await FileSystem.getInfoAsync(OFFLINE_PHOTOS_DIR)
    if (!info.exists) await FileSystem.makeDirectoryAsync(OFFLINE_PHOTOS_DIR, { intermediates: true })
}

export async function hasOfflinePhoto(storagePath: string): Promise<boolean> {
    return (await FileSystem.getInfoAsync(offlinePhotoUri(storagePath))).exists
}

/**
 * Moves a photo that has just been uploaded to its copy here, in place of
 * deleting it. Returns false when it could not be moved, and the caller then
 * deletes it as before.
 */
export async function keepUploadedPhoto(localPath: string, storagePath: string): Promise<boolean> {
    try {
        await ensureDir()
        const target = offlinePhotoUri(storagePath)
        await FileSystem.deleteAsync(target, { idempotent: true })
        await FileSystem.moveAsync({ from: localPath, to: target })
        return true
    } catch (e) {
        logWarn('[OfflineCache] Could not keep the uploaded photo on the phone:', e)
        return false
    }
}

/**
 * Downloads a photo's copy from the bucket. Written to a `.part` name and
 * moved into place once whole, so a copy under its final name is always a
 * whole photo. Throws on any failure.
 */
export async function downloadOfflinePhoto(storagePath: string): Promise<void> {
    await ensureDir()
    const target = offlinePhotoUri(storagePath)
    const partial = `${target}.part`
    const { data, error } = await getSupabaseClient().storage.from(BUCKET).createSignedUrl(storagePath, SIGNED_URL_TTL_SECONDS)
    if (error || !data?.signedUrl) throw new Error(`Could not get signed URL: ${error?.message}`)
    try {
        await FileSystem.deleteAsync(partial, { idempotent: true })
        const result = await FileSystem.downloadAsync(data.signedUrl, partial)
        // An error page is a completed download too
        if (result.status < 200 || result.status >= 300) throw new Error(`Download failed with HTTP ${result.status}`)
        await FileSystem.moveAsync({ from: partial, to: target })
    } catch (e) {
        await FileSystem.deleteAsync(partial, { idempotent: true }).catch(() => undefined)
        throw e
    }
}

/** The copies on the phone, with their sizes. */
export async function listOfflinePhotos(): Promise<CachedFile[]> {
    return filesIn(OFFLINE_PHOTOS_DIR)
}

export async function removeOfflinePhoto(name: string): Promise<void> {
    await FileSystem.deleteAsync(OFFLINE_PHOTOS_DIR + name, { idempotent: true })
}
