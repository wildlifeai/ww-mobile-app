import { aiBuildSwitchesSafely, dayNightUpdates, needsLevelCheck, planDayNight, projectWantsDayNight, DAY_NIGHT_CHECK_INTERVAL_MINUTES, DAY_NIGHT_AI_BUILDS } from '../dayNightSwitch'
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
/** The PR 325 build the December field tests ran, with the guards */
const guardedBuild = 'WW500_C02 06:14:39 Dec 18 2026'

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
        expect(planDayNight(lightSensorIr, bothImages, fullTable, guardedBuild)).toEqual({ kind: 'on' })
        expect(planDayNight(lightSensorIr, { slotA: bothImages.slotB, slotB: bothImages.slotA }, fullTable, guardedBuild)).toEqual({ kind: 'on' })
    })

    it('stays off and quiet for a project that does not ask for it', () => {
        expect(planDayNight({ flash_mode: 'always_on', flash_led: 'ir' }, bothImages, fullTable, guardedBuild))
            .toEqual({ kind: 'off', reason: 'project' })
    })

    it('says why when the camera holds one image', () => {
        const plan = planDayNight(lightSensorIr, { slotA: 'RP3 (day/colour)', slotB: 'unknown' }, fullTable, guardedBuild)
        expect(plan).toMatchObject({ kind: 'off', reason: 'camera' })
        expect((plan as any).message).toMatch(/Update both cameras/)
    })

    it('says why when both slots hold the same camera', () => {
        const plan = planDayNight(lightSensorIr, { slotA: 'RP3 (day/colour)', slotB: 'RP3 (day/colour)' }, fullTable, guardedBuild)
        expect((plan as any).message).toMatch(/same camera/)
    })

    it('says why when the images could not be read', () => {
        expect(planDayNight(lightSensorIr, null, fullTable, guardedBuild)).toMatchObject({ kind: 'off', reason: 'camera' })
    })

    it('stays off on firmware without op26', () => {
        const shortTable = Array.from({ length: OP_PARAMETER.SLOT_SWITCH }, () => '0')
        const plan = planDayNight(lightSensorIr, bothImages, shortTable, guardedBuild)
        expect(plan).toMatchObject({ kind: 'off', reason: 'camera' })
        expect((plan as any).message).toMatch(/stays off/)
    })
})

describe('the builds known to have the switching guards', () => {
    it('stays off on the 6 Dec 2026 production build, which switches on one reading', () => {
        const plan = planDayNight(lightSensorIr, bothImages, fullTable, 'WW500_C02 18:33:53 Dec  6 2026')
        expect(plan).toMatchObject({ kind: 'off', reason: 'camera' })
        expect((plan as any).message).toMatch(/stays off/)
    })

    it('stays off when the AI build cannot be read', () => {
        expect(planDayNight(lightSensorIr, bothImages, fullTable, null)).toMatchObject({ kind: 'off', reason: 'camera' })
        expect(planDayNight(lightSensorIr, bothImages, fullTable, 'Unknown')).toMatchObject({ kind: 'off', reason: 'camera' })
    })

    it('goes on for both listed builds, whatever the spacing', () => {
        for (const build of DAY_NIGHT_AI_BUILDS) {
            expect(planDayNight(lightSensorIr, bothImages, fullTable, build)).toEqual({ kind: 'on' })
        }
        expect(aiBuildSwitchesSafely('WW500_C02 06:14:39  Dec  18 2026')).toBe(true)
    })

    // Seeed's dev has no guards, so its next production build is newer and unsafe
    it('stays off on a newer build that is not listed', () => {
        expect(planDayNight(lightSensorIr, bothImages, fullTable, 'WW500_C02 08:00:00 Dec 22 2026')).toMatchObject({ kind: 'off', reason: 'camera' })
        expect(aiBuildSwitchesSafely('WW500_C02 01:00:00 Jan  4 2027')).toBe(false)
        expect(aiBuildSwitchesSafely('WW500_C02 05:12:51 Dec 18 2026')).toBe(false)
    })
})

describe('a build that reports a light level', () => {
    const newBuild = 'WW500_C02 08:00:00 Dec 30 2026'
    const oneImage = { slotA: 'RP3 (day/colour)', slotB: 'unknown' }

    it('goes on without being listed, and still needs both images and op26', () => {
        expect(planDayNight(lightSensorIr, bothImages, fullTable, newBuild, true)).toEqual({ kind: 'on' })
        expect(planDayNight(lightSensorIr, oneImage, fullTable, newBuild, true)).toMatchObject({ kind: 'off', reason: 'camera' })
        expect(planDayNight(lightSensorIr, bothImages, ['0'], newBuild, true)).toMatchObject({ kind: 'off', reason: 'camera' })
    })

    it('is asked for a level only when that alone decides', () => {
        expect(needsLevelCheck(lightSensorIr, bothImages, fullTable, newBuild)).toBe(true)
        expect(needsLevelCheck(lightSensorIr, bothImages, fullTable, null)).toBe(true)
        expect(needsLevelCheck(lightSensorIr, bothImages, fullTable, guardedBuild)).toBe(false)
        expect(needsLevelCheck(lightSensorIr, oneImage, fullTable, newBuild)).toBe(false)
        expect(needsLevelCheck(lightSensorIr, null, fullTable, newBuild)).toBe(false)
        expect(needsLevelCheck(lightSensorIr, bothImages, ['0'], newBuild)).toBe(false)
        expect(needsLevelCheck({ flash_mode: 'off', flash_led: 'ir' }, bothImages, fullTable, newBuild)).toBe(false)
    })
})

describe('dayNightUpdates', () => {
    it('writes op26 alone when on: the light-sensor flash writes op24', () => {
        expect(dayNightUpdates(true, fullTable)).toEqual([{ index: OP_PARAMETER.SLOT_SWITCH, value: 1 }])
        expect(DAY_NIGHT_CHECK_INTERVAL_MINUTES).toBe(30)
    })

    it('writes nothing when off, or on firmware without op26', () => {
        expect(dayNightUpdates(false, fullTable)).toEqual([])
        expect(dayNightUpdates(true, Array.from({ length: OP_PARAMETER.SLOT_SWITCH }, () => '0'))).toEqual([])
    })
})
