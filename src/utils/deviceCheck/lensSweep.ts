/**
 * lensSweep: does the RP3 focus lens move, and is it sharpest where a free lens
 * should be?
 *
 * The device check moves the lens with `AI vcm <position>`, takes one photo at
 * each position and reads the file sizes back with `AI dir`. A sharper photo
 * holds more detail, so it compresses less and its JPEG is bigger: on the
 * bench (6 October 2026, WILD-5WGJ, printed batteries in front of the lens) the
 * file size peaked at the same position as a Laplacian sharpness score
 * computed from the downloaded photos, correlation 0.92 across the sweep. Using
 * the size means none of the sweep's photos has to cross Bluetooth: at 2 to 4 s
 * a photo (bench, 10 October 2026) all 13 would add most of a minute.
 *
 * The rules come from `_Tools/lens_test.py` in the firmware repo, which scores
 * the same sweep from the console stream, plus a window around the reference
 * unit's peak: a lens pressed by its case still moved on the bench (5 October
 * 2026) but peaked at 1023 instead of 512, so "it moved" is not enough.
 *
 * The Focus Test (#614) sweeps the lens once on a person's own scene, where
 * any code can be the right one, so it keeps only the first rule: the photos
 * must change across the range, or the lens did not move.
 */

/**
 * Lens positions, up then back down. Below about 300 the lens did not move at
 * all on the bench (0, 128 and 256 gave the same photo to within 0.2%), so the
 * sweep starts at 256 and spends its photos where the lens travels.
 */
export const SWEEP_UP = [256, 384, 512, 640, 768, 896, 1023]
export const SWEEP_DOWN = [896, 768, 640, 512, 384, 256]

/** The largest file must be at least this many times the smallest. The bench sweep gave 1.83. */
export const MIN_SIZE_RATIO = 1.2
/** The two legs may differ by this much on average, as a fraction of the larger. */
export const MAX_LEG_DIFFERENCE = 0.15
/** The two legs' peaks, and the peak against the reference unit's, may differ by this many steps. */
export const PEAK_TOLERANCE = 128

export interface SweepPoint {
    position: number
    leg: 'up' | 'down'
    /** Photo file size in bytes, from `AI dir` */
    bytes: number
}

export type LensVerdict =
    | { status: 'pass'; peakUp: number; peakDown: number; ratio: number; message: string }
    | { status: 'fail'; peakUp?: number; peakDown?: number; ratio?: number; message: string }

/**
 * `AI dir` lines as file name to size. A line reads
 * `----A 2024-01-01, 00:02:46      19836 59201240.JPG`; anything else the
 * device says while answering (Wake, the self-test line) is skipped.
 */
export const parseDirSizes = (lines: string[]): Map<string, number> => {
    const sizes = new Map<string, number>()
    for (const line of lines) {
        const m = /^\s*[-DRSHA]{5}\s+\d{4}-\d{2}-\d{2},\s+\d{2}:\d{2}:\d{2}\s+(\d+)\s+(\S+)\s*$/.exec(line)
        if (m) sizes.set(m[2].toUpperCase(), parseInt(m[1], 10))
    }
    return sizes
}

/** The largest photo over the smallest; the first rule, shared by the Device Check and the Focus Test. */
export const sizeRatio = (sizes: number[]): number => Math.max(...sizes) / Math.max(1, Math.min(...sizes))

/** The position of the largest photo, the first one on a tie. */
const peakOf = (points: { position: number; bytes: number }[]): number =>
    points.reduce((best, p) => (p.bytes > best.bytes ? p : best)).position

/**
 * The verdict on a sweep, in the operator's words. `reference` is the peak a
 * known-good unit gave in the same fixture; without one, the check can only
 * say the lens moves and is not stuck at an end.
 */
