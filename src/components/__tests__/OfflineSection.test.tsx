import { act, fireEvent, render, screen, within } from "@testing-library/react-native"
import { formatSize, OfflineSection } from "../OfflineSection"
import OfflinePrefetchService, { measureOfflineFiles } from "../../services/OfflinePrefetchService"
import { firmwareKept, offlineProjects, setFirmwareKept, setProjectKept } from "../../services/offlineChoices"

jest.mock("../../services/OfflinePrefetchService", () => ({
	__esModule: true,
	default: { request: jest.fn(), whenIdle: jest.fn(), subscribe: jest.fn() },
	measureOfflineFiles: jest.fn(),
}))
jest.mock("../../services/offlineChoices", () => ({
	firmwareKept: jest.fn(),
	offlineProjects: jest.fn(),
	setFirmwareKept: jest.fn(),
	setProjectKept: jest.fn(),
}))
jest.mock("../../utils/logger", () => ({ log: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }))
// The shared mock leaves out List.Item's description and right side, where the size and the switch sit
jest.mock("react-native-paper", () => {
	const React = require("react")
	const RN = require("react-native")
	return {
		List: {
			Section: ({ children }: any) => children,
			Subheader: ({ children }: any) => React.createElement(RN.Text, null, children),
			Icon: () => null,
			Item: ({ title, description, right, onPress, testID }: any) =>
				React.createElement(RN.Pressable, { onPress, testID },
					React.createElement(RN.Text, null, title),
					description ? React.createElement(RN.Text, null, description) : null,
					right?.({})),
		},
		Switch: ({ value, onValueChange }: any) =>
			React.createElement(RN.Text, { testID: "switch", onPress: () => onValueChange(!value) }, value ? "on" : "off"),
	}
})

const prefetch = OfflinePrefetchService as jest.Mocked<typeof OfflinePrefetchService>
const measure = measureOfflineFiles as jest.Mock

const MB = 1024 * 1024
const PROJECTS = [
	{ id: "kea", name: "Kea Survey", modelId: "m-kea", kept: false },
	{ id: "rat", name: "Rat Watch", modelId: "m-rat", kept: true },
]
const SIZES = { firmware: 1.5 * MB, projects: { kea: 0, rat: 2.25 * MB }, total: 3.75 * MB }

/** Lets the stored choices, the pass and the sizes arrive. */
const settle = () => act(async () => {})

async function renderSection() {
	await render(<OfflineSection />)
	await settle()
}

const row = (testID: string) => within(screen.getByTestId(testID))

/**
 * #345: Settings, Offline lets the user choose what the phone keeps for use
 * without a signal, and shows what each choice costs.
 */
describe("Settings, Offline", () => {
	/** What offlineChoices has stored, so a choice reads back as it would */
	let stored: { firmware: boolean, projects: typeof PROJECTS }

	beforeEach(() => {
		stored = { firmware: true, projects: PROJECTS.map(p => ({ ...p })) }
		;(firmwareKept as jest.Mock).mockImplementation(async () => stored.firmware)
		;(offlineProjects as jest.Mock).mockImplementation(async () => stored.projects)
		;(setFirmwareKept as jest.Mock).mockImplementation(async (kept: boolean) => { stored.firmware = kept })
		;(setProjectKept as jest.Mock).mockImplementation(async (id: string, kept: boolean) => {
			stored.projects = stored.projects.map(p => (p.id === id ? { ...p, kept } : p))
		})
		measure.mockResolvedValue(SIZES)
		prefetch.whenIdle.mockResolvedValue(undefined)
		prefetch.subscribe.mockReturnValue(jest.fn())
	})

	it("shows Software updates, each project with its switch, the space each takes and a total", async () => {
		await renderSection()

		expect(screen.getByText("Offline")).toBeTruthy()
		expect(row("offline-software-updates").getByText("Software updates")).toBeTruthy()
		expect(row("offline-software-updates").getByText("1.5 MB")).toBeTruthy()
		expect(row("offline-software-updates").getByText("on")).toBeTruthy()

		expect(row("offline-project-kea").getByText("Kea Survey")).toBeTruthy()
		expect(row("offline-project-kea").getByText("0 B")).toBeTruthy()
		expect(row("offline-project-kea").getByText("off")).toBeTruthy()
		expect(row("offline-project-rat").getByText("Rat Watch")).toBeTruthy()
		expect(row("offline-project-rat").getByText("2.3 MB")).toBeTruthy()
		expect(row("offline-project-rat").getByText("on")).toBeTruthy()

		expect(row("offline-total").getByText("Total")).toBeTruthy()
		expect(row("offline-total").getByText("3.8 MB")).toBeTruthy()
		expect(measure).toHaveBeenCalledWith(PROJECTS)
	})

	it("shows Software updates off as stored", async () => {
		stored.firmware = false
		await renderSection()

		expect(row("offline-software-updates").getByText("off")).toBeTruthy()
	})

	it("stores a project's choice, applies it at once and measures again", async () => {
		await renderSection()
		measure.mockResolvedValue({ ...SIZES, projects: { kea: 0, rat: 0 }, total: 1.5 * MB })

		await fireEvent.press(row("offline-project-rat").getByTestId("switch"))
		await settle()

		expect(setProjectKept).toHaveBeenCalledWith("rat", false)
		expect(prefetch.request).toHaveBeenCalledTimes(1)
		expect(row("offline-project-rat").getByText("off")).toBeTruthy()
		expect(row("offline-project-rat").getByText("0 B")).toBeTruthy()
		expect(row("offline-total").getByText("1.5 MB")).toBeTruthy()
	})

	it("switches a project on from a tap on its row too", async () => {
		await renderSection()

		await fireEvent.press(screen.getByTestId("offline-project-kea"))
		await settle()

		expect(setProjectKept).toHaveBeenCalledWith("kea", true)
		expect(prefetch.request).toHaveBeenCalledTimes(1)
	})

	it("stores Software updates and applies it at once", async () => {
		await renderSection()

		await fireEvent.press(row("offline-software-updates").getByTestId("switch"))
		await settle()

		expect(setFirmwareKept).toHaveBeenCalledWith(false)
		expect(prefetch.request).toHaveBeenCalledTimes(1)
		expect(row("offline-software-updates").getByText("off")).toBeTruthy()
	})

	it("measures again when the pre-download lands or removes a file", async () => {
		await renderSection()
		const listener = prefetch.subscribe.mock.calls[0][0]
		measure.mockResolvedValue({ ...SIZES, total: 9 * MB })

		await act(async () => { listener() })

		expect(row("offline-total").getByText("9.0 MB")).toBeTruthy()
	})

	it("lists no projects on a phone with none, and still shows Software updates and the total", async () => {
		stored.projects = []
		measure.mockResolvedValue({ firmware: 0, projects: {}, total: 0 })
		await renderSection()

		expect(screen.queryByTestId(/offline-project-/)).toBeNull()
		expect(row("offline-software-updates").getByText("0 B")).toBeTruthy()
		expect(row("offline-total").getByText("0 B")).toBeTruthy()
	})
})

describe("formatSize", () => {
	it("says bytes, kilobytes, megabytes and gigabytes as a person would", () => {
		expect(formatSize(0)).toBe("0 B")
		expect(formatSize(900)).toBe("900 B")
		expect(formatSize(73 * 1024)).toBe("73 KB")
		expect(formatSize(1.24 * MB)).toBe("1.2 MB")
		expect(formatSize(1.1 * 1024 * MB)).toBe("1.1 GB")
	})
})
