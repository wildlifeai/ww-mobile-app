import { deviceLocationText, parseDeviceLocation } from '../commandRegistry'
import { formatGPSString } from '../../../utils/gpsUtils'

/**
 * `AI getgps` (#601): the camera's EXIF location as exif_gps.c prints it. The
 * fraction goes out with `%d`, so `6.05` seconds come back as `6.5`, and a
 * one-digit fraction stands for two values.
 */
describe('parseDeviceLocation', () => {
    it('reads degrees, minutes and seconds into signed decimal degrees, and the altitude', () => {
        const reading = parseDeviceLocation('45°30\'36.50" S 167°45\'0.12" E 320.50m above sea level')

        expect(reading).not.toBeNull()
        expect(reading!.latitude).toHaveLength(1)
        expect(reading!.latitude[0]).toBeCloseTo(-(45 + 30 / 60 + 36.5 / 3600), 9)
        expect(reading!.longitude[0]).toBeCloseTo(167 + 45 / 60 + 0.12 / 3600, 9)
        expect(reading!.altitude).toEqual([320.5])
    })

    it('lists both values a one-digit fraction can stand for', () => {
        const reading = parseDeviceLocation('10°0\'6.5" N 20°0\'0.25" W 3.5m below sea level')!

        expect(reading.latitude.map((v) => (v - 10) * 3600)).toEqual([expect.closeTo(6.5, 6), expect.closeTo(6.05, 6)])
        expect(reading.longitude).toHaveLength(1)
        expect(reading.longitude[0]).toBeLessThan(0)
        expect(reading.altitude).toEqual([-3.5, -3.05])
    })

    it('reads the firmware defaults, with no fraction, as 0, 0 at sea level', () => {
        const reading = parseDeviceLocation('0°0\'0" N 0°0\'0" E 0m above sea level')!

        expect(reading).toEqual({ text: '0°0\'0" N 0°0\'0" E 0m above sea level', latitude: [0], longitude: [0], altitude: [0] })
    })

    it('takes any character between the degrees and the minutes as the degree sign', () => {
        expect(parseDeviceLocation('45?30\'6.5" S 167�45\'0.12" E 1.0m above sea level')).not.toBeNull()
    })

    it('returns null for anything else', () => {
        expect(parseDeviceLocation('')).toBeNull()
        expect(parseDeviceLocation('45.5 S 167.7 E')).toBeNull()
        expect(parseDeviceLocation('45°30\'6.5" X 167°45\'0.12" E 1m above sea level')).toBeNull()
    })
})

describe('deviceLocationText', () => {
    it('is what getgps prints once setgps had formatGPSString\'s string, zeros dropped', () => {
        // 6.05 seconds: two decimals out, `6.5` back
        const lat = -(45 + 30 / 60 + 6.05 / 3600)
        const sent = formatGPSString(lat, 167.75, 320.05)

        expect(deviceLocationText(sent)).toBe('45°30\'6.5" S 167°45\'0.0" E 320.5m above sea level')
        expect(parseDeviceLocation(deviceLocationText(sent)!)!.text).toBe(deviceLocationText(sent))
    })

    it('writes a negative altitude as below sea level', () => {
        expect(deviceLocationText(formatGPSString(1, 1, -2.5))).toMatch(/ 2\.50m below sea level$/)
    })

    it('returns null for a string that is not formatGPSString\'s', () => {
        expect(deviceLocationText('45.5_S_167.7_E')).toBeNull()
    })
})
