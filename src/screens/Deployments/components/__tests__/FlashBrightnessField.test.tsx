import { render, screen } from '@testing-library/react-native'

import { FlashBrightnessField } from '../FlashBrightnessField'

const show = (flash_mode?: string) => render(
    <FlashBrightnessField project={{ flash_mode, flash_led: 'ir' }} value={50} onChange={jest.fn()} onShowHelp={jest.fn()} />,
)

describe('FlashBrightnessField', () => {
    it.each(['always_on', 'light_sensor', 'time_of_day'])('shows for flash mode %s', async mode => {
        await show(mode)
        expect(screen.getByText('Flash brightness')).toBeTruthy()
    })

    it.each(['off', undefined])('is hidden for flash mode %s', async mode => {
        await show(mode)
        expect(screen.queryByText('Flash brightness')).toBeNull()
    })
})
