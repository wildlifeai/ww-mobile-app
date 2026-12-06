/**
 * What the phone keeps for use without a signal, as chosen in Settings,
 * Offline (#345):
 *
 * - **Software updates**: the latest BLE and Himax images. On unless switched off.
 * - **Each project this account belongs to**: its AI model files, and copies
 *   of the uploaded site photos of its active deployments. A project not set is
 *   on once this phone has seen it with an active deployment, and stays on after
 *   that deployment ends, until the user switches it off: ending the last
 *   deployment at a site must not take the model away from the next camera
 *   deployed there without a signal. A project never seen active is off.
 *
 * The choices, and the projects seen active, are this phone's alone, kept in
 * AsyncStorage by project id, so they survive a restart and nothing goes to the
 * server. `OfflinePrefetchService` applies them after every sync and on every
 * change in Settings: it fetches what is on and removes what is off.
 */

import AsyncStorage from '@react-native-async-storage/async-storage'
import { Q } from '@nozbe/watermelondb'
import database from '../database'
import Deployment from '../database/models/Deployment'
import { getStoredUserId } from './auth'
import { DEPLOYMENT_STATUS } from './DeploymentService'
import { isGoneFromServer } from './goneFromServer'
import ProjectService from './ProjectService'
import { logWarn } from '../utils/logger'

/** Each project's choice, `{ [projectId]: boolean }`; a project not in it follows the default. */
export const OFFLINE_PROJECTS_KEY = '@settings_offline_projects'
/** 'off' when Software updates is switched off; anything else is on. */
export const OFFLINE_FIRMWARE_KEY = '@settings_offline_firmware'
/** The ids of the projects this phone has seen with an active deployment, a JSON array. Never pruned. */
export const OFFLINE_SEEN_ACTIVE_KEY = '@settings_offline_seen_active'

export interface OfflineProject {
    id: string
    name: string
    modelId: string | null
    /** Whether the phone keeps its files: the choice made in Settings, or the default */
    kept: boolean
}

/**
 * The rule for a project: the user's choice, else on while it has an active
 * deployment or once this phone has seen it with one.
 */
export const isKept = (choice: boolean | undefined, hasActiveDeployment: boolean, seenActive: boolean): boolean =>
    choice ?? (hasActiveDeployment || seenActive)

async function readProjectChoices(): Promise<Record<string, boolean>> {
    try {
        const raw = await AsyncStorage.getItem(OFFLINE_PROJECTS_KEY)
        const parsed: unknown = raw ? JSON.parse(raw) : null
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
        return Object.fromEntries(Object.entries(parsed).filter(([, kept]) => typeof kept === 'boolean'))
    } catch (e) {
        logWarn('[OfflineCache] Could not read the offline choices, using the defaults:', e)
        return {}
    }
}

/** The projects stored as seen active, or null when the key has never been written. */
async function readSeenActive(): Promise<Set<string> | null> {
    try {
        const raw = await AsyncStorage.getItem(OFFLINE_SEEN_ACTIVE_KEY)
        if (raw === null) return null
        const parsed: unknown = JSON.parse(raw)
        return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [])
    } catch (e) {
        logWarn('[OfflineCache] Could not read the projects seen active, using the active ones only:', e)
        return new Set()
    }
}

/**
 * One write at a time, to both keys, so two switches flipped quickly, or a
 * switch and a pass recording an active project, do not lose one.
 */
let writing: Promise<void> = Promise.resolve()

function queueWrite(write: () => Promise<void>): Promise<void> {
    writing = writing.catch(() => undefined).then(write)
    return writing
}

export function setProjectKept(projectId: string, kept: boolean): Promise<void> {
    return queueWrite(async () => {
        const choices = await readProjectChoices()
        choices[projectId] = kept
        await AsyncStorage.setItem(OFFLINE_PROJECTS_KEY, JSON.stringify(choices))
    })
}

/**
 * Adds projects to those seen active, so they stay kept after their deployment
 * ends. Never throws: a failed write leaves the projects kept for as long as
 * their deployment is active, and the next look records them again.
 */
