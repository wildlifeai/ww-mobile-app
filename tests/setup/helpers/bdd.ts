/**
 * BDD (Behavior Driven Development) test helpers
 * Provides Given-When-Then pattern helpers for more readable tests
 */

import { screen, fireEvent, waitFor } from "@testing-library/react-native"

// Test data for common scenarios
export const TestData = {
	validUser: {
		id: "user-123",
		email: "test@wildlifeai.org",
		password: "password123",
		firstName: "Test",
		lastName: "User",
		role: "project_member",
		organisation_id: "org-123",
	},
	invalidUser: {
		email: "invalid-email-format",
		password: "123",
	},
}

// Validation messages
export const ValidationMessages = {
	EMAIL_REQUIRED: "Email is required",
	INVALID_EMAIL: "Please enter a valid email address",
	PASSWORD_REQUIRED: "Password is required",
	PASSWORD_TOO_SHORT: "Password must be at least 6 characters",
	PASSWORDS_DONT_MATCH: "Passwords do not match",
}

// User story builder for BDD-style tests
export class UserStory {
	private _role = ""
	private _want = ""
	private _so = ""
	private _title = ""

	constructor(title: string) {
		this._title = title
	}

	as(role: string): UserStory {
		this._role = role
		return this
	}

	iWant(want: string): UserStory {
		this._want = want
		return this
	}

	soThat(so: string): UserStory {
		this._so = so
		return this
	}

	scenario(scenarioName: string): ScenarioBuilder {
		return new ScenarioBuilder(scenarioName, this)
	}

	toString(): string {
		return `User Story: ${this._title}
As ${this._role}
I want ${this._want}
So that ${this._so}`
	}
}

export class ScenarioBuilder {
	private _scenarioName: string
	private _userStory: UserStory
	private _steps: Array<{
		type: "given" | "when" | "then" | "and"
		description: string
		action: () => void | Promise<void>
	}> = []

	constructor(scenarioName: string, userStory: UserStory) {
		this._scenarioName = scenarioName
		this._userStory = userStory
	}

	given(
		description: string,
		action: () => void | Promise<void> = () => { },
	): ScenarioBuilder {
		this._steps.push({ type: "given", description, action })
		return this
	}

	when(
		description: string,
		action: () => void | Promise<void> = () => { },
	): ScenarioBuilder {
		this._steps.push({ type: "when", description, action })
		return this
	}

	then(
		description: string,
		action: () => void | Promise<void> = () => { },
	): ScenarioBuilder {
		this._steps.push({ type: "then", description, action })
		return this
	}

	and(
		description: string,
		action: () => void | Promise<void> = () => { },
	): ScenarioBuilder {
		this._steps.push({ type: "and", description, action })
		return this
	}

	async execute(): Promise<void> {
		console.log(`\n${this._userStory.toString()}\n`)
		console.log(`Scenario: ${this._scenarioName}`)

		for (const step of this._steps) {
			console.log(`  ${step.type.toUpperCase()}: ${step.description}`)
			await step.action()
		}
	}

	async executeAll(): Promise<void> {
		return this.execute()
	}
}

// Helper function to create user stories
export function createUserStory(title: string): UserStory {
	return new UserStory(title)
}

// Common authentication actions for BDD tests
export const AuthActions = {
	userIsOnLoginScreen: () => {
		expect(screen.getByText("Login")).toBeTruthy()
	},

	userIsOnRegisterScreen: () => {
		expect(screen.getByText("Create Account")).toBeTruthy()
	},

	userEntersEmail: (email: string) => async () => {
		const emailInput = screen.getByTestId("email-input")
		await fireEvent.changeText(emailInput, email)
	},

	userChecksRememberMe: async () => {
		const checkboxLabel = screen.getByTestId("remember-me-label")
		await fireEvent.press(checkboxLabel)
	},

	userEntersPassword: (password: string) => async () => {
		const passwordInput = screen.getByTestId("password-input")
		await fireEvent.changeText(passwordInput, password)
	},

	userEntersFirstName: (firstName: string) => async () => {
		const firstNameInput = screen.getByPlaceholderText("First Name")
		await fireEvent.changeText(firstNameInput, firstName)
	},

	userEntersLastName: (lastName: string) => async () => {
		const lastNameInput = screen.getByPlaceholderText("Last Name")
		await fireEvent.changeText(lastNameInput, lastName)
	},

	userEntersConfirmPassword: (confirmPassword: string) => async () => {
		const confirmPasswordInput = screen.getByPlaceholderText("Confirm Password")
		await fireEvent.changeText(confirmPasswordInput, confirmPassword)
	},

	userTapsSignInButton: async () => {
		const signInButton = screen.getByText("Login")
		await fireEvent.press(signInButton)
	},

	userTapsCreateAccountButton: async () => {
		const createAccountButton = screen.getByText("Create Account")
		await fireEvent.press(createAccountButton)
	},

	userSubmitsLoginForm: async () => {
		const submitButton = screen.getByText("Login")
		await fireEvent.press(submitButton)
	},

	systemAuthenticatesUser: () => async () => {
		await waitFor(() => {
			expect(screen.queryByText("Login")).toBeNull()
		})
	},

	userTapsGoToRegisterLink: async () => {
		const registerLink = screen.getByText("Don't have an account? Register")
		await fireEvent.press(registerLink)
	},

	userTapsGoToLoginLink: async () => {
		const loginLink = screen.getByText("Already have an account? Login")
		await fireEvent.press(loginLink)
	},

	systemNavigatesToHomeScreen: async () => {
		await waitFor(
			() => {
				expect(screen.queryByTestId("login-screen-title")).toBeNull()
			},
			{ timeout: 3000 },
		)
	},

	userTapsForgotPasswordLink: async () => {
		const link = screen.getByTestId("forgot-password-button")
		await fireEvent.press(link)
	},

	systemNavigatesToScreen: (screenName: string) => async () => {
		// Generic placeholder for screen navigation checks
		console.log(`Checking for navigation to ${screenName}`)
	},

	systemShowsValidationError: (message: string) => async () => {
		await waitFor(() => {
			expect(screen.getByText(message)).toBeTruthy()
		})
	},

	systemShowsSuccessMessage: (message: string) => async () => {
		await waitFor(() => {
			expect(screen.getByText(message)).toBeTruthy()
		})
	},

	systemShowsLoadingState: () => {
		expect(screen.getByTestId("loading-indicator")).toBeTruthy()
	},

	systemHidesLoadingState: async () => {
		await waitFor(() => {
			expect(screen.queryByTestId("loading-indicator")).toBeNull()
		})
	},
}
