import { cameraModelOptions } from '../cameraModels'

const person = { id: 'person', name: 'Person Classification', version: '1.0.0', runsOnCamera: true }
const bioclip = { id: 'bioclip', name: 'BioCLIP', version: '2', runsOnCamera: false }

describe('cameraModelOptions', () => {
	it('leaves out models no camera can run', () => {
		expect(cameraModelOptions([person, bioclip])).toEqual([
			{ label: 'Person Classification (1.0.0)', value: 'person' },
		])
	})

	it('keeps the server model a project already holds, and says it does not run', () => {
		expect(cameraModelOptions([person, bioclip], 'bioclip')).toEqual([
			{ label: 'Person Classification (1.0.0)', value: 'person' },
			{ label: 'BioCLIP (does not run on cameras)', value: 'bioclip' },
		])
	})

	it('offers nothing while the models load', () => {
		expect(cameraModelOptions(undefined)).toEqual([])
	})
})
