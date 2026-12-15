import { fireEvent, render, screen, waitFor } from "@testing-library/react-native"
import { Alert } from "react-native"
import { FirmwareUpdateScreen } from "../FirmwareUpdateScreen"

const mockParams: { current: any } = { current: {} }
const mockSetOptions = jest.fn()
jest.mock("@react-navigation/native", () => ({
	useRoute: () => ({ params: mockParams.current }),
	useNavigation: () => ({ setOptions: mockSetOptions, goBack: jest.fn(), navigate: jest.fn() }),
}))

jest.mock("../../../redux", () => ({
	useAppSelector: (select: any) => select({ devices: { "dev-1": { id: "dev-1", name: "WILD-7VQI", connected: true } } }),
}))

const mockStartUpdate = jest.fn()
const build = (id: string, variant: "RP3" | "HM0360") => ({
	id, version: "WW500_C02 20:26:50 Sep 30 2026", buildDate: "2026-09-30", cameraVariant: variant, name: id,
})
// What a test changes in the hook's answer, over the defaults below
const mockHook: { current: Record<string, unknown> } = { current: {} }
jest.mock("../hooks/useFirmwareUpdate", () => ({
	firmware83Filename: (_v: string, _d: string, variant: string) => `${variant === "RP3" ? "R" : "H"}6930K26.IMG`,
	useFirmwareUpdate: () => ({
		progress: 0, statusLabel: "", isUpdating: false, isComplete: false, isFailed: false, progressLogs: [],
		errorMsg: null, downloadState: null, downloadProgress: null, fileTransferProgress: null, passImage: null, phase: "idle",
		batteryLevel: 80, isBatteryLow: false, isLikelyExternalPower: false,
		previousVersion: "WW500_C02 04:18:11 Sep 23 2026", newVersion: null, latestFirmware: null,
		isPreflightDone: true, sdCardFiles: [],
		availableDbFirmwares: [build("fw-rp3", "RP3"), build("fw-hm", "HM0360")],
		runningVariant: "HM0360", pairProgress: null,
		startUpdate: mockStartUpdate, cancelUpdate: jest.fn(),
		...mockHook.current,
	}),
}))
jest.mock("../../../hooks/useOfflineFiles", () => ({ useFirmwareOnPhone: () => null }))
const mockPick = jest.fn()
const mockDiscard = jest.fn(async (_file: unknown) => {})
jest.mock("../../../services/bleFirmwareFile", () => ({
	pickBleFirmwareFile: () => mockPick(),
	discardBleFirmwareFile: (file: unknown) => mockDiscard(file),
}))
const mockPickAi = jest.fn()
const mockDiscardAi = jest.fn(async (_file: unknown) => {})
jest.mock("../../../services/aiImageFile", () => ({
	pickAiImageFile: () => mockPickAi(),
	discardAiImageFile: (file: unknown) => mockDiscardAi(file),
}))
jest.mock("../../../services/ReferenceDataService", () => ({
	__esModule: true,
	default: { syncFirmware: jest.fn(() => Promise.resolve()) },
}))
jest.mock("../../../theme", () => ({
	useExtendedTheme: () => ({ colors: { error: "red", primary: "green", surfaceVariant: "#222", onSurfaceVariant: "#ccc" }, spacing: 16 }),
}))
jest.mock("../../../components/ui/WWSelect", () => ({ WWSelect: () => null }))
jest.mock("../../../components/FileTransferProgressCard", () => {
	const React = require("react")
	const RN = require("react-native")
	return { FileTransferProgressCard: ({ title, filename }: any) => React.createElement(RN.Text, null, `${title}: ${filename}`) }
})
jest.mock("react-native-paper", () => {
	const React = require("react")
	const RN = require("react-native")
	const text = ({ children, onPress }: any) => React.createElement(RN.Text, { onPress }, children)
	const nothing = () => null
	return {
		Text: text,
		Button: ({ children, onPress, disabled }: any) =>
			React.createElement(RN.Text, { onPress: disabled ? undefined : onPress, accessibilityState: { disabled: !!disabled } }, children),
		ActivityIndicator: nothing,
		ProgressBar: nothing,
		IconButton: nothing,
		Checkbox: { Android: nothing },
		RadioButton: Object.assign(nothing, { Group: ({ children }: any) => React.createElement(RN.View, null, children), Android: nothing }),
	}
})

/**
 * The Engineer Console's firmware updates (#344): the AI update with its build
 * picker and source choice, and the Bluetooth update.
 */
