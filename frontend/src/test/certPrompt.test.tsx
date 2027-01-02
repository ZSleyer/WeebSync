import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import HostKeyPrompt from '../components/HostKeyPrompt'
import { api, type KeyConflict } from '../api'

vi.mock('react-i18next', async (orig) => ({
  ...(await orig<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}))
afterEach(() => vi.restoreAllMocks())

const conflict: KeyConflict = {
  error: 'x',
  code: 'cert_unknown',
  newKey: 'x509-sha256:abab',
  newFingerprint: 'SHA256 ab:ab',
  cert: {
    subject: 'CN=example.com',
    issuer: 'CN=example.com',
    notBefore: '2025-07-02T10:00:00Z',
    notAfter: '2026-07-02T10:00:00Z',
    selfSigned: true,
    expired: true,
  },
}

it('shows what is wrong with a certificate and pins exactly the reviewed one', async () => {
  const post = vi.spyOn(api, 'post').mockResolvedValue({})
  const onAccepted = vi.fn()
  render(<HostKeyPrompt serverId={7} conflict={conflict} onAccepted={onAccepted} onRejected={() => {}} />)
  for (const text of ['servers.certUnknown', 'CN=example.com', 'servers.certSelfSigned', 'SHA256 ab:ab'])
    expect(screen.getByText(text)).toBeTruthy()
  expect(screen.getByText(/servers\.certExpired/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: /servers\.certAccept/ }))
  await waitFor(() => expect(onAccepted).toHaveBeenCalled())
  expect(post).toHaveBeenCalledWith('/api/servers/7/trust-hostkey', { key: 'x509-sha256:abab' })
})