async function rememberActive(projectIds: Iterable<string>, seen: Set<string>): Promise<void> {
    const fresh = Array.from(new Set(projectIds)).filter(id => !seen.has(id))
    if (fresh.length === 0) return
    try {
        await queueWrite(async () => {
            const stored = (await readSeenActive()) ?? new Set<string>()
            fresh.forEach(id => stored.add(id))
            await AsyncStorage.setItem(OFFLINE_SEEN_ACTIVE_KEY, JSON.stringify(Array.from(stored)))
        })
    } catch (e) {
        logWarn('[OfflineCache] Could not record the projects seen active:', e)
    }
}

/**
 * The projects seen active. Until something is first stored, they start as
 * every project with a deployment this account set up on the phone, active or
 * ended: before #345 the phone kept every model, so installing this build must
 * not take the model of a project this account deploys, between two field
 * trips for one. Nothing is stored while there is none, so a first sync that
 * has not brought the deployments yet is looked at again next time.
 */
async function projectsSeenActive(userId: string | null): Promise<Set<string>> {
    const stored = await readSeenActive()
    if (stored) return stored
    if (!userId) return new Set()
    const own = await database.get<Deployment>('deployments').query(Q.where('setup_by', userId)).fetch()
    const deployed = new Set(own.map(d => d.projectId))
    await rememberActive(deployed, new Set())
    return deployed
}

/** Whether the latest firmware images are kept. An unreadable setting reads as on, the default. */
export async function firmwareKept(): Promise<boolean> {
    try {
        return (await AsyncStorage.getItem(OFFLINE_FIRMWARE_KEY)) !== 'off'
    } catch {
        return true
    }
}

export async function setFirmwareKept(kept: boolean): Promise<void> {
    await AsyncStorage.setItem(OFFLINE_FIRMWARE_KEY, kept ? 'on' : 'off')
}

/** The deployments monitoring now, as the device screens count them ("Currently Monitoring"). */
async function activeDeployments(projectIds?: string[]): Promise<Deployment[]> {
    const conditions = [Q.where('deployment_status_id', DEPLOYMENT_STATUS.STARTED)]
    if (projectIds) conditions.push(Q.where('project_id', Q.oneOf(projectIds)))
    return database.get<Deployment>('deployments').query(...conditions).fetch()
}

/**
 * Every active, unarchived project this account belongs to on the phone, by
 * the same role rules as the Projects list, sorted by name, each with whether
 * it is kept. Empty with nobody signed in.
 */
export async function offlineProjects(): Promise<OfflineProject[]> {
    const userId = await getStoredUserId()
    if (!userId) return []
    const [records, choices, seen, active] = await Promise.all([
        ProjectService.getProjectRecordsForUser(userId),
        readProjectChoices(),
        projectsSeenActive(userId),
        activeDeployments(),
    ])
    const withActive = new Set(active.map(d => d.projectId))
    await rememberActive(withActive, seen)
    return records
        .filter(p => p.isActive !== false && !p.isArchived)
        .map(p => ({
            id: p.id,
            name: p.name,
            modelId: p.modelId ?? null,
            kept: isKept(choices[p.id], withActive.has(p.id), seen.has(p.id)),
        }))
        .sort((a, b) => a.name.localeCompare(b.name))
}

/** Whether the phone keeps this project's files, for the photo upload. */
export async function isProjectKept(projectId: string): Promise<boolean> {
    const [choices, seen, active] = await Promise.all([
        readProjectChoices(),
        getStoredUserId().then(projectsSeenActive),
        activeDeployments([projectId]),
    ])
    if (active.length > 0) await rememberActive([projectId], seen)
    return isKept(choices[projectId], active.length > 0, seen.has(projectId))
}

const readPaths = (raw: unknown): string[] => {
    const paths: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw
    return Array.isArray(paths) ? paths.filter((p): p is string => typeof p === 'string') : []
}

/**
 * The bucket paths of the site photos of these projects' active deployments.
 * A photo not yet uploaded has a local path, and is not one of them.
 */
export async function activeDeploymentPhotoPaths(projectIds: string[]): Promise<string[]> {
    if (projectIds.length === 0) return []
    const deployments = await activeDeployments(projectIds)
    return deployments
        .filter(d => !isGoneFromServer(d))
        .flatMap(d => readPaths(d.cameraLocationImagePaths))
        .filter(path => !path.startsWith('file://'))
}
