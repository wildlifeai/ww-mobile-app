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
import { ProjectFlashColumns, resolveProjectFlash } from './projectFlash'

/**
 * Minutes between the periodic light checks (op24) while switching is on.
 * Without them a camera only checks the light after a photo, so a quiet
 * night camera would stay black and white after dawn until its first
 * trigger, and that photo would be black and white. Dusk and dawn need a
 * few checks a day, not the 96 of the old 15 minute default (Seeed #165).
 */
export const DAY_NIGHT_CHECK_INTERVAL_MINUTES = 30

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
 * `currentOps` decides whether the firmware has op26 at all.
 */
export const planDayNight = (
    project: ProjectFlashColumns | null | undefined,
    slots: SlotImages | null,
    currentOps: string[],
): DayNightPlan => {
    if (!projectWantsDayNight(project)) return { kind: 'off', reason: 'project' }

    if (currentOps.length <= OP_PARAMETER.SLOT_SWITCH) {
        return {
            kind: 'off',
            reason: 'camera',
            message: "This camera's AI software is too old for day/night switching. Update software, then start monitoring again.",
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
 * The op writes for the plan: op26 = 1 and op24 when it is on, nothing when
 * it is off, where the reset has already written op26 = 0 and op24 = 0.
 */
export const dayNightUpdates = (on: boolean, currentOps: string[]): { index: number; value: number }[] => {
    if (!on || currentOps.length <= OP_PARAMETER.SLOT_SWITCH) return []
    return [
        { index: OP_PARAMETER.AE_CHECK_INTERVAL, value: DAY_NIGHT_CHECK_INTERVAL_MINUTES },
        { index: OP_PARAMETER.SLOT_SWITCH, value: 1 },
    ]
}
