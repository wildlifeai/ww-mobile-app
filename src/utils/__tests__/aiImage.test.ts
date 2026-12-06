import { inspectAiImage } from '../aiImage'

/**
 * An image laid out as local builds of Seeed `dev` are (October 2026, both
 * cameras): the secure-boot magic first, library times and dates on their
 * own, the build's `__TIME__` and `__DATE__` side by side with NUL padding,
 * the board name, and the camera string of `app_get_camera_string()`.
 */
const aiImageBytes = (parts: { magic?: string; build?: string | null; camera?: string[]; extra?: string } = {}): Uint8Array => {
    const text = [
        parts.magic ?? 'ckBS',
        '\0\0\x01\0R\0\0\0',
        // Library code's own time and dates, never side by side
        '\x0010:45:22\0lib\0', '\0Jan  7 2025\0', '\0Jan 17 2025\0',
        parts.build === null ? '' : `\0${parts.build ?? '09:03:13\0\0\0\0Oct  9 2026'}\0`,
        '\0WW500_C02\0',
        '\0RP3 (day/colour)\0HM0360 (night/IR)\0HM0360 AE regs\0',
        ...(parts.camera ?? ['HM0360']).map(camera => `\0${camera}\0`),
        parts.extra ?? '',
    ].join('')
    return Uint8Array.from(text, ch => ch.charCodeAt(0))
}

describe('inspectAiImage', () => {
    it('reads the build and the camera a build of Seeed dev carries', () => {
        expect(inspectAiImage(aiImageBytes(), 'output.img')).toEqual({
            isAiImage: true, version: 'WW500_C02 09:03:13 Oct  9 2026', variant: 'HM0360',
        })
        expect(inspectAiImage(aiImageBytes({ camera: ['RP3'] }), 'output.img').variant).toBe('RP3')
    })

    it('takes the camera from a local build\'s camera-named copy when the content does not say', () => {
        expect(inspectAiImage(aiImageBytes({ camera: [] }), 'R6A09858.IMG').variant).toBe('RP3')
        expect(inspectAiImage(aiImageBytes({ camera: [] }), 'h6a09901.img').variant).toBe('HM0360')
    })

    it('leaves the camera to the engineer when nothing says, or the content and the name disagree', () => {
        expect(inspectAiImage(aiImageBytes({ camera: [] }), 'output.img').variant).toBeNull()
        expect(inspectAiImage(aiImageBytes({ camera: ['RP3', 'HM0360'] }), 'output.img').variant).toBeNull()
        expect(inspectAiImage(aiImageBytes({ camera: ['HM0360'] }), 'R6A09858.IMG').variant).toBeNull()
    })

    it('reads no build when there is none, or two', () => {
        expect(inspectAiImage(aiImageBytes({ build: null }), 'output.img')).toEqual({ isAiImage: true, version: null, variant: 'HM0360' })
        expect(inspectAiImage(aiImageBytes({ extra: '\x0011:00:00\0\0Nov  1 2026\0' }), 'output.img').version).toBeNull()
    })

    it('refuses a file that is not an AI image, or too big for a slot', () => {
        expect(inspectAiImage(aiImageBytes({ magic: 'PK\x03\x04' }), 'ble.zip')).toEqual({ isAiImage: false, version: null, variant: null })
        expect(inspectAiImage(new Uint8Array(0), 'empty.img').isAiImage).toBe(false)
        const big = new Uint8Array(1024 * 1024 + 1)
        big.set([0x63, 0x6b, 0x42, 0x53])
        expect(inspectAiImage(big, 'big.img').isAiImage).toBe(false)
    })
})
