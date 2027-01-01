import {
	finishSummary, friendlyVersion, missingFirmware, transferLine, unfinishedLine, updateStep,
} from '../firmwareWords'

// #344: the operator sees builds and releases in words, never raw build strings
describe('friendlyVersion', () => {
	it('names an AI firmware build by its date', () => {
		expect(friendlyVersion('WW500_C02 20:26:50 Sep 30 2026')).toBe('30 Sep build')
		expect(friendlyVersion('WW500_C02 23:35:10 Jul  7 2026')).toBe('7 Jul build')
	})

	it('gives a BLE version as a plain release number', () => {
		expect(friendlyVersion('00.30.52')).toBe('0.30.52')
		expect(friendlyVersion('WW500-C02 V 00.30.50 Sep 16 2026')).toBe('0.30.50')
	})

	it('passes anything else through, and nothing for nothing', () => {
		expect(friendlyVersion('Unknown')).toBe('Unknown')
		expect(friendlyVersion(null)).toBe('')
	})
})

describe('missingFirmware', () => {
	it('names the camera the way the update screen names its image', () => {
		expect(missingFirmware('RP3')).toBe("The colour camera's new firmware is not available yet")
		expect(missingFirmware('HM0360')).toBe("The night-IR camera's new firmware is not available yet")
	})
})

// #374: an AI update that stopped between its two images
describe('unfinishedLine', () => {
	it('says how many images went in, when the phone heard some but not all', () => {
		expect(unfinishedLine(1, 2)).toBe('Update not finished: 1 of 2 images installed')
		expect(unfinishedLine(0, 2)).toBe('Update not finished')
		expect(unfinishedLine(2, 2)).toBe('Update not finished')
	})
})

describe('finishSummary', () => {
	const night = { version: 'WW500_C02 10:09:02 Oct  9 2026', cameraVariant: 'HM0360' }
	const colour = { version: 'WW500_C02 08:30:20 Oct 10 2026', cameraVariant: 'RP3' }

	it('names the one image finishing installs and the camera it ends on', () => {
		expect(finishSummary(1, 2, 'HM0360', [night])).toBe(
			'The last update stopped after image 1 of 2. Finishing installs the night-IR image, the 9 Oct build, '
			+ 'and puts the camera back on the night-IR camera.')
	})

	it('says both images go in again when they do', () => {
		expect(finishSummary(1, 2, 'RP3', [{ ...night, version: 'WW500_C02 08:30:12 Oct 10 2026' }, colour])).toBe(
			'The last update stopped after image 1 of 2. Finishing installs both images, the 10 Oct build, '
			+ 'and puts the camera back on the colour camera.')
	})

	it('does not count what the phone did not hear', () => {
		expect(finishSummary(0, 2, 'HM0360', [night])).toMatch(/^The last update stopped part way\. /)
	})
})

describe('updateStep', () => {
	const pair = { total: 2, done: 0 }

	it('counts the images of a two-image AI update', () => {
		expect(updateStep('himax', 'transferring', pair)).toBe('Sending image 1 of 2 to the camera')
		expect(updateStep('himax', 'flashing', { total: 2, done: 1 })).toBe('Installing image 2 of 2, which takes about a minute')
		expect(updateStep('himax', 'rebooting', pair)).toBe('Restarting the camera')
		// The check between images is the camera booting the first one (bench, 1 October 2026)
		expect(updateStep('himax', 'preflight', { total: 2, done: 1 })).toBe('Restarting the camera')
		expect(updateStep('himax', 'preflight', pair)).toBe('Checking the camera')
	})

	// #627: both images go to the camera before either is installed
	it('names the image being sent while sending, and the one being installed after', () => {
		expect(updateStep('himax', 'downloading', { total: 2, onCard: 0, done: 0 })).toBe('Downloading')
		expect(updateStep('himax', 'transferring', { total: 2, onCard: 1, done: 0 })).toBe('Sending image 2 of 2 to the camera')
		expect(updateStep('himax', 'sending', { total: 2, onCard: 2, done: 0 })).toBe('Installing image 1 of 2, which takes about a minute')
		expect(updateStep('himax', 'flashing', { total: 2, onCard: 2, done: 1 })).toBe('Installing image 2 of 2, which takes about a minute')
	})

	it('words the BLE update without images', () => {
		expect(updateStep('ble', 'downloading', null)).toBe('Downloading')
		expect(updateStep('ble', 'scanning', null)).toBe('Preparing the camera')
		expect(updateStep('ble', 'flashing', null)).toBe('Installing')
	})
})

describe('transferLine', () => {
	it('says how much is across, how fast and how long is left', () => {
		expect(transferLine(217088, 487424, 27000, 38000)).toBe('212 of 476 KB, 7.9 KB/s, about 38 s left')
		expect(transferLine(100000, 487424, 60000, 240000)).toBe('98 of 476 KB, 1.6 KB/s, about 4 min left')
	})

	it('leaves out what it does not know yet', () => {
		expect(transferLine(0, 487424, 0, 0)).toBe('0 of 476 KB')
	})
})
