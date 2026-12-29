type SelectableModel = {
	id: string
	name: string
	version: string
	/** False for a server model (SpeciesNet, BioCLIP...), which has no file for a camera */
	runsOnCamera: boolean
}

/**
 * The models to offer where the user picks one for a camera. Server models
 * share the `ai_models` table, but a deployment that points at one stops with
 * "cannot be loaded on the camera".
 *
 * A project saved with a server model keeps it in the list, marked, so its
 * edit form shows what it holds instead of a blank field.
 */
export const cameraModelOptions = (
	models: SelectableModel[] | undefined,
	currentModelId?: string | null,
): Array<{ label: string; value: string }> =>
	(models ?? [])
		.filter((m) => m.runsOnCamera || m.id === currentModelId)
		.map((m) => ({
			label: m.runsOnCamera ? `${m.name} (${m.version})` : `${m.name} (does not run on cameras)`,
			value: m.id,
		}))
