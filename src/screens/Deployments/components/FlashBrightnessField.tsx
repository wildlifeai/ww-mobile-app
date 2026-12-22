import { FieldBox } from '../../../components/ui/FieldBox'
import { WWSelect } from '../../../components/ui/WWSelect'
import { CAPTURE_FLASH_BRIGHTNESS_STEPS } from '../../../utils/captureFlashBrightness'
import { ProjectFlashColumns, resolveProjectFlash } from '../../../utils/projectFlash'

interface FlashBrightnessFieldProps {
    project: ProjectFlashColumns | null | undefined
    value: number
    onChange: (percent: number) => void
    onShowHelp: (title: string, content: string) => void
    disabled?: boolean
}

const TITLE = 'Flash brightness'
const HELP = 'How bright the flash is, both for photos and for spotting movement in the dark. Brighter reaches further, but can wash out animals close to the camera, and uses more battery. It applies to this deployment only and is not saved in the project.'
const OPTIONS = CAPTURE_FLASH_BRIGHTNESS_STEPS.map(percent => ({ label: `${percent}%`, value: String(percent) }))

/**
 * op9 and op22 for this deployment, one value for both. It has no project column, so it is chosen here on
 * each start. Hidden when the project's flash is off, where nothing reads it.
 */
export const FlashBrightnessField = ({ project, value, onChange, onShowHelp, disabled }: FlashBrightnessFieldProps) => {
    if (!project || resolveProjectFlash(project).mode === 'off') return null
    return (
        <FieldBox title={TITLE} onHelp={() => onShowHelp(TITLE, HELP)}>
            <WWSelect
                value={String(value)}
                options={OPTIONS}
                onChange={percent => onChange(Number(percent))}
                disabled={disabled}
            />
        </FieldBox>
    )
}
