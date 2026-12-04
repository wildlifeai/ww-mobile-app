import { act, fireEvent, render, screen } from "@testing-library/react-native"
import { Alert, Keyboard, StyleSheet, View } from "react-native"
import { DeploymentMonitorView } from "../DeploymentMonitorView"

jest.mock("../../../../theme", () => ({
	useExtendedTheme: () => ({ colors: { background: "#fff", surface: "#fff", surfaceVariant: "#eee", onSurface: "#000", onSurfaceVariant: "#333", primary: "#00f", error: "red", outline: "#999" } }),
}))
jest.mock("../../hooks/useDeploymentMonitor", () => ({
	useDeploymentMonitor: () => ({
		stats: { photoCount: 0, motionCount: 0, timelapseCount: 0, deviceImageCount: null, timeActiveMs: 0 },
		activityLog: [],
	}),
}))
jest.mock("../LiveActivityLog", () => ({ LiveActivityLog: () => null }))
jest.mock("../../../../services/deploymentAccess", () => ({ END_REFUSED_TITLE: "Cannot End This Deployment" }))

const view = async (stopBlockedReason?: string | null) => {
	const onStopMonitoring = jest.fn()
	await render(
		<DeploymentMonitorView
			device={null}
			onContinueMonitoring={jest.fn()}
			onStopMonitoring={onStopMonitoring}
			stopBlockedReason={stopBlockedReason}
		/>,
	)
	return onStopMonitoring
}

/**
 * #450: someone who may not end the deployment, a viewer, is told who can
 * when they press Stop Monitoring, instead of being asked for notes for an
 * end that would not happen.
 */
describe("DeploymentMonitorView, Stop Monitoring", () => {
	beforeEach(() => {
		jest.spyOn(Alert, "alert").mockImplementation(() => {})
		// The notes page's KeyboardAvoidingView removes its listener on unmount
		jest.spyOn(Keyboard, "addListener").mockReturnValue({ remove: jest.fn() } as any)
	})

	it("says why instead of asking for notes when the account may not end it", async () => {
		const reason = "You are a viewer in \"Sinbad Gully\", and viewers cannot end deployments. Only Tui Smith, who started it, or a project admin can end it."
		const onStopMonitoring = await view(reason)

		await fireEvent.press(screen.getByText("Stop Monitoring"))

		expect(Alert.alert).toHaveBeenCalledWith("Cannot End This Deployment", reason)
		expect(screen.queryByText("Confirm Stop")).toBeNull()
		expect(onStopMonitoring).not.toHaveBeenCalled()
	})

	it("asks for notes when it may", async () => {
		await view(null)

		await fireEvent.press(screen.getByText("Stop Monitoring"))

		expect(Alert.alert).not.toHaveBeenCalled()
		expect(screen.getByText("Confirm Stop")).toBeTruthy()
	})

	// 26 October 2026: one Notes box, its examples behind the "?"
	it("asks for notes in one box and passes them on", async () => {
		const onStopMonitoring = await view(null)
		await fireEvent.press(screen.getByText("Stop Monitoring"))

		expect(screen.queryByText("Deployment Notes")).toBeNull()
		await fireEvent.press(screen.getByLabelText("Help: Notes"))
		expect(Alert.alert).toHaveBeenCalledWith("Notes", expect.stringContaining("SD card full"))

		await fireEvent.changeText(screen.getByLabelText("Notes"), "Lens fogged")
		await fireEvent.press(screen.getByText("Confirm Stop"))
		expect(onStopMonitoring).toHaveBeenCalledWith("Lens fogged")
	})
})

/**
 * #610: on iOS the keyboard stayed up over Confirm Stop. Return adds a new
 * line in the Notes box, so nothing closed it, and the end had to happen
 * without notes.
 */
describe("DeploymentMonitorView, end notes and the keyboard", () => {
	beforeEach(() => {
		jest.spyOn(Alert, "alert").mockImplementation(() => {})
		jest.spyOn(Keyboard, "addListener").mockReturnValue({ remove: jest.fn() } as any)
	})

	it("closes the keyboard on a tap outside the box, and Confirm Stop still takes the notes", async () => {
		const dismiss = jest.spyOn(Keyboard, "dismiss").mockImplementation(() => {})
		const onStopMonitoring = await view(null)
		await fireEvent.press(screen.getByText("Stop Monitoring"))

		await fireEvent.changeText(screen.getByLabelText("Notes"), "Battery low, card swapped")
		await fireEvent.press(screen.getByTestId("end-notes-area"))
		expect(dismiss).toHaveBeenCalledTimes(1)

		await fireEvent.press(screen.getByText("Confirm Stop"))
		expect(onStopMonitoring).toHaveBeenCalledWith("Battery low, card swapped")
	})

	it("keeps the Notes box and its help reachable by a screen reader", async () => {
		await view(null)
		await fireEvent.press(screen.getByText("Stop Monitoring"))

		// The tap-outside wrapper must not merge the page into one element
		expect(screen.getByTestId("end-notes-area").props.accessible).toBe(false)
		expect(screen.getByLabelText("Notes")).toBeTruthy()
		expect(screen.getByLabelText("Help: Notes")).toBeTruthy()
	})

	it("lifts the buttons by the whole keyboard under the header and the offline banner", async () => {
		// An 844 point iPhone window: the page starts 150 points down, under the
		// header and the offline banner, and runs to the bottom. The keyboard is
		// 336 points, its top at 508.
		jest.spyOn(View.prototype as any, "measureInWindow").mockImplementation((callback: any) => callback(0, 150, 390, 694))
		await view(null)
		await fireEvent.press(screen.getByText("Stop Monitoring"))

		const notesArea = screen.getByTestId("end-notes-area")
		const page = notesArea.parent!
		await fireEvent(notesArea, "layout", { nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 580 } } })
		await fireEvent(page, "layout", { persist: () => {}, nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 694 } } })

		const keyboardWillShow = (Keyboard.addListener as jest.Mock).mock.calls.find(([name]) => name === "keyboardWillShow")![1]
		await act(async () => {
			keyboardWillShow({ endCoordinates: { screenX: 0, screenY: 508, width: 390, height: 336 } })
		})

		// Measured against its parent alone it would pad 694 - 508 = 186, and
		// the keyboard would cover the bottom 150 points: the buttons
		expect(StyleSheet.flatten(page.props.style).paddingBottom).toBe(336)
	})
})
