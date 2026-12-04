import type { HimaxVariant } from './himaxFirmwareState'

/**
 * What an AI processor image picked on the phone says about itself, for the
 * Engineer Console's "Flash an image from this phone" (a test build that is
 * not in the catalogue).
 *
 * Read from the image's bytes, checked against local builds of Seeed `dev`
 * (October 2026, both cameras):
 * - It starts with the secure-boot container's magic, `ckBS`, as every slot
 *   does (`SB_CONTAINER_MAGIC` in Seeed `xip_manager.c`). A file without it is
 *   not an AI image and is never sent.
 * - `ww500_md.c` builds `AI ver`'s time and date from `__TIME__` and
 *   `__DATE__`, two NUL-ended strings the linker puts side by side:
 *   `09:03:13`, NUL padding, `Oct  9 2026`. Library code carries other times
 *   and dates, never side by side, so a pair is the build; none, or two
 *   different pairs, reads as no build.
 * - `app_get_camera_string()` is `"RP3"` in the colour build and `"HM0360"` in
 *   the night-IR one, each a string of its own. Both labels of
 *   `cameraSwitch_variantName()` are in every build, but with their
 *   descriptions, so they do not count.
 *
 * A local build also writes a copy named for its camera, `R6A09901.IMG` or
 * `H6A09901.IMG` (Seeed `image_gen.mk`), from the time of the make, which can
 * be a minute or two after `__TIME__`. The name's letter counts as the file
 * saying which camera; its time does not name the card file, the build does.
 */

export interface AiImageInfo {
    /** Starts with `ckBS`, and fits a slot */
    isAiImage: boolean
    /** `WW500_C02 09:03:13 Oct  9 2026`, as `AI ver` will answer once it runs; null when unreadable */
    version: string | null
    /** The camera the file says it is built for, by its content or its name; null when neither says, or they disagree */
    variant: HimaxVariant | null
}

/** One firmware slot (`Himax-Firmware-Update.md`, A/B Slot Scheme) */
const SLOT_BYTES = 1024 * 1024

const MAGIC = 'ckBS'

/** `HH:MM:SS`, NUL padding, `Mon DD YYYY`, each NUL-ended */
const BUILD = /\0(\d{2}:\d{2}:\d{2})\0+([A-Z][a-z]{2} [ \d]\d \d{4})\0/g
/** The board name `AI ver` puts first, `WW500_C02` */
const BOARD = /\0(WW\d{3}_C\d{2})\0/
const CAMERA_STRING: Record<HimaxVariant, RegExp> = { RP3: /\0RP3\0/, HM0360: /\0HM0360\0/ }
/** A local build's camera-named copy: VYMDDHMM.IMG */
const LOCAL_NAME = /^([RH])\d[1-9A-C]\d{2}[0-9A-N]\d{2}\.IMG$/i

/** The bytes as one character each, a slice at a time so no call takes half a megabyte of arguments */
const asText = (bytes: Uint8Array): string => {
    let text = ''
    for (let offset = 0; offset < bytes.length; offset += 8192) {
        text += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
    }
    return text
}

const variantOfName = (fileName: string): HimaxVariant | null => {
    const match = fileName.trim().match(LOCAL_NAME)
    if (!match) return null
    return match[1].toUpperCase() === 'R' ? 'RP3' : 'HM0360'
}

export const inspectAiImage = (bytes: Uint8Array, fileName: string): AiImageInfo => {
    const isAiImage = bytes.length > MAGIC.length && bytes.length <= SLOT_BYTES
        && asText(bytes.subarray(0, MAGIC.length)) === MAGIC
    if (!isAiImage) return { isAiImage, version: null, variant: null }

    const text = asText(bytes)
    const builds = new Set<string>()
    BUILD.lastIndex = 0
    for (let match = BUILD.exec(text); match; match = BUILD.exec(text)) builds.add(`${match[1]} ${match[2]}`)
    const board = text.match(BOARD)?.[1]
    const build = builds.size === 1 ? [...builds][0] : null
    const version = build ? (board ? `${board} ${build}` : build) : null

    const inContent = (Object.keys(CAMERA_STRING) as HimaxVariant[]).filter(variant => CAMERA_STRING[variant].test(text))
    const fromContent = inContent.length === 1 ? inContent[0] : null
    const fromName = variantOfName(fileName)
    const variant = fromContent && fromName && fromContent !== fromName ? null : fromContent ?? fromName
    return { isAiImage, version, variant }
}
