/**
 * The links the app answers, read the way the app reads them: React Navigation's own container
 * with the app's `linking` options, and `useDeepLinking` beside it as `MainNavigation` calls it,
 * both fed by the same `expo-linking` events (#636).
 *
 * The stack is a bare navigator on React Navigation's `StackRouter`, the router the app's
 * native stack runs on, so what a link does to the stack is the library's own answer and no
 * native view is needed. `expo-linking`'s `parse` is the real one: a custom scheme's first
 * segment is a hostname to it, not a path, so `useDeepLinking` reads the two together (#666).
 */
import { act, render } from "@testing-library/react-native"
import {
	NavigationContainer,
	StackRouter,
	createNavigationContainerRef,
	createNavigatorFactory,
	useNavigationBuilder,
} from "@react-navigation/native"
import { linking } from "../linking"
import { useDeepLinking } from "../../hooks/useDeepLinking"
import { RootStackParamList } from "../types"

jest.unmock("@react-navigation/native")

const mockUrlListeners = new Set<(event: { url: string }) => void>()
let mockInitialUrl: string | null = null

jest.mock("expo-linking", () => ({
	...jest.requireActual("expo-linking"),
	createURL: () => "wildlifewatcher://",
	getInitialURL: () => Promise.resolve(mockInitialUrl),
	addEventListener: (_type: string, listener: (event: { url: string }) => void) => {
		mockUrlListeners.add(listener)
		return { remove: () => mockUrlListeners.delete(listener) }
	},
}))

// expo-linking asks native modules the shared mocks leave out whether the app has its own
// scheme. It does: a bare build, `wildlifewatcher`. That answer is all `parse` needs.
jest.mock("../../../node_modules/expo-linking/build/Schemes", () => ({
	hasCustomScheme: () => true,
	collectManifestSchemes: () => ["wildlifewatcher"],
	hasConstantsManifest: () => true,
	resolveScheme: () => "wildlifewatcher",
}))

// A release build's website, the host the reset App Link is verified for
jest.mock("../../config/environments", () => ({
	...jest.requireActual("../../config/environments"),
	WEBSITE_URL: "https://wildlifewatcher.ai",
}))

const RESET_APP_LINK = "https://wildlifewatcher.ai/reset-password?token_hash=abc&type=recovery"

const BareStack = ({ children }: { children: React.ReactNode }) => {
	const { state, descriptors, NavigationContent } = useNavigationBuilder(StackRouter, { children })
	return <NavigationContent>{descriptors[state.routes[state.index].key].render()}</NavigationContent>
}
const Stack = createNavigatorFactory(BareStack)()
const Blank = () => null

const Root = ({ signedIn }: { signedIn: boolean }) => {
	useDeepLinking()
	// As in MainNavigation: one stack, its screens chosen by the session, each set opening on
	// its first screen
	return (
		<Stack.Navigator>
			{signedIn ? (
				<>
					<Stack.Screen name="Home" component={Blank} />
					<Stack.Screen name="Settings" component={Blank} />
				</>
			) : (
				<>
					<Stack.Screen name="Login" component={Blank} />
					<Stack.Screen name="Register" component={Blank} />
					<Stack.Screen name="ForgotPassword" component={Blank} />
				</>
			)}
		</Stack.Navigator>
	)
}

const ref = createNavigationContainerRef<RootStackParamList>()

const openApp = async ({ signedIn, initialUrl = null }: { signedIn: boolean; initialUrl?: string | null }) => {
	mockInitialUrl = initialUrl
	await render(
		<NavigationContainer ref={ref} linking={linking}>
			<Root signedIn={signedIn} />
		</NavigationContainer>,
	)
	// The container and useDeepLinking each wait for the launch link
	await act(async () => {})
	await act(async () => {})
}

const openLink = async (url: string) => {
	await act(async () => {
		mockUrlListeners.forEach((listener) => listener({ url }))
	})
	await act(async () => {})
}

