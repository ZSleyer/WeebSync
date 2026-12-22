import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Help, HelpLabelContext, Input, SettingsField } from 'fluid-lycoris'
import { SettingsPanel } from '../pages/settings/ui'

describe('Help', () => {
  it('keeps the explanation off the screen until it is asked for', () => {
    render(<Help>why it is so</Help>)
    const button = screen.getByRole('button', { name: 'Help' })
    expect(button).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText('why it is so')).not.toBeVisible()
    fireEvent.click(button)
    expect(button).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('why it is so')).toBeVisible()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByText('why it is so')).not.toBeVisible()
  })

  it('names the setting it explains and still describes the control while closed', () => {
    render(
      <HelpLabelContext.Provider value="Erklärung">
        <SettingsField label="Port" htmlFor="p" hint="the usual one is 22" hintId="ph" note="restart needed">
          <Input id="p" aria-describedby="ph" />
        </SettingsField>
      </HelpLabelContext.Provider>,
    )
    expect(screen.getByRole('button', { name: 'Erklärung: Port' })).toBeTruthy()
    expect(screen.getByRole('textbox', { name: 'Port' })).toHaveAccessibleDescription('the usual one is 22')
    expect(screen.getByText('restart needed')).toBeVisible()
  })

  it('stays out of the heading of a panel', () => {
    render(<SettingsPanel title="Plex" desc="what Plex is for" />)
    expect(screen.getByRole('heading', { name: 'Plex' })).toBeTruthy()
    expect(screen.getByText('what Plex is for')).not.toBeVisible()
  })
})