export const lensVerdict = (points: SweepPoint[], reference: number | null): LensVerdict => {
    const up = points.filter(p => p.leg === 'up')
    const down = points.filter(p => p.leg === 'down')
    if (up.length < 3 || down.length < 3) {
        return { status: 'fail', message: 'The sweep did not finish, so the lens could not be judged.' }
    }

    const ratio = sizeRatio(points.map(p => p.bytes))
    const peakUp = peakOf(up)
    const peakDown = peakOf(down)
    const ends = [SWEEP_UP[0], SWEEP_UP[SWEEP_UP.length - 1]]

    if (ratio < MIN_SIZE_RATIO) {
        return {
            status: 'fail', peakUp, peakDown, ratio,
            message: `The photos hardly change across the lens range (${ratio.toFixed(2)}x). Either the lens is stuck, or the card is not in front of the camera.`,
        }
    }
    if (ends.includes(peakUp) || ends.includes(peakDown)) {
        return {
            status: 'fail', peakUp, peakDown, ratio,
            message: `The lens moves, but the photo is sharpest at the end of its range (${peakUp} going up, ${peakDown} coming down). The case may be pressing on the lens: reseat the camera module and run again.`,
        }
    }

    const common = up.filter(u => down.some(d => d.position === u.position))
    const difference = common.reduce((sum, u) => {
        const d = down.find(p => p.position === u.position)!
        return sum + Math.abs(u.bytes - d.bytes) / Math.max(u.bytes, d.bytes)
    }, 0) / Math.max(1, common.length)
    if (difference > MAX_LEG_DIFFERENCE || Math.abs(peakUp - peakDown) > PEAK_TOLERANCE) {
        return {
            status: 'fail', peakUp, peakDown, ratio,
            message: `Going up and coming down disagree (sharpest at ${peakUp} and ${peakDown}). The lens may be catching, or the camera or card moved. Keep both still and run again.`,
        }
    }

    if (reference !== null && Math.abs(peakUp - reference) > PEAK_TOLERANCE) {
        return {
            status: 'fail', peakUp, peakDown, ratio,
            message: `Sharpest at ${peakUp}, expected near ${reference}. The case may be pressing on the lens: reseat the camera module and run again.`,
        }
    }

    return {
        status: 'pass', peakUp, peakDown, ratio,
        message: reference === null
            ? `The lens moves freely and is sharpest at ${peakUp}. No reference unit yet to compare with.`
            : `The lens moves freely and is sharpest at ${peakUp}, as expected.`,
    }
}

/**
 * The Focus Test's lens codes (#614), in the order they are taken, from the
 * desk research for Seeed issue 309 (`_Documentation/development reports/
 * 2026-12-03_focusAfterDpd/CLAUDE_309_focus_research.md` in the firmware repo).
 *
 * The DW9817 actuator drives both ways around its rest at 512, and Raspberry
 * Pi's tuning for this lens (`imx708.json`) puts infinity near code 445 with
 * about 32 codes per dioptre. So 432 to 528, in steps of 16, covers about
 * 0.4 m to just past infinity, where a subject 1 to 5 m away is sharpest; and
 * 256, 640 and 1023 span the rest of the range, so a lens that moves gives
 * photos that differ there (see `focusVerdict`). Codes up to about 256 hold
 * the lens on its back stop, which is why 0, 128 and 256 gave the same photo
 * on the app's bench (6 October 2026).
 *
 * The bench (309's B3 and B4) may retune these; the flow reads them from here.
 */
export const FOCUS_POSITIONS = [256, 432, 448, 464, 480, 496, 512, 528, 640, 1023]

export interface FocusShot {
    position: number
    /** Photo file size in bytes, from the camera's `txfile` reply; null when that was not seen */
    bytes: number | null
}

export type FocusVerdict =
    | { status: 'moved'; sharpest: number; ratio: number; message: string }
    | { status: 'stuck'; ratio: number; message: string }
    | { status: 'unjudged'; message: string }

/**
 * The Focus Test's verdict in plain words: whether the lens moved, and where
 * the photo is sharpest. A stuck lens gets no sharpest photo, since its photos
 * differ only by noise.
 *
 * Moved is the Device Check's size rule over every photo: the largest at
 * least `MIN_SIZE_RATIO` times the smallest. Most of `FOCUS_POSITIONS` sit in
 * a narrow band whose photos can be close in size, but the rule still holds,
 * because the codes that span the range (256, 640 and 1023) are among the
 * photos. On a lens that moves, a subject sharp in the band is far out of
 * focus at 640 and 1023, so the spread comes from those, and photos added in
 * the band can only raise the largest or lower the smallest, never shrink the
 * ratio. A stuck lens gives the same photo at every code, so the ratio stays
 * near 1 however many photos there are.
 */
export const focusVerdict = (shots: FocusShot[]): FocusVerdict => {
    const sized = shots.flatMap(s => (s.bytes !== null && s.bytes > 0 ? [{ position: s.position, bytes: s.bytes }] : []))
    if (sized.length < 2 || sized.length < shots.length) {
        return { status: 'unjudged', message: 'The camera did not give every photo\'s size, so the lens could not be judged.' }
    }
    const ratio = sizeRatio(sized.map(s => s.bytes))
    if (ratio < MIN_SIZE_RATIO) {
        return {
            status: 'stuck', ratio,
            message: `The lens did not move: the photos hardly change across its range (${ratio.toFixed(2)}x). Either the lens is stuck, or nothing with fine detail is in front of the camera.`,
        }
    }
    const sharpest = peakOf(sized)
    return { status: 'moved', sharpest, ratio, message: `The lens moves. The sharpest photo is at ${sharpest}.` }
}