describe("FirmwareUpdateScreen", () => {
	beforeEach(() => {
		mockStartUpdate.mockClear()
		mockSetOptions.mockClear()
		mockHook.current = {}
	})

	it("offers the build picker and the source choice", async () => {
		mockParams.current = { deviceId: "dev-1", target: "himax" }
		await render(<FirmwareUpdateScreen />)

		expect(screen.getByText(/Advanced: flash a specific image/)).toBeTruthy()
		expect(screen.queryByText(/^Update from/)).toBeNull()
		expect(mockSetOptions).not.toHaveBeenCalled()
	})

	// #436: the card named the build picked under Advanced, R6930K26.IMG here,
	// while the pair update sent the night image
	it("names the file the update is sending on the transfer card", async () => {
		mockParams.current = { deviceId: "dev-1", target: "himax" }
		mockHook.current = {
			isUpdating: true, phase: "transferring", pairProgress: { total: 2, done: 0 },
			fileTransferProgress: { percentage: 40, bytesSent: 200000, totalBytes: 500000, elapsedMs: 25000, estimatedRemainingMs: 30000, phase: "transferring" },
			passImage: { filename: "H6930K26.IMG", locationPath: "himax/hm0360.img" },
		}
		await render(<FirmwareUpdateScreen />)

		expect(screen.getByText("Transferring to Device: H6930K26.IMG")).toBeTruthy()
		expect(screen.queryByText(/R6930K26/)).toBeNull()
	})

	// #437: with one camera's build in the catalogue the pair cannot start, and
	// the screen said "No firmware images available" and suggested a sync
	describe("with only the night-IR build in the catalogue", () => {
		beforeEach(() => {
			mockHook.current = { availableDbFirmwares: [build("fw-hm", "HM0360")] }
		})

		it("names the missing build, without suggesting a sync", async () => {
			mockParams.current = { deviceId: "dev-1", target: "himax" }
			await render(<FirmwareUpdateScreen />)

			expect(screen.getByText(/^No 🎨 Colour \(RP3\) build in the firmware catalogue, and both cameras update together\./)).toBeTruthy()
			expect(screen.queryByText(/No firmware images available|sync the app/)).toBeNull()
			// The button, not its label: since @testing-library/react-native 14.1.1 a Text is disabled only by its own props
			expect(screen.getByText("Update both cameras").parent).toBeDisabled()
		})
	})

	// #374: the camera ran the colour image at its latest build, the night
	// slot kept an older one, and this screen said "Up to date."
	describe("after an update that stopped between its images", () => {
		const FINISH = "The last update stopped after image 1 of 2. Finishing installs the night-IR image, "
			+ "the 30 Sep build, and puts the camera back on the night-IR camera."

		beforeEach(() => {
			mockHook.current = {
				previousVersion: "WW500_C02 20:26:50 Sep 30 2026",
				runningVariant: "RP3",
				cameraSlots: { activeSlot: 0, running: "RP3 (day/colour)", slotA: "RP3 (day/colour)", slotB: "HM0360 (night/IR)", autoSwitch: false },
				updateRecord: {
					startedAt: "2026-10-09T10:49:00.000Z", endVariant: "HM0360", startActiveSlot: 1,
					startVersion: "WW500_C02 04:18:11 Sep 23 2026",
					images: [
						{ variant: "RP3", version: "WW500_C02 20:26:50 Sep 30 2026", filename: "R6930K26.IMG" },
						{ variant: "HM0360", version: "WW500_C02 20:26:50 Sep 30 2026", filename: "H6930K26.IMG" },
					],
					sent: 1, flashed: 1,
				},
			}
		})

		it("says what finishing does", async () => {
			mockParams.current = { deviceId: "dev-1", target: "himax" }
			await render(<FirmwareUpdateScreen />)

			expect(screen.getByText(FINISH)).toBeTruthy()
			expect(screen.getByText("Finish update")).toBeTruthy()
			expect(screen.queryByText(/up to date/)).toBeNull()
			// The general description would say two passes ending on the camera in use
			expect(screen.queryByText(/finishes on the camera it is using now/)).toBeNull()
		})
	})
})

/**
 * A camera in its DFU bootloader opens the Bluetooth update straight from the
 * Engineer Console, which offers the catalogue's latest or a package picked on
 * the phone, for a build the catalogue does not have (the old DFU screen's job).
 */