const stack = () => ref.getRootState()?.routes.map(({ name, params }) => ({ name, params }))

describe("links the app answers", () => {
	beforeEach(() => {
		mockUrlListeners.clear()
	})

	describe("signed out", () => {
		it("opens ForgotPassword from the reset App Link the app was launched with", async () => {
			await openApp({ signedIn: false, initialUrl: RESET_APP_LINK })

			expect(stack()).toEqual([
				{ name: "Login" },
				{ name: "ForgotPassword", params: { token: "abc", mode: "reset" } },
			])
		})

		it("reads Supabase's tokens from the App Link's fragment", async () => {
			await openApp({ signedIn: false })

			await openLink("https://wildlifewatcher.ai/reset-password#access_token=abc&refresh_token=def&type=recovery")

			expect(stack()).toEqual([
				{ name: "Login" },
				{ name: "ForgotPassword", params: { token: "abc", refreshToken: "def", mode: "reset" } },
			])
		})

		it.each([
			"wildlifewatcher://auth/reset-password?token_hash=abc&type=recovery",
			// reset-password is the host to expo-linking, read with the path (#666)
			"wildlifewatcher://reset-password?token_hash=abc&type=recovery",
		])("opens ForgotPassword from %s", async (url) => {
			await openApp({ signedIn: false })

			await openLink(url)

			expect(stack()).toEqual([
				{ name: "Login" },
				{ name: "ForgotPassword", params: { token: "abc", mode: "reset" } },
			])
		})

		it("gives an open ForgotPassword the link's token rather than stacking a second one", async () => {
			await openApp({ signedIn: false })
			await act(async () => ref.navigate("ForgotPassword"))
			const key = ref.getRootState()?.routes[1].key

			await openLink(RESET_APP_LINK)

			expect(stack()).toEqual([
				{ name: "Login" },
				{ name: "ForgotPassword", params: { token: "abc", mode: "reset" } },
			])
			expect(ref.getRootState()?.routes[1].key).toBe(key)
		})

		it("goes back to Login from Register on the sign-up confirmation", async () => {
			await openApp({ signedIn: false })
			await act(async () => ref.navigate("Register"))

			await openLink("wildlifewatcher://auth/callback?token_hash=abc&type=signup")

			expect(stack()).toEqual([{ name: "Login", params: { confirmed: true } }])
		})

		it("answers the confirmation on the app's other scheme too", async () => {
			await openApp({
				signedIn: false,
				initialUrl: "com.wildlife.wildlifewatcher://auth/callback?token_hash=abc&type=signup",
			})

			expect(stack()).toEqual([{ name: "Login", params: { confirmed: true } }])
		})

		it.each([
			"wildlifewatcher://auth/confirm?token_hash=abc&type=signup",
			"wildlifewatcher://unknown/path",
			"wildlifewatcher://expo-development-client/?url=http%3A%2F%2Flocalhost%3A8081",
		])("leaves the screen as it is for %s", async (url) => {
			await openApp({ signedIn: false })
			await act(async () => ref.navigate("Register"))

			await openLink(url)

			expect(stack()).toEqual([{ name: "Login" }, { name: "Register" }])
		})
	})

	describe("signed in", () => {
		it("opens Home from wildlifewatcher://", async () => {
			await openApp({ signedIn: true, initialUrl: "wildlifewatcher://" })

			expect(stack()).toEqual([{ name: "Home" }])
		})

		it("goes back to Home on wildlifewatcher:// rather than pushing a second one", async () => {
			await openApp({ signedIn: true })
			await act(async () => ref.navigate("Settings"))

			await openLink("wildlifewatcher://")

			expect(stack()?.map(({ name }) => name)).toEqual(["Home"])
		})

		it("changes nothing on a reset link, which has no screen while signed in", async () => {
			await openApp({ signedIn: true })
			await act(async () => ref.navigate("Settings"))

			await openLink(RESET_APP_LINK)

			expect(stack()).toEqual([{ name: "Home" }, { name: "Settings" }])
		})
	})
})
