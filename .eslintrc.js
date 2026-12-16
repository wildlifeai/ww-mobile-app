module.exports = {
	root: true,
	extends: ["@react-native", "prettier", "plugin:react/jsx-runtime"],
	env: {
		jest: true,
	},
	overrides: [
		{
			files: ["*.ts", "*.tsx"],
			rules: {
				// @react-native/eslint-config's options, plus caughtErrors "none": typescript-eslint 8
				// (from React Native 0.83's config) started flagging an unused catch binding, which
				// version 7 never did (Expo SDK 55 upgrade, #637)
				"@typescript-eslint/no-unused-vars": [
					"error",
					{ argsIgnorePattern: "^_", destructuredArrayIgnorePattern: "^_", caughtErrors: "none" },
				],
			},
		},
	],
}
