import { FOCUS_POSITIONS, SWEEP_DOWN, SWEEP_UP, SweepPoint, focusVerdict, lensVerdict, parseDirSizes, sizeRatio } from '../lensSweep'

/** The clean sweep from the bench, 6 October 2026: WILD-5WGJ, batteries in front of the lens. */
const BENCH_UP: Record<number, number> = {
    256: 29434, 384: 33776, 512: 41104, 640: 53964, 768: 40080, 896: 32872, 1023: 30903,
}

const sweep = (up: Record<number, number>, down: Record<number, number> = up): SweepPoint[] => [
    ...SWEEP_UP.map(position => ({ position, leg: 'up' as const, bytes: up[position] })),
    ...SWEEP_DOWN.map(position => ({ position, leg: 'down' as const, bytes: down[position] })),
]

describe('parseDirSizes', () => {
    it('reads the size of each file and skips the other lines', () => {
        const sizes = parseDirSizes([
            'Wake',
            'Error bits = 0x0000',
            '----A 2024-01-01, 00:02:46      19836 59201240.JPG',
            '----A 2024-01-01, 00:03:08      23644 592013c0.jpg',
            '0 dirs, 2 files.',
        ])
        expect([...sizes.entries()]).toEqual([['59201240.JPG', 19836], ['592013C0.JPG', 23644]])
    })
})

describe('lensVerdict', () => {
    it('passes the bench sweep, sharpest at 640', () => {
        const verdict = lensVerdict(sweep(BENCH_UP), null)
        expect(verdict.status).toBe('pass')
        expect(verdict.peakUp).toBe(640)
        expect(verdict.message).toMatch(/No reference unit yet/)
    })

    it('fails a stuck lens: the photos hardly change', () => {
        const flat = Object.fromEntries(SWEEP_UP.map(p => [p, 30000 + (p % 3) * 100]))
        expect(lensVerdict(sweep(flat), null)).toMatchObject({ status: 'fail', message: expect.stringMatching(/hardly change/) })
    })

    it('fails a lens pressed by its case: sharpest at the end of the range', () => {
        // The 5 October bench: the pressed lens still moved but peaked at 1023
        const pressed = { 256: 29000, 384: 30000, 512: 32000, 640: 35000, 768: 39000, 896: 43000, 1023: 46000 }
        expect(lensVerdict(sweep(pressed), null)).toMatchObject({ status: 'fail', peakUp: 1023 })
    })

    it('fails when going up and coming down disagree', () => {
        const down = { ...BENCH_UP, 640: 31000, 896: 56000 }
        expect(lensVerdict(sweep(BENCH_UP, down), null)).toMatchObject({ status: 'fail', message: expect.stringMatching(/disagree/) })
    })

    it('fails a peak far from the reference unit, passes one near it', () => {
        expect(lensVerdict(sweep(BENCH_UP), 384)).toMatchObject({ status: 'fail', message: expect.stringMatching(/expected near 384/) })
        expect(lensVerdict(sweep(BENCH_UP), 600)).toMatchObject({ status: 'pass', message: expect.stringMatching(/as expected/) })
    })

    it('fails a sweep that did not finish', () => {
        expect(lensVerdict(sweep(BENCH_UP).slice(0, 4), null).status).toBe('fail')
    })
})

describe('FOCUS_POSITIONS (#614)', () => {
    it('holds the codes from the Seeed issue 309 research; the bench may retune them', () => {
        expect(FOCUS_POSITIONS).toEqual([256, 432, 448, 464, 480, 496, 512, 528, 640, 1023])
    })

    it('spans the lens range in order, which the moved verdict relies on', () => {
        expect(FOCUS_POSITIONS).toEqual([...FOCUS_POSITIONS].sort((a, b) => a - b))
        expect(new Set(FOCUS_POSITIONS).size).toBe(FOCUS_POSITIONS.length)
        expect(FOCUS_POSITIONS).toEqual(expect.arrayContaining([256, 640, 1023]))
    })
})

describe('focusVerdict (#614)', () => {
    const shots = (sizeAt: (position: number) => number | null) => FOCUS_POSITIONS.map(position => ({ position, bytes: sizeAt(position) }))
    /** A made-up free lens, sharp at 464 and falling to 22000 bytes well away from it */
    const freeLens = (p: number) => Math.round(22000 + 32000 * Math.exp(-(((p - 464) / 48) ** 2)))

    it('says the lens moves and names the sharpest photo', () => {
        expect(focusVerdict(shots(freeLens))).toEqual({
            status: 'moved', sharpest: 464, ratio: 54000 / 22000, message: 'The lens moves. The sharpest photo is at 464.',
        })
    })

    it('says the lens moves when the band photos are close together, from the ends of the range', () => {
        // Within 5% across 432 to 528, as a subject between two codes can give
        const flatBand = (p: number) => (p >= 432 && p <= 528 ? 40000 + (p % 3) * 600 : p === 1023 ? 21000 : 30000)
        expect(focusVerdict(shots(flatBand))).toMatchObject({ status: 'moved' })
    })

    it('says a lens is stuck by the size rule the Device Check uses, and marks no photo', () => {
        const verdict = focusVerdict(shots(p => 30000 + (p % 3) * 100))
        expect(verdict.status).toBe('stuck')
        expect(verdict.message).toMatch(/^The lens did not move: the photos hardly change across its range \(1\.01x\)/)
        expect(verdict).not.toHaveProperty('sharpest')
    })

    it('keeps a sharpest photo at an end of the range, where the subject can be', () => {
        expect(focusVerdict(shots(p => 20000 + p * 10))).toMatchObject({ status: 'moved', sharpest: 1023 })
    })

    it('names the first of equal photos', () => {
        expect(focusVerdict(shots(p => (p <= 448 ? 40000 : 30000)))).toMatchObject({ status: 'moved', sharpest: 256 })
    })

    it('does not judge without the size of every photo', () => {
        expect(focusVerdict(shots(p => (p === 512 ? null : freeLens(p)))).status).toBe('unjudged')
        expect(focusVerdict([]).status).toBe('unjudged')
    })

    it('shares its ratio with the Device Check', () => {
        expect(sizeRatio([30000, 36000, 33000])).toBe(1.2)
        expect(sizeRatio([0, 500])).toBe(500)
    })
})
