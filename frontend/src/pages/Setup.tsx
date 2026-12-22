import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { CircleCheck, CircleMinus } from 'lucide-react'
import { Button, ButtonLink, Input, Switch } from 'fluid-lycoris'
import { api } from '../api'
import { safeGet } from '../hooks/useStored'
import SetupSteps, { SetupFoot, SetupHeading, SetupLabel, type SetupSummary } from '../components/SetupSteps'
import { EnvBadge } from './settings/useSettingsForm'
import Brand from '../components/Brand'
import { MIN_PASSWORD } from './authLimits'
import { FINISHING_KEY } from './setupState'
import './auth.css'

// First-run wizard, shown while the instance has no users yet
// (authConfig.setupNeeded). One list of steps, one indicator - the only fork is
// INSIDE step 01: either a local admin account, or no local account at all, in
// which case step 02 stores the OIDC config through the unauthenticated setup
// endpoint and the first OIDC login becomes admin. That login navigates away,
// so the wizard resumes at step 03 on the way back (RootLayout renders it with
// initialStep while settings.onboardingDone is false). Nothing may invalidate
// ['me'] before the last step, that would swap in the app shell mid-wizard.
export type Step = 'account' | 'oidc' | 'import' | 'server' | 'storage' | 'meta' | 'done'
const STEPS: Step[] = ['account', 'oidc', 'import', 'server', 'storage', 'meta']
// steps the rail marks as optional (the OIDC step is required without a local account, see the rail)
const OPTIONAL: Step[] = ['oidc', 'import']

// The step survives the wizard being mounted afresh: a reload, or RootLayout
// swapping from the login screen's wizard to the signed-in one once ['me'] is
// refetched after step 01, which mounts it with initialStep "import". Without
// it a reload on step 02 jumped to 03 and the OIDC step never came back. The
// OIDC-only path stores "import" before it leaves for its provider, so it
// comes back at step 03. Signed out (initialStep "account") there is no
// account yet, so nothing past step 01 can be resumed.
const STEP_KEY = 'weebsync.setup.step'
// the close-registration choice is made on the account step but saved later,
// so it has to survive a reload in between like the step does
const CLOSE_KEY = 'weebsync.setup.closeRegistration'
// blocked site storage throws; the wizard then just cannot resume after a reload
function sessionSet(key: string, v: string) {
  try {
    sessionStorage.setItem(key, v)
  } catch {
    // kept for this page only
  }
}
function sessionRemove(key: string) {
  try {
    sessionStorage.removeItem(key)
  } catch {
    // nothing stored to forget
  }
}
const storedStep = (initial: Step): Step => {
  if (initial === 'account') return initial
  const s = safeGet('session', STEP_KEY) as Step | null
  // the save before the closing step can remount the wizard; it comes back
  // on that step, not at the start of the list
  if (s === 'done' && safeGet('session', FINISHING_KEY)) return 'done'
  return s && s !== 'account' && STEPS.includes(s) ? s : initial
}

// The first-run token from the server log: the account and provider steps
// carry it until the first account exists. Kept for the tab, so the provider
// detour of the OIDC-only path does not ask for it twice.
const SETUP_TOKEN_KEY = 'ws-setup-token'
function readSetupToken(): string {
  try {
    return sessionStorage.getItem(SETUP_TOKEN_KEY) ?? ''
  } catch {
    return ''
  }
}
function writeSetupToken(v: string) {
  try {
    sessionStorage.setItem(SETUP_TOKEN_KEY, v)
  } catch {
    // storage blocked: the field still holds it for this page
  }
}
const setupHeader = () => ({ 'X-Setup-Token': readSetupToken() })

