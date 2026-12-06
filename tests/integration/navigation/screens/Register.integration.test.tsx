/**
 * Integration tests for Register screen
 * These tests verify the complete registration flow including form validation,
 * API integration, navigation, and state management
 */

import { Alert } from "react-native"
import { fireEvent, waitFor, screen, act } from "@testing-library/react-native"
import { Register } from "../../../../src/navigation/screens/auth/RegisterScreen"
import {
	renderWithProviders,
	createTestStore,
} from "../../../setup/utils/testUtils"
import {
	mockAuthSuccess,
	mockAuthError,
	mockUser,
	resetSupabaseMocks,
} from "../../../__mocks__/supabase"
import {
	validRegisterCredentials,
	existingUserRegisterCredentials,
	formValidationCases,
	authErrorMessages,
} from "../../../setup/fixtures/auth"

// Mock navigation
const mockNavigate = jest.fn()
const mockGoBack = jest.fn()
jest.mock("@react-navigation/native", () => ({
	...jest.requireActual("@react-navigation/native"),
	useNavigation: () => ({
		navigate: mockNavigate,
		goBack: mockGoBack,
		addListener: jest.fn(),
		setOptions: jest.fn(),
	}),
	useRoute: () => ({ params: {} }),
}))

// Mock Supabase service
import { mockSupabaseClient } from "../../../__mocks__/supabase"
jest.mock("../../../../src/services/supabase", () => ({
	getSupabaseClient: () => mockSupabaseClient,
	initializeSupabaseClient: () => Promise.resolve(mockSupabaseClient),
	reconnectSupabase: () => Promise.resolve(mockSupabaseClient),
	resetSupabaseClient: jest.fn(),
	getCurrentEnvironment: jest.fn(() => null),
}))

// Mock the logo image
// Logo image is automatically mocked by Jest moduleNameMapper