describe("FirmwareUpdateScreen, Bluetooth", () => {
	beforeEach(() => {
		mockStartUpdate.mockClear()
		mockHook.current = {}
		mockParams.current = { deviceId: "dev-1", target: "ble" }
	})

	it("flashes a package picked on the phone, then drops the copy", async () => {
		const file = { uri: "file:///cache/ble_firmware_1.zip", name: "ww500_ble_0.30.62.zip" }
		mockPick.mockResolvedValue(file)
		await render(<FirmwareUpdateScreen />)

		await fireEvent.press(screen.getByText("Flash a file from this phone"))

		await waitFor(() => expect(mockStartUpdate).toHaveBeenCalledWith({ bleFile: file }))
		await waitFor(() => expect(mockDiscard).toHaveBeenCalledWith(file))
	})

	it("does nothing when the picker is cancelled", async () => {
		mockPick.mockResolvedValue(null)
		await render(<FirmwareUpdateScreen />)

		await fireEvent.press(screen.getByText("Flash a file from this phone"))

		await waitFor(() => expect(mockPick).toHaveBeenCalled())
		expect(mockStartUpdate).not.toHaveBeenCalled()
	})
})

/**
 * #629: an AI image picked on the phone, for a test build the catalogue does
 * not have, under Advanced. It is sent and installed as one image, named for
 * its build and camera, and the camera is asked only when the file does not say.
 */
describe("FirmwareUpdateScreen, an AI image from the phone", () => {
	// The build's time and date side by side, as a build of Seeed dev carries them
	const bytesOf = (camera: string) =>
		Uint8Array.from(`ckBS\0\0WW500_C02\0\x0009:03:13\0\0\0\0Dec  3 2026\0${camera}`, ch => ch.charCodeAt(0))
	const pick = async (name: string, bytes: Uint8Array) => {
		const file = { uri: "file:///cache/ai_image_1.img", name, bytes }
		mockPickAi.mockResolvedValue(file)
		await render(<FirmwareUpdateScreen />)
		await fireEvent.press(screen.getByText(/Advanced: flash a specific image/))
		await fireEvent.press(screen.getByText("Flash an image from this phone"))
		return file
	}

	beforeEach(() => {
		mockStartUpdate.mockClear()
		mockDiscardAi.mockClear()
		mockHook.current = {}
		mockParams.current = { deviceId: "dev-1", target: "himax" }
	})

	it("sends an image whose file names its camera without asking, then drops the copy", async () => {
		const alert = jest.spyOn(Alert, "alert")
		const file = await pick("output.img", bytesOf("\0RP3\0"))

		await waitFor(() => expect(mockStartUpdate).toHaveBeenCalledWith({
			himaxFile: {
				name: "output.img", bytes: file.bytes, filename: "R6930K26.IMG", variant: "RP3",
				version: "WW500_C02 09:03:13 Dec  3 2026",
			},
		}))
		expect(alert).not.toHaveBeenCalled()
		await waitFor(() => expect(mockDiscardAi).toHaveBeenCalledWith(file))
	})

	it("asks which camera when the file does not say", async () => {
		const alert = jest.spyOn(Alert, "alert").mockImplementation((_title, _message, buttons) => {
			buttons?.find(button => button.text === "Night-IR (HM0360)")?.onPress?.()
		})
		await pick("output.img", bytesOf(""))

		await waitFor(() => expect(mockStartUpdate).toHaveBeenCalledWith({
			himaxFile: expect.objectContaining({ variant: "HM0360", filename: "H6930K26.IMG" }),
		}))
		expect(alert).toHaveBeenCalledWith("Which camera is this image for?", expect.stringContaining("output.img, 3 Dec 09:03 build"), expect.any(Array), expect.any(Object))
	})

	it("sends nothing when the engineer cancels the question", async () => {
		jest.spyOn(Alert, "alert").mockImplementation((_title, _message, buttons) => {
			buttons?.find(button => button.text === "Cancel")?.onPress?.()
		})
		const file = await pick("output.img", bytesOf(""))

		await waitFor(() => expect(mockDiscardAi).toHaveBeenCalledWith(file))
		expect(mockStartUpdate).not.toHaveBeenCalled()
	})

	it("sends nothing that is not an AI processor image", async () => {
		const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {})
		const file = await pick("ww500_ble_0.30.62.zip", Uint8Array.from("PK\x03\x04", ch => ch.charCodeAt(0)))

		await waitFor(() => expect(mockDiscardAi).toHaveBeenCalledWith(file))
		expect(alert).toHaveBeenCalledWith("Not an AI processor image", expect.stringContaining("ww500_ble_0.30.62.zip"))
		expect(mockStartUpdate).not.toHaveBeenCalled()
	})
})