export default function Setup({
  initialStep = 'account',
  onDone,
}: {
  initialStep?: Step
  // resumed run: the session already exists, so swapping in the app shell is a
  // settings refetch, not a ['me'] invalidation
  onDone?: () => void
}) {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const [setupToken, setSetupToken] = useState(readSetupToken)
  const [step, setStep] = useState<Step>(() => storedStep(initialStep))
  useEffect(() => {
    sessionSet(STEP_KEY, step)
  }, [step])
  // no local account: step 02 becomes mandatory and the first OIDC login is admin
  const [oidcOnly, setOidcOnly] = useState(false)
  // set once the OIDC config is stored and the provider is reachable
  const [oidcReady, setOidcReady] = useState(false)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  // typed twice: a typo here locks the only admin out before anything else exists
  const [again, setAgain] = useState('')
  const [oidc, setOidc] = useState({
    oidcProviderName: '',
    oidcIssuer: '',
    oidcClientId: '',
    oidcClientSecret: '',
    oidcRedirectUrl: `${window.location.origin}/api/auth/oidc/callback`,
    oidcClaim: 'groups',
    oidcAdminValues: '',
    oidcUserValues: '',
  })
  // recommended default for public instances: close open registration
  const [registrationDisabled, setRegistrationDisabled] = useState(() => safeGet('session', CLOSE_KEY) !== '0')
  const [discovered, setDiscovered] = useState('')
  // what the run left behind, for the closing list; gone after a reload
  const [oidcSaved, setOidcSaved] = useState(false)
  const [summary, setSummary] = useState<SetupSummary | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const headingRef = useRef<HTMLHeadingElement>(null)
  // the issuer this run stored, even when the provider then failed discovery
  const ownIssuer = useRef('')
  // OIDC fields forced by env vars (names only - values stay server-side,
  // this endpoint is unauthenticated); same cache key as the login page
  const { data: authCfg } = useQuery<{ oidcEnvLocked?: string[] }>({
    queryKey: ['authConfig'],
    queryFn: () => api.get('/api/auth/config'),
  })
  const envLocked = (k: string) => authCfg?.oidcEnvLocked?.includes(k) ?? false

  useEffect(() => {
    document.title = `${t('setup.title')} - WeebSync`
  }, [t])
  // move focus to the step heading on step CHANGES only - focusing on the
  // initial render would greet the user with a bare focus ring. The OIDC
  // step turning into its ready screen swaps the focused button out too.
  const mounted = useRef(false)
  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true
      return
    }
    headingRef.current?.focus()
    setError('')
  }, [step, oidcReady])

  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (err) {
      setError(err instanceof Error ? err.message : t('app.error'))
    } finally {
      setBusy(false)
    }
  }

  const createAccount = (e: FormEvent) => {
    e.preventDefault()
    // no local account: straight on to the provider's settings
    if (oidcOnly) return setStep('oidc')
    if (password !== again) return setError(t('account.passwordMismatch'))
    run(async () => {
      // locale rides along so server-delivered texts match the ui language
      await api.post('/api/auth/register', { email, password, locale: i18n.language, remember: true }, setupHeader())
      setStep('oidc')
    })
  }

  // the session from step 1 is admin, so this is the normal settings API.
  // Always persists the registration choice, even when OIDC is skipped, so the
  // recommended "close registration" default actually takes effect.
  const saveAuth = (withOidc: boolean) =>
    run(async () => {
      const cur = await api.get<Record<string, unknown>>('/api/settings')
      const wantsOidc = withOidc && !!oidc.oidcIssuer
      // the server stores the provider before it reports a failed discovery, so
      // an issuer this run stored must be taken out again when the user skips
      // or clears it; one that was there before, or an env one, stays
      const undo = !wantsOidc && !!ownIssuer.current && cur.oidcIssuer === ownIssuer.current && !envLocked('oidcIssuer')
      const out = await api.put<{ oidcError?: string }>('/api/settings', {
        ...cur,
        ...(wantsOidc ? oidc : {}),
        ...(undo ? { oidcIssuer: '' } : {}),
        // instance URL for email links: keep what's set, else the setup origin
        baseUrl: (cur.baseUrl as string) || window.location.origin,
        registrationDisabled,
      })
      if (undo) ownIssuer.current = ''
      // only a provider this submit set up can block it; a stored one that was
      // not asked for must not trap Skip on its error
      if (wantsOidc && out.oidcError) {
        if (cur.oidcIssuer !== oidc.oidcIssuer) ownIssuer.current = oidc.oidcIssuer
        setError(out.oidcError)
        return
      }
      setOidcSaved(wantsOidc)
      setStep('import')
    })

  // no account yet, so this goes through the unauthenticated setup endpoint.
  // It only stores the config; the wizard then waits for the first OIDC login.
  const saveOidcOnly = () =>
    run(async () => {
      const out = await api.post<{ oidcEnabled: boolean; oidcError?: string }>(
        '/api/auth/setup/oidc',
        { ...oidc, baseUrl: window.location.origin },
        setupHeader(),
      )
      if (out.oidcError || !out.oidcEnabled) {
        setError(out.oidcError || t('app.error'))
        return
      }
      setOidcReady(true)
    })

  const saveOidc = (e: FormEvent) => {
    e.preventDefault()
    if (oidcOnly) saveOidcOnly()
    else saveAuth(true)
  }

  const discover = () =>
    run(async () => {
      const out = await api.post<{ issuer: string }>('/api/auth/oidc/discover', { url: oidc.oidcIssuer }, setupHeader())
      setOidc((o) => ({ ...o, oidcIssuer: out.issuer }))
      setDiscovered(out.issuer)
    })

  const finish = () => {
    sessionRemove(FINISHING_KEY)
    sessionRemove(STEP_KEY)
    sessionRemove(CLOSE_KEY)
    return onDone ? onDone() : qc.invalidateQueries({ queryKey: ['me'] })
  }

  const heading = (text: string) => <SetupHeading headingRef={headingRef}>{text}</SetupHeading>
  // `hint` is what the field means, behind a question mark beside its label;
  // `note` is what has to stay in view
  const field = (key: keyof typeof oidc, label: string, type = 'text', required = false, hint = '', note = '') => (
    <div>
      <SetupLabel
        label={label}
        htmlFor={`setup-${key}`}
        help={hint || undefined}
        helpId={hint ? `setup-${key}-hint` : undefined}
        badge={<EnvBadge show={envLocked(key)} />}
      />
      <Input
        id={`setup-${key}`}
        type={type}
        required={required && !envLocked(key)}
        disabled={envLocked(key)}
        aria-describedby={
          [hint && `setup-${key}-hint`, note && `setup-${key}-note`].filter(Boolean).join(' ') || undefined
        }
        value={oidc[key]}
        onChange={(e) => setOidc({ ...oidc, [key]: e.target.value })}
      />
      {note && (
        <p id={`setup-${key}-note`} className="ws-login-hint">
          {note}
        </p>
      )}
    </div>
  )

  // "done" is the last of the steps the wizard counts, as the user sees it
  const all = [...STEPS, 'done'] as const
  const at = all.indexOf(step)
  const pad = (n: number) => String(n).padStart(2, '0')
  const label = (s: (typeof all)[number]) => (s === 'done' ? t('setup.stepDone') : t(`setup.step.${s}`))
  const tooShort = Math.max(0, MIN_PASSWORD - password.length)
  // the error line sits in the footer: a field it belongs to is marked and
  // points at it. Mismatched passwords belong to the repeat field alone, a
  // refusal of the account request to the three values it carried
  const mismatch = error === t('account.passwordMismatch')
  const bad = (own: boolean) => (error && own ? { 'aria-invalid': true as const } : {})
  const described = (hint: string | false, own: boolean) =>
    [hint, error && own && 'setup-error'].filter(Boolean).join(' ') || undefined

  return (
    // a desktop keeps the steps in a rail on the left, a phone counts them
    // above the step
    <main className="ws-su">
      <aside className="ws-su-rail">
        <p className="ws-su-brand font-display text-lg font-bold tracking-[0.2em]" aria-hidden>
          <Brand variant="rail" />
        </p>
        <ol className="ws-su-steps" aria-label={t('setup.title')}>
          {all.map((s, i) => (
            <li
              key={s}
              aria-current={s === step ? 'step' : undefined}
              data-st={s === step ? 'on' : i < at ? 'done' : undefined}
            >
              <span>{pad(i + 1)}</span>
              {label(s)}
              {OPTIONAL.includes(s as Step) && !(s === 'oidc' && oidcOnly) && <small>{t('setup.optional')}</small>}
            </li>
          ))}
        </ol>
      </aside>
      <div className="ws-su-main">
        <h1 className="sr-only">{t('setup.title')}</h1>
        {/* where the wizard stands: "04 / 07" and a bar, on every width */}
        <div className="ws-su-top" aria-hidden>
          <span>
            {pad(at + 1)} / {pad(all.length)}
          </span>
          <span className="ws-su-bar">
            <span style={{ transform: `scaleX(${(at + 1) / all.length})` }} />
          </span>
        </div>
        <p className="sr-only" aria-live="polite">
          {t('setup.stepOf', { n: at + 1, total: all.length })}: {label(step)}
        </p>

        {step === 'account' && (
          <form key="account" className="ws-su-step" onSubmit={createAccount}>
            <div className="ws-su-body">
              {heading(t('setup.accountTitle'))}
              <SetupLabel label={t('setup.token')} htmlFor="setup-token" help={t('setup.tokenWhy')} />
              <Input
                id="setup-token"
                kind="code"
                required
                autoComplete="off"
                spellCheck={false}
                {...bad(!mismatch)}
                aria-describedby={described('setup-token-hint', !mismatch)}
                className="font-mono"
                value={setupToken}
                onChange={(e) => {
                  setSetupToken(e.target.value)
                  writeSetupToken(e.target.value)
                }}
              />
              <p id="setup-token-hint" className="ws-login-hint">
                {t('setup.tokenHint')}
              </p>
              <Switch
                label={<span className="text-sm font-medium">{t('setup.noLocalAccount')}</span>}
                aria-describedby="setup-oidc-only-hint"
                checked={oidcOnly}
                onChange={(e) => setOidcOnly(e.target.checked)}
              />
              <p id="setup-oidc-only-hint" className="ws-login-hint">
                {t('setup.noLocalAccountHint')}
              </p>
              {!oidcOnly && (
                <>
                  <label htmlFor="setup-email" className="ws-lbl">
                    {t('login.email')}
                  </label>
                  <Input
                    id="setup-email"
                    enterKeyHint="next"
                    type="email"
                    autoComplete="email"
                    required
                    {...bad(!mismatch)}
                    aria-describedby={described(false, !mismatch)}
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                  <label htmlFor="setup-password" className="ws-lbl">
                    {t('login.password')}
                  </label>
                  <Input
                    id="setup-password"
                    type="password"
                    autoComplete="new-password"
                    required
                    minLength={MIN_PASSWORD}
                    {...bad(!mismatch)}
                    aria-describedby={described('setup-password-hint', !mismatch)}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                  <p id="setup-password-hint" className="ws-login-hint" data-ok={tooShort === 0 || undefined}>
                    {tooShort > 0 ? t('login.lengthLeft', { min: MIN_PASSWORD, n: tooShort }) : t('login.lengthOk')}
                  </p>
                  <label htmlFor="setup-password-again" className="ws-lbl">
                    {t('login.passwordAgain')}
                  </label>
                  <Input
                    id="setup-password-again"
                    type="password"
                    autoComplete="new-password"
                    required
                    minLength={MIN_PASSWORD}
                    {...bad(mismatch)}
                    aria-describedby={described(false, mismatch)}
                    value={again}
                    onChange={(e) => setAgain(e.target.value)}
                  />
                  {/* a password account has a registration to close; the
                      choice is saved with the next step, skipped or not */}
                  <div className="mt-4">
                    <Switch
                      label={<span className="text-sm font-medium">{t('setup.closeRegistration')}</span>}
                      aria-describedby="setup-close-hint"
                      checked={registrationDisabled}
                      onChange={(e) => {
                        setRegistrationDisabled(e.target.checked)
                        sessionSet(CLOSE_KEY, e.target.checked ? '1' : '0')
                      }}
                    />
                    <p id="setup-close-hint" className="ws-login-hint">
                      {t('setup.closeRegistrationHint')}
                    </p>
                  </div>
                </>
              )}
            </div>
            <SetupFoot error={error}>
              <Button type="submit" variant="primary" disabled={busy}>
                {oidcOnly ? t('setup.continue') : t('login.submitRegister')}
              </Button>
            </SetupFoot>
          </form>
        )}

        {/* OIDC config stored and the provider answered: the first login through
            it creates the admin account, and the wizard resumes afterwards */}
        {step === 'oidc' && oidcReady && (
          <section key="oidc-ready" className="ws-su-step">
            <div className="ws-su-body">
              {heading(t('setup.oidcTitle'))}
              <p className="ws-quiet" role="status">
                {t('setup.oidcReady')}
              </p>
            </div>
            {/* the provider settings stay as typed: a wrong client ID is one field away */}
            <SetupFoot onBack={() => setOidcReady(false)} error={error}>
              <ButtonLink
                variant="primary"
                href="/api/auth/oidc/login?remember=1"
                onClick={(e) => {
                  // the first identity the provider sends back becomes the
                  // admin: the server lets it only with the setup code
                  e.preventDefault()
                  sessionSet(STEP_KEY, 'import')
                  void run(async () => {
                    await api.post('/api/auth/setup/oidc-start', undefined, setupHeader())
                    window.location.href = '/api/auth/oidc/login?remember=1'
                  })
                }}
              >
                {oidc.oidcProviderName ? t('login.oidcNamed', { name: oidc.oidcProviderName }) : t('login.oidc')}
              </ButtonLink>
            </SetupFoot>
          </section>
        )}

        {step === 'oidc' && !oidcReady && (
          <form key="oidc" className="ws-su-step" onSubmit={saveOidc}>
            <div className="ws-su-body">
              {heading(t('setup.oidcTitle'))}
              {oidcOnly && <p className="ws-quiet">{t('setup.oidcOnlyHint')}</p>}
              {field(
                'oidcProviderName',
                t('settings.oidcProviderName'),
                'text',
                false,
                t('settings.oidcProviderNameHint'),
              )}
              <div>
                <SetupLabel
                  label={t('settings.oidcIssuer')}
                  htmlFor="setup-oidcIssuer"
                  help={t('settings.oidcIssuerHint')}
                  helpId="setup-oidcIssuer-hint"
                  badge={<EnvBadge show={envLocked('oidcIssuer')} />}
                />
                <div className="flex gap-2">
                  <Input
                    id="setup-oidcIssuer"
                    kind="url"
                    type="text"
                    className="font-mono"
                    required={oidcOnly && !envLocked('oidcIssuer')}
                    disabled={envLocked('oidcIssuer')}
                    {...bad(true)}
                    aria-describedby={described('setup-oidcIssuer-hint', true)}
                    value={oidc.oidcIssuer}
                    onChange={(e) => {
                      // the green line vouched for the address it names, not this one
                      if (e.target.value !== discovered) setDiscovered('')
                      setOidc({ ...oidc, oidcIssuer: e.target.value })
                    }}
                  />
                  <Button
                    className="shrink-0"
                    disabled={busy || !oidc.oidcIssuer || envLocked('oidcIssuer')}
                    onClick={discover}
                  >
                    {t('settings.oidcDiscover')}
                  </Button>
                </div>
                {discovered && (
                  <p className="ws-su-ok" role="status">
                    <CircleCheck aria-hidden size={18} />
                    {t('settings.oidcDiscoverFound', { issuer: discovered })}
                  </p>
                )}
              </div>
              <div className="ws-su-2">
                {field('oidcClientId', t('settings.oidcClientId'), 'text', oidcOnly, t('setup.oidcClientHelp'))}
                {field('oidcClientSecret', t('settings.oidcClientSecret'), 'password')}
              </div>
              {field(
                'oidcRedirectUrl',
                t('settings.oidcRedirectUrl'),
                'url',
                oidcOnly,
                t('settings.oidcRedirectUrlHint'),
              )}
              {field('oidcClaim', t('settings.oidcClaim'), 'text', false, t('settings.oidcClaimHint'))}
              <div className="ws-su-2">
                {field(
                  'oidcAdminValues',
                  t('settings.oidcAdminValues'),
                  'text',
                  false,
                  t('settings.oidcAdminValuesHint'),
                )}
                {field(
                  'oidcUserValues',
                  t('settings.oidcUserValues'),
                  'text',
                  false,
                  t('settings.oidcUserValuesHint'),
                  t('setup.oidcUserValuesEmpty'),
                )}
              </div>
            </div>
            <SetupFoot
              onBack={
                oidcOnly
                  ? () => {
                      setOidcOnly(false)
                      setStep('account')
                    }
                  : undefined
              }
              onSkip={oidcOnly ? undefined : () => saveAuth(false)}
              error={error}
            >
              <Button type="submit" variant="primary" disabled={busy}>
                {t('setup.continue')}
              </Button>
            </SetupFoot>
          </form>
        )}

        {(step === 'import' || step === 'server' || step === 'storage' || step === 'meta') && (
          <SetupSteps
            step={step}
            onGo={setStep}
            onFinish={(s) => {
              sessionSet(FINISHING_KEY, '1')
              setSummary(s)
              setStep('done')
            }}
            headingRef={headingRef}
          />
        )}

        {step === 'done' && (
          <section key="done" className="ws-su-step">
            <div className="ws-su-body">
              {heading(t('setup.doneTitle'))}
              {summary && (
                <ul className="ws-su-sum">
                  {(
                    [
                      [t('setup.step.account'), email || t('setup.sumDone')],
                      [t('setup.step.oidc'), oidcSaved || oidcOnly ? t('setup.sumDone') : null],
                      [t('setup.step.import'), summary.imported ? t('setup.sumDone') : null],
                      [t('setup.step.server'), summary.server ?? null],
                      [t('setup.step.storage'), t('setup.sumRoots', { count: summary.roots })],
                      [t('setup.step.meta'), summary.meta.length ? summary.meta.join(', ') : null],
                    ] as const
                  ).map(([k, v]) => (
                    <li key={k} data-skip={v === null || undefined}>
                      {v === null ? <CircleMinus aria-hidden size={18} /> : <CircleCheck aria-hidden size={18} />}
                      <span>{k}</span>
                      <span>{v ?? t('setup.sumSkipped')}</span>
                    </li>
                  ))}
                </ul>
              )}
              <p className="ws-quiet">{t('setup.doneNext')}</p>
            </div>
            <SetupFoot>
              <Button variant="primary" onClick={finish}>
                {t('setup.start')}
              </Button>
            </SetupFoot>
          </section>
        )}
      </div>
    </main>
  )
}
