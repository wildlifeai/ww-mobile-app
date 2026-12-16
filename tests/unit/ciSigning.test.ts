/**
 * Guards the fix for the December 2026 key leak: a CI build must never receive
 * the release keystore. With remote credentials, `eas build --local` downloads
 * it into its job, and a failed build prints that job into the public Actions
 * log. Testing Guide, "What CI runs, and why".
 */
import * as fs from "fs"
import * as path from "path"

const root = path.resolve(__dirname, "../..")
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8")

type Profile = { extends?: string; android?: { credentialsSource?: string } }
const profiles: Record<string, Profile> = JSON.parse(read("eas.json")).build

const credentialsSource = (name: string): string | undefined => {
	const profile = profiles[name]
	if (!profile) throw new Error(`eas.json has no "${name}" profile`)
	return (
		profile.android?.credentialsSource ??
		(profile.extends ? credentialsSource(profile.extends) : undefined)
	)
}

const workflows = fs
	.readdirSync(path.join(root, ".github/workflows"))
	.filter(file => /\.ya?ml$/.test(file))
	.map(file => ({ file, text: read(`.github/workflows/${file}`) }))

// Profiles a workflow builds with `eas build --local`, either named on the
// command line or chosen in a step that echoes `profile=<name>`.
const localProfiles = workflows.flatMap(({ file, text }) => {
	if (!/eas build[^\n]*--local/.test(text)) return []
	const named = [...text.matchAll(/eas build[^\n]*--local[^\n]*--profile (\w[\w-]*)/g)]
	const echoed = [...text.matchAll(/echo "profile=([\w-]+)"/g)]
	return [...named, ...echoed].map(match => ({ file, text, profile: match[1] }))
})

describe("CI signing", () => {
	it("finds the CI builds it guards", () => {
		expect(localProfiles.map(p => p.profile)).toEqual(
			expect.arrayContaining(["e2e", "e2e-staging"]),
		)
	})

	it.each(localProfiles.map(p => [p.profile, p.file]))(
		"profile %s, built locally in %s, signs Android with local credentials",
		profile => {
			expect(credentialsSource(profile)).toBe("local")
		},
	)

	it("makes the throwaway key before every local Android build", () => {
		for (const { file, text } of workflows) {
			if (!/eas build[^\n]*--local[^\n]*--platform android/.test(text)) continue
			const key = text.indexOf("scripts/ci-throwaway-keystore.sh")
			const build = text.search(/eas build[^\n]*--local[^\n]*--platform android/)
			expect({ file, keyBeforeBuild: key !== -1 && key < build }).toEqual({
				file,
				keyBeforeBuild: true,
			})
		}
	})
})
