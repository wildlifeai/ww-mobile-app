/**
 * @format
 */

import { NativeEventEmitter } from "react-native"
import { render } from "@testing-library/react-native"
import { App } from "../src/App"

// Note: import explicitly to use the types shipped with jest.
import { it } from "@jest/globals"

// The shared @react-navigation/native mock in tests/setup/sanitySetup.ts cannot
// build a stack navigator, so this mounts App's providers without its screens.
// The react-test-renderer call this test made before RNTL 14 never flushed the
// render, so it never reached the screens either.
jest.mock("../src/navigation", () => ({ MainNavigation: () => null }))

it("renders correctly", async () => {
	// The test setup automocks NativeEventEmitter, and the BLE listeners remove
	// their subscriptions on unmount
	;(NativeEventEmitter.prototype.addListener as jest.Mock).mockReturnValue({ remove: jest.fn() })

	const { unmount } = await render(<App />)
	await unmount()
})
