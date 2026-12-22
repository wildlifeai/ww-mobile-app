/**
 * The flash brightness (percent) a deployment starts with, for the photos
 * (op9) and the motion-detection frames (op22) alike.
 *
 * Until 0.0.78 every deployment ran op9 at 5%, which did not light the scene
 * at night in the December 2026 field trial. Victor chose 50 for both on 22
 * December 2026.
 */
export const DEFAULT_CAPTURE_FLASH_BRIGHTNESS = 50

/** The steps Start Monitoring offers. The LED driver has 16 levels. */
export const CAPTURE_FLASH_BRIGHTNESS_STEPS = [5, 10, 25, 50, 75, 100]
