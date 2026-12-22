/**
 * Day/night camera switching: whether a deployment turns it on, and the op
 * writes that do.
 *
 * The WW500 holds two firmware images, one per camera: the HM0360 (black and
 * white, sees IR) and the RP3 (colour, IR-cut filter). With op26 = 1 the
 * firmware compares each light check's verdict with the running image and,
 * when they disagree, reboots into the other one at the next sleep
 * (`camera_switch.c` in the Seeed repo). Night photos then come from the
 * HM0360 under the IR flash, and day photos from the RP3 with no flash.
 *
 * #304 stopped every deployment from turning it on, because the reset wrote 1
 * on cameras with one image, or no IR flash, where switching bought nothing
 * but reboots. Decided by Victor on 15 December 2026: a deployment turns it on
 * when, and only when,
 *
 * - the project's flash is the light sensor with the IR LED, which is a
 *   project asking for IR at night and nothing by day, and
 * - `AI slots` shows one HM0360 image and one RP3 image, each labelled (the
 *   firmware refuses to switch into an unlabelled slot).
 *
 * No project column of its own: the flash columns already say it. The
 * five-camera trial of 14 to 16 December 2026 is why: three RP3 cameras kept
 * the colour image all night under an IR flash they cannot see, and took
 * 35,700 blank frames, while the light verdict itself changed state only at
 * dusk and dawn.
 */

import { OP_PARAMETER } from '../hooks/useDeviceSettings'
import { CameraVariant, parseVariant } from './cameraVariant'
import { LIGHT_CHECK_INTERVAL_MINUTES, ProjectFlashColumns, resolveProjectFlash } from './projectFlash'
import { aiBuildTime } from './versionUtils'

/**
 * Minutes between the periodic light checks while switching is on. Switching
 * goes on only for a light-sensor flash, and the flash writes op24 itself
 * (`flashUpdates`), so this is the same number, kept here for the log lines.
 */
export const DAY_NIGHT_CHECK_INTERVAL_MINUTES = LIGHT_CHECK_INTERVAL_MINUTES

/**
 * The AI builds known to switch safely, one per camera image. They carry the
 * four guards of Seeed issue 326 (two agreeing light decisions before a
 * switch, op25 aligned to the running image, the light checked only when a
 * switch can happen, no IR flash from the RP3): the closed Seeed PR 325 build
 * that passed the closet test and ran the December field tests on dev.
 *
 * A list and not a date floor. Seeed's dev has no guards, so a production
 * build made from it is newer than these two and switches on one reading. The
 * firmware reports no capability for the guards, so add each build that
 * carries issue 326 here once it reaches the catalogue. Only the running
 * image's build is known (`AI ver`), and Update software installs both images
 * from one catalogue pair.
 */
export const DAY_NIGHT_AI_BUILDS = [
    'WW500_C02 06:14:25 Dec 18 2026', // RP3
    'WW500_C02 06:14:39 Dec 18 2026', // HM0360
]

/** Is this one of DAY_NIGHT_AI_BUILDS? By build time, so spacing does not matter. False when it cannot be read */
export const aiBuildSwitchesSafely = (aiVersion: string | null | undefined): boolean => {
    const build = aiBuildTime({ version: aiVersion })
    return build !== null && DAY_NIGHT_AI_BUILDS.some(version => aiBuildTime({ version }) === build)
}

/** The two images, as `AI slots` reports them */
export interface SlotImages {
    slotA: string
    slotB: string
}

export type DayNightPlan =
    /** Switching goes on: the project asks for it and the camera holds both images. */
    | { kind: 'on' }
    /** The project's flash is not the light sensor with the IR LED. Nothing to say. */
    | { kind: 'off'; reason: 'project' }
    /** The project asks for it, and the camera cannot do it. `message` is for the deployment log. */
    | { kind: 'off'; reason: 'camera'; message: string }

/** Does the project's flash ask for night IR and nothing by day? */
export const projectWantsDayNight = (project: ProjectFlashColumns | null | undefined): boolean => {
    const { mode, led } = resolveProjectFlash(project)
    return mode === 'light_sensor' && led === 'ir'
}

const NEEDS_BOTH = 'Day/night switching needs both camera images. Install them with Update both cameras, then start monitoring again.'

/**
 * Decide whether this deployment turns day/night switching on.
 *
 * `slots` is the `AI slots` reply, or null when it could not be read.
 * `currentOps` decides whether the firmware has op26 at all, and `aiVersion`
 * (the running image's `AI ver`) whether it has the switching guards.
 */
export const planDayNight = (
    project: ProjectFlashColumns | null | undefined,
    slots: SlotImages | null,
    currentOps: string[],
    aiVersion: string | null | undefined,
): DayNightPlan => {
    if (!projectWantsDayNight(project)) return { kind: 'off', reason: 'project' }

    if (currentOps.length <= OP_PARAMETER.SLOT_SWITCH || !aiBuildSwitchesSafely(aiVersion)) {
        return {
            kind: 'off',
            reason: 'camera',
            message: "This camera's AI software cannot switch between day and night safely, so switching stays off. The camera keeps the image that is active now.",
        }
    }

    if (!slots) {
        return {
            kind: 'off',
            reason: 'camera',
            message: 'Could not read which camera images are installed, so day/night switching stays off. The camera keeps the image that is active now.',
        }
    }

    const held: CameraVariant[] = [parseVariant(slots.slotA), parseVariant(slots.slotB)]
    if (held.includes('HM0360') && held.includes('RP3')) return { kind: 'on' }

    if (held.includes('unknown')) {
        return {
            kind: 'off',
            reason: 'camera',
            message: `${NEEDS_BOTH} One slot is empty or has not booted yet, and the camera only switches into an image that has booted once.`,
        }
    }

    return { kind: 'off', reason: 'camera', message: `${NEEDS_BOTH} Both slots hold the same camera's image.` }
}

/**
 * The op writes for the plan: op26 = 1 when it is on, nothing when it is off,
 * where the reset has already written op26 = 0. The light check timer (op24)
 * is the flash's to write (`flashUpdates`): switching only goes on for a
 * light-sensor flash, which always sets it.
 */
export const dayNightUpdates = (on: boolean, currentOps: string[]): { index: number; value: number }[] => {
    if (!on || currentOps.length <= OP_PARAMETER.SLOT_SWITCH) return []
    return [{ index: OP_PARAMETER.SLOT_SWITCH, value: 1 }]
}
