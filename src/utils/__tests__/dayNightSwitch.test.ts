import { dayNightUpdates, planDayNight, projectWantsDayNight, DAY_NIGHT_CHECK_INTERVAL_MINUTES } from '../dayNightSwitch'
import { OP_PARAMETER } from '../../hooks/useDeviceSettings'

/**
 * Day/night switching goes on for a light-sensor IR project on a camera that
 * holds both images, and for nothing else (Victor, 15 December 2026). The
 * five-camera trial is why: three colour cameras kept their image all night
 * under an IR flash they cannot see.
 */
const lightSensorIr = { flash_mode: 'light_sensor', flash_led: 'ir' }
const fullTable = Array.from({ length: 39 }, () => '0')
const bothImages = { slotA: 'RP3 (day/colour)', slotB: 'HM0360 (night/IR)' }

describe('projectWantsDayNight', () => {
    it('is true only for the light sensor with the IR LED', () => {
        expect(projectWantsDayNight(lightSensorIr)).toBe(true)
        expect(projectWantsDayNight({ flash_mode: 'light_sensor', flash_led: 'white' })).toBe(false)
        expect(projectWantsDayNight({ flash_mode: 'always_on', flash_led: 'ir' })).toBe(false)
        expect(projectWantsDayNight({ flash_mode: 'time_of_day', flash_led: 'ir' })).toBe(false)
        expect(projectWantsDayNight({ flash_mode: 'off', flash_led: 'ir' })).toBe(false)
        expect(projectWantsDayNight(null)).toBe(false)
    })
})

describe('planDayNight', () => {
    it('turns switching on with both images, in either slot order', () => {
        expect(planDayNight(lightSensorIr, bothImages, fullTable)).toEqual({ kind: 'on' })
        expect(planDayNight(lightSensorIr, { slotA: bothImages.slotB, slotB: bothImages.slotA }, fullTable)).toEqual({ kind: 'on' })
    })

    it('stays off and quiet for a project that does not ask for it', () => {
        expect(planDayNight({ flash_mode: 'always_on', flash_led: 'ir' }, bothImages, fullTable))
            .toEqual({ kind: 'off', reason: 'project' })
    })

    it('says why when the camera holds one image', () => {
        const plan = planDayNight(lightSensorIr, { slotA: 'RP3 (day/colour)', slotB: 'unknown' }, fullTable)
        expect(plan).toMatchObject({ kind: 'off', reason: 'camera' })
        expect((plan as any).message).toMatch(/Update both cameras/)
    })

    it('says why when both slots hold the same camera', () => {
        const plan = planDayNight(lightSensorIr, { slotA: 'RP3 (day/colour)', slotB: 'RP3 (day/colour)' }, fullTable)
        expect((plan as any).message).toMatch(/same camera/)
    })

    it('says why when the images could not be read', () => {
        expect(planDayNight(lightSensorIr, null, fullTable)).toMatchObject({ kind: 'off', reason: 'camera' })
    })

    it('stays off on firmware without op26', () => {
        const shortTable = Array.from({ length: OP_PARAMETER.SLOT_SWITCH }, () => '0')
        const plan = planDayNight(lightSensorIr, bothImages, shortTable)
        expect(plan).toMatchObject({ kind: 'off', reason: 'camera' })
        expect((plan as any).message).toMatch(/too old/)
    })
})

describe('dayNightUpdates', () => {
    it('writes op24 then op26 when on', () => {
        expect(dayNightUpdates(true, fullTable)).toEqual([
            { index: OP_PARAMETER.AE_CHECK_INTERVAL, value: DAY_NIGHT_CHECK_INTERVAL_MINUTES },
            { index: OP_PARAMETER.SLOT_SWITCH, value: 1 },
        ])
    })

    it('writes nothing when off, or on firmware without op26', () => {
        expect(dayNightUpdates(false, fullTable)).toEqual([])
        expect(dayNightUpdates(true, Array.from({ length: OP_PARAMETER.SLOT_SWITCH }, () => '0'))).toEqual([])
    })
})