describe("Register Screen Integration Tests", () => {
	let store: ReturnType<typeof createTestStore>
	let mockAlert: jest.SpyInstance

	beforeEach(() => {
		store = createTestStore()
		resetSupabaseMocks()
		jest.clearAllMocks()
		mockNavigate.mockClear()
		mockGoBack.mockClear()
		mockAlert = jest.spyOn(Alert, "alert").mockImplementation(() => {})
	})

	afterEach(() => {
		mockAlert.mockRestore()
	})

	test("should render registration form correctly", async () => {
		await renderWithProviders(<Register />, { store })

		expect(screen.getByText("Full Name", { exact: false })).toBeTruthy()
		expect(screen.getByText("Email", { exact: false })).toBeTruthy()
		expect(screen.getByText("Organization (Optional)")).toBeTruthy()
		// Multiple Password labels exist (Password and Confirm Password)
		const passwordLabels = screen.getAllByText("Password", { exact: false })
		expect(passwordLabels.length).toBeGreaterThanOrEqual(2)
		expect(screen.getByTestId("register-button")).toBeTruthy()
		expect(screen.getByTestId("login-navigation-button")).toBeTruthy()
	})

	test("should validate all required fields", async () => {
		await renderWithProviders(<Register />, { store })

		const registerButton = screen.getByTestId("register-button")

		// Submit empty form
		await fireEvent.press(registerButton)

		await waitFor(() => {
			expect(screen.getByText("Name is required")).toBeTruthy()
			expect(screen.getByText("Email is required")).toBeTruthy()
			expect(screen.getByText("Password is required")).toBeTruthy()
			expect(screen.getByText("Please confirm your password")).toBeTruthy()
		})
	})

	test("should validate name field correctly", async () => {
		await renderWithProviders(<Register />, { store })

		const nameInput = screen.getByTestId("name-input")
		const registerButton = screen.getByTestId("register-button")


		// Test too short name
		await act(async () => {
			await fireEvent.changeText(nameInput, "ab")
			await fireEvent.press(registerButton)
		})

		await waitFor(() => {
			expect(
				screen.getByText("Name must be at least 3 characters"),
			).toBeTruthy()
		})

		// Test valid name
		await act(async () => {
			await fireEvent.changeText(nameInput, formValidationCases.name.valid[0])
			// Clear the error by submitting again with valid input
			await fireEvent.press(registerButton)
		})

		await waitFor(() => {
			// Name validation error should be gone
			expect(
				screen.queryByText("Name must be at least 3 characters"),
			).toBeFalsy()
		})
	})

	test("should validate email field correctly", async () => {
		await renderWithProviders(<Register />, { store })

		const emailInput = screen.getByTestId("email-input")
		const registerButton = screen.getByTestId("register-button")

		// Test invalid email formats
		for (const invalidEmail of formValidationCases.email.invalid.slice(1)) {
			// Skip empty string
			await fireEvent.changeText(emailInput, invalidEmail)
			await fireEvent.press(registerButton)

			await waitFor(() => {
				expect(screen.getByText("Invalid email address")).toBeTruthy()
			}, { timeout: 10000 })
		}

		// Test valid email
		await fireEvent.changeText(emailInput, formValidationCases.email.valid[0])

		// Clear the error by submitting again with valid input
		await fireEvent.press(registerButton)

		await waitFor(() => {
			// Email validation error should be gone
			expect(screen.queryByText("Invalid email address")).toBeFalsy()
		})
	}, 20000)

	test("should validate organization field length", async () => {
		await renderWithProviders(<Register />, { store })

		const organizationInput = screen.getByTestId("organization-input")
		const registerButton = screen.getByTestId("register-button")

		// Test too long organization name
		const longOrganization = "A".repeat(101)
		await fireEvent.changeText(organizationInput, longOrganization)
		await fireEvent.press(registerButton)

		await waitFor(() => {
			expect(
				screen.getByText("Organization name must be less than 100 characters"),
			).toBeTruthy()
		})

		// Test valid organization
		await fireEvent.changeText(
			organizationInput,
			formValidationCases.organization.valid[0],
		)

		// Clear the error by submitting again with valid input
		await fireEvent.press(registerButton)

		await waitFor(() => {
			// Organization validation error should be gone
			expect(
				screen.queryByText(
					"Organization name must be less than 100 characters",
				),
			).toBeFalsy()
		})
	})

	test("should validate password field correctly", async () => {
		await renderWithProviders(<Register />, { store })

		const passwordInput = screen.getByTestId("password-input")
		const registerButton = screen.getByTestId("register-button")

		// Fill other required fields to focus on password validation

		await fireEvent.changeText(
			screen.getByTestId("email-input"),
			validRegisterCredentials.email,
		)

		// Test password too short
		await fireEvent.changeText(passwordInput, "123")
		await fireEvent.press(registerButton)

		await waitFor(() => {
			expect(
				screen.getByText("Password must be at least 6 characters"),
			).toBeTruthy()
		})

		// Test valid password
		await fireEvent.changeText(passwordInput, formValidationCases.password.valid[0])

		// Clear the error by submitting again with valid input
		await fireEvent.press(registerButton)

		await waitFor(() => {
			// Password validation error should be gone
			expect(
				screen.queryByText("Password must be at least 6 characters"),
			).toBeFalsy()
		})
	})

	test("should validate password confirmation matching", async () => {
		await renderWithProviders(<Register />, { store })

		const passwordInput = screen.getByTestId("password-input")
		const confirmPasswordInput = screen.getByTestId("confirm-password-input")
		const registerButton = screen.getByTestId("register-button")

		// Fill valid form data except password confirmation
		await fireEvent.changeText(
			screen.getByTestId("name-input"),
			validRegisterCredentials.name,
		)
		await fireEvent.changeText(
			screen.getByTestId("email-input"),
			validRegisterCredentials.email,
		)
		await fireEvent.changeText(passwordInput, validRegisterCredentials.password)
		await fireEvent.changeText(confirmPasswordInput, "differentpassword")

		// Submit form
		await fireEvent.press(registerButton)

		await waitFor(() => {
			expect(screen.getByText("Passwords do not match")).toBeTruthy()
		})

		// Fix password confirmation
		await fireEvent.changeText(
			confirmPasswordInput,
			validRegisterCredentials.password,
		)

		// Clear the error by submitting again with matching passwords
		await fireEvent.press(registerButton)

		await waitFor(() => {
			// Password match error should be gone
			expect(screen.queryByText("Passwords do not match")).toBeFalsy()
		})
	})

	test("should handle successful registration with immediate login", async () => {
		mockAuthSuccess()

		await renderWithProviders(<Register />, { store })

		// Fill form
		await fireEvent.changeText(
			screen.getByTestId("name-input"),
			validRegisterCredentials.name,
		)
		await fireEvent.changeText(
			screen.getByTestId("email-input"),
			validRegisterCredentials.email,
		)
		await fireEvent.changeText(
			screen.getByTestId("organization-input"),
			validRegisterCredentials.organization,
		)
		await fireEvent.changeText(
			screen.getByTestId("password-input"),
			validRegisterCredentials.password,
		)
		await fireEvent.changeText(
			screen.getByTestId("confirm-password-input"),
			validRegisterCredentials.password,
		)

		// Submit form
		const registerButton = screen.getByTestId("register-button")
		await fireEvent.press(registerButton)

		await waitFor(() => {
			// Check that user was registered and logged in
			const user = store.getState().authentication.user
			expect(user).toBeTruthy()
			expect(user?.email).toBeTruthy() // User should be logged in after registration
		})
	})

	test("should handle registration with email confirmation required", async () => {


		await renderWithProviders(<Register />, { store })

		// Clear the default mock and set up specific email confirmation response
		mockSupabaseClient.auth.signUp.mockClear()
		mockSupabaseClient.auth.signUp.mockResolvedValue({
			data: {
				user: mockUser,
				session: null, // No session means email confirmation required
			},
			error: null,
		})

		// Fill form
		await fireEvent.changeText(
			screen.getByTestId("name-input"),
			validRegisterCredentials.name,
		)
		await fireEvent.changeText(
			screen.getByTestId("email-input"),
			validRegisterCredentials.email,
		)
		await fireEvent.changeText(
			screen.getByTestId("password-input"),
			validRegisterCredentials.password,
		)
		await fireEvent.changeText(
			screen.getByTestId("confirm-password-input"),
			validRegisterCredentials.password,
		)

		// Submit form
		await fireEvent.press(screen.getByTestId("register-button"))

		await waitFor(
			() => {
				expect(mockAlert).toHaveBeenCalledWith(
					"Registration Successful",
					"Please check your email and click the confirmation link to activate your account.",
					[{ text: "OK", onPress: expect.any(Function) }],
				)
			},
			{ timeout: 5000 },
		)

		// Should not log user in automatically
		expect(store.getState().authentication.user).toBeUndefined()
	}, 10000)

	test("should handle registration failure with existing email", async () => {


		await renderWithProviders(<Register />, { store })

		// Clear the default mock and set up error response
		mockSupabaseClient.auth.signUp.mockClear()
		const errorMessage = authErrorMessages.emailAlreadyExists
		mockAuthError(errorMessage)

		// Fill form with existing user data
		await fireEvent.changeText(
			screen.getByTestId("name-input"),
			existingUserRegisterCredentials.name,
		)
		await fireEvent.changeText(
			screen.getByTestId("email-input"),
			existingUserRegisterCredentials.email,
		)
		await fireEvent.changeText(
			screen.getByTestId("password-input"),
			existingUserRegisterCredentials.password,
		)
		await fireEvent.changeText(
			screen.getByTestId("confirm-password-input"),
			existingUserRegisterCredentials.password,
		)

		// Submit form
		await fireEvent.press(screen.getByTestId("register-button"))

		await waitFor(
			() => {
				expect(mockAlert).toHaveBeenCalledWith(
					"Registration Failed",
					"Please check your information and try again.",
					[{ text: "OK" }],
				)
			},
			{ timeout: 3000 },
		)
	})

	test("should navigate to login screen", async () => {
		await renderWithProviders(<Register />, { store })

		const loginButton = screen.getByTestId("login-navigation-button")
		await fireEvent.press(loginButton)

		// Check navigation was called
		expect(mockNavigate).toHaveBeenCalledWith("Login", undefined, { pop: true })
	})

	test("should disable form elements during loading", async () => {
		// Mock a delayed auth response that never finishes during this test
		mockSupabaseClient.auth.signUp.mockReturnValue(new Promise(() => {}))

		await renderWithProviders(<Register />, { store })

		// Fill form
		await fireEvent.changeText(
			screen.getByTestId("name-input"),
			validRegisterCredentials.name,
		)
		await fireEvent.changeText(
			screen.getByTestId("email-input"),
			validRegisterCredentials.email,
		)
		await fireEvent.changeText(
			screen.getByTestId("password-input"),
			validRegisterCredentials.password,
		)
		await fireEvent.changeText(
			screen.getByTestId("confirm-password-input"),
			validRegisterCredentials.password,
		)

		// Submit form. The sign-up never answers, and since RNTL 14 an awaited press
		// waits for the handler's own promise, so it would hang. The act ends once
		// the press has been handled and its render flushed.
		const registerButton = screen.getByTestId("register-button")
		await act(async () => {
			fireEvent.press(registerButton)
		})

		// Advance timers and wait for state updates
		await act(() => {
			jest.advanceTimersByTime(100)
		})

		// All buttons should be disabled during loading
		await waitFor(() => {
			expect(registerButton.props.accessibilityState?.disabled).toBe(true)
		})
	})

	test("should handle optional organization field correctly", async () => {
		mockAuthSuccess()

		await renderWithProviders(<Register />, { store })

		// Fill form without organization
		await fireEvent.changeText(
			screen.getByTestId("name-input"),
			validRegisterCredentials.name,
		)
		await fireEvent.changeText(
			screen.getByTestId("email-input"),
			validRegisterCredentials.email,
		)
		await fireEvent.changeText(
			screen.getByTestId("password-input"),
			validRegisterCredentials.password,
		)
		await fireEvent.changeText(
			screen.getByTestId("confirm-password-input"),
			validRegisterCredentials.password,
		)

		// Submit form
		await fireEvent.press(screen.getByTestId("register-button"))

		await waitFor(() => {
			// Should succeed without organization
			expect(store.getState().authentication.user).not.toBeNull()
		})
	})

	test("should trim empty organization field before submission", async () => {

		mockAuthSuccess()

		await renderWithProviders(<Register />, { store })

		// Fill form with empty organization
		await fireEvent.changeText(
			screen.getByTestId("name-input"),
			validRegisterCredentials.name,
		)
		await fireEvent.changeText(
			screen.getByTestId("email-input"),
			validRegisterCredentials.email,
		)
		await fireEvent.changeText(screen.getByTestId("organization-input"), "   ") // Only spaces
		await fireEvent.changeText(
			screen.getByTestId("password-input"),
			validRegisterCredentials.password,
		)
		await fireEvent.changeText(
			screen.getByTestId("confirm-password-input"),
			validRegisterCredentials.password,
		)

		// Submit form
		await fireEvent.press(screen.getByTestId("register-button"))

		await waitFor(() => {
			// Check that organization was sent as undefined, not empty string
			expect(mockSupabaseClient.auth.signUp).toHaveBeenCalledWith({
				email: validRegisterCredentials.email,
				password: validRegisterCredentials.password,
				options: {
					data: {
						name: validRegisterCredentials.name,
						organization: undefined, // Should be undefined, not empty string
					},
					emailRedirectTo: "wildlifewatcher://auth/callback",
				},
			})
		})
	})

	test("should handle form input properties correctly", async () => {
		await renderWithProviders(<Register />, { store })

		const emailInput = screen.getByTestId("email-input")
		const organizationInput = screen.getByTestId("organization-input")
		const passwordInput = screen.getByTestId("password-input")
		const confirmPasswordInput = screen.getByTestId("confirm-password-input")

		// Test email input properties
		expect(emailInput.props.textContentType).toBe("emailAddress")
		expect(emailInput.props.keyboardType).toBe("email-address")
		expect(emailInput.props.autoCapitalize).toBe("none")

		// Test organization input properties
		expect(organizationInput.props.textContentType).toBe("organizationName")

		// Test password input properties
		expect(passwordInput.props.secureTextEntry).toBe(true)
		expect(confirmPasswordInput.props.secureTextEntry).toBe(true)
	})

	test("should handle API error messages in UI", async () => {


		await renderWithProviders(<Register />, { store })

		// Clear the default mock and set up rejected promise
		mockSupabaseClient.auth.signUp.mockClear()
		mockSupabaseClient.auth.signUp.mockRejectedValue(
			new Error("Custom API error message"),
		)

		// Fill valid form
		await fireEvent.changeText(
			screen.getByTestId("name-input"),
			validRegisterCredentials.name,
		)
		await fireEvent.changeText(
			screen.getByTestId("email-input"),
			validRegisterCredentials.email,
		)
		await fireEvent.changeText(
			screen.getByTestId("password-input"),
			validRegisterCredentials.password,
		)
		await fireEvent.changeText(
			screen.getByTestId("confirm-password-input"),
			validRegisterCredentials.password,
		)

		// Submit form
		await fireEvent.press(screen.getByTestId("register-button"))

		await waitFor(
			() => {
				expect(mockAlert).toHaveBeenCalledWith(
					"Registration Failed",
					"Please check your information and try again.",
					[{ text: "OK" }],
				)
			},
			{ timeout: 3000 },
		)
	})

	test("should clear form validation errors when input is corrected", async () => {
		await renderWithProviders(<Register />, { store })

		const nameInput = screen.getByTestId("name-input")
		const registerButton = screen.getByTestId("register-button")

		// Trigger validation error
		await fireEvent.changeText(nameInput, "a")
		await fireEvent.press(registerButton)

		await waitFor(() => {
			expect(
				screen.getByText("Name must be at least 3 characters"),
			).toBeTruthy()
		})

		// Fix the input
		await fireEvent.changeText(nameInput, "validname")
		await fireEvent.press(registerButton)

		await waitFor(() => {
			expect(
				screen.queryByText("Name must be at least 3 characters"),
			).toBeFalsy()
		})
	})
})