/**
 * #627: the firmware has no command to delete a file, so once both images are
 * on the card a repeated test sent nothing (Charles Palmer's request). Advanced
 * sends them again, off by default and only while Advanced is open.
 */
describe("FirmwareUpdateScreen, sending the files again", () => {
	const RESEND = "Send the files again, even when the card already has them"

	beforeEach(() => {
		mockStartUpdate.mockClear()
		mockParams.current = { deviceId: "dev-1", target: "himax" }
		// Both images on the card, so the update would otherwise send nothing
		mockHook.current = { sdCardFiles: ["R6930K26.IMG", "H6930K26.IMG"] }
	})

	it("is off by default", async () => {
		await render(<FirmwareUpdateScreen />)
		await fireEvent.press(screen.getByText("Update both cameras"))

		expect(mockStartUpdate).toHaveBeenCalledWith(expect.objectContaining({ himaxSource: "sdcard", resendFiles: false }))
	})

	it("says it checks the card when off, and that it downloads and sends both when ticked", async () => {
		await render(<FirmwareUpdateScreen />)
		expect(screen.getByText(/images on the SD card, sends any that do not match the release/)).toBeTruthy()
		await fireEvent.press(screen.getByText(/Advanced: flash a specific image/))
		await fireEvent.press(screen.getByText(RESEND))

		expect(screen.getByText(/Downloads the .* images from the cloud, sends both to the SD card/)).toBeTruthy()
		expect(screen.queryByText(/images on the SD card, sends any/)).toBeNull()
	})

	it("sends both images from the cloud when ticked", async () => {
		await render(<FirmwareUpdateScreen />)
		await fireEvent.press(screen.getByText(/Advanced: flash a specific image/))
		await fireEvent.press(screen.getByText(RESEND))
		await fireEvent.press(screen.getByText("Update both cameras (cloud)"))

		expect(mockStartUpdate).toHaveBeenCalledWith(expect.objectContaining({ himaxSource: "download", resendFiles: true }))
	})

	it("counts only while Advanced is open", async () => {
		await render(<FirmwareUpdateScreen />)
		await fireEvent.press(screen.getByText(/Advanced: flash a specific image/))
		await fireEvent.press(screen.getByText(RESEND))
		await fireEvent.press(screen.getByText(/Hide advanced/))
		await fireEvent.press(screen.getByText("Update both cameras"))

		expect(mockStartUpdate).toHaveBeenCalledWith(expect.objectContaining({ resendFiles: false }))
	})
})

/**
 * #527: image 2's install cannot go across an older Bluetooth firmware, so with
 * the Bluetooth firmware behind the AI update stops after image 1, as Update
 * software does, and the screen says what comes next.
 */
describe("FirmwareUpdateScreen, with the Bluetooth firmware behind", () => {
	beforeEach(() => {
		mockStartUpdate.mockClear()
		mockParams.current = { deviceId: "dev-1", target: "himax" }
	})

	it("says the update stops after image 1, and asks it to", async () => {
		mockHook.current = { bleBehind: true }
		await render(<FirmwareUpdateScreen />)

		expect(screen.getByText(/installs the first and stops\. Update the Bluetooth firmware next/)).toBeTruthy()
		await fireEvent.press(screen.getByText("Update both cameras (cloud)"))
		expect(mockStartUpdate).toHaveBeenCalledWith(expect.objectContaining({ stopAfterFirstImage: true }))
	})

	it("does not stop when the Bluetooth firmware is current", async () => {
		mockHook.current = { bleBehind: false }
		await render(<FirmwareUpdateScreen />)

		expect(screen.queryByText(/Bluetooth firmware is older/)).toBeNull()
		await fireEvent.press(screen.getByText("Update both cameras (cloud)"))
		expect(mockStartUpdate).toHaveBeenCalledWith(expect.objectContaining({ stopAfterFirstImage: false }))
	})

	it("says what to do next once it has stopped", async () => {
		mockHook.current = {
			bleBehind: true, isComplete: true, stoppedAfterFirstImage: true,
			pairProgress: { total: 2, onCard: 2, done: 1 }, newVersion: null,
		}
		await render(<FirmwareUpdateScreen />)

		expect(screen.getByText("Image 1 of 2 Installed")).toBeTruthy()
		expect(screen.getByText(/Update the Bluetooth firmware next, from Firmware\s+Status, then open this screen again and tap Finish update\./)).toBeTruthy()
		expect(screen.queryByText(/Both Cameras Updated|Firmware Updated Successfully|sent the reset command/)).toBeNull()
	})
})
