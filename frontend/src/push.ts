// Service-worker registration + Web-Push subscription helpers.
import { api } from './api'

export function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker
      // updateViaCache none: a proxy or the HTTP cache that kept an old worker
      // once blocked updates; the script is always fetched from the server
      .register('/sw.js', { updateViaCache: 'none' })
      // an installed worker is only re-checked every 24h by default; a stale
      // one silently stops rendering push notifications, so ask on every start
      .then((reg) => reg.update())
      .catch(() => {
        /* offline shell is not critical */
      })
  }
}

export function pushSupported(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
}

// how long a tap on the push switch waits for a worker that is still installing
const WORKER_WAIT_MS = 15000

/** null without a registration: `ready` would never settle then. */
export async function pushSubscription(): Promise<PushSubscription | null> {
  if (!pushSupported()) return null
  const reg = await navigator.serviceWorker.getRegistration()
  return reg ? reg.pushManager.getSubscription() : null
}

// The worker push needs: registered if it is not yet, and active. One that is
// still installing (first visit) is waited for, capped; null when there is
// none to be had (blocked, plain http, a dev server).
async function activeWorker(): Promise<ServiceWorkerRegistration | null> {
  const reg =
    (await navigator.serviceWorker.getRegistration()) ??
    (await navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => null))
  if (!reg) return null
  if (reg.active) return reg
  let timer: ReturnType<typeof setTimeout> | undefined
  const cap = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), WORKER_WAIT_MS)
  })
  try {
    return await Promise.race([navigator.serviceWorker.ready, cap])
  } finally {
    clearTimeout(timer)
  }
}

export async function subscribePush(): Promise<'ok' | 'denied' | 'unsupported' | 'noworker'> {
  if (!pushSupported()) return 'unsupported'
  const permission = await Notification.requestPermission()
  if (permission !== 'granted') return 'denied'
  const reg = await activeWorker()
  if (!reg) return 'noworker'
  const { key } = await api.get<{ key: string }>('/api/push/key')
  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlB64ToUint8Array(key),
  })
  await api.post('/api/push/subscribe', sub.toJSON())
  return 'ok'
}

export async function unsubscribePush() {
  const sub = await pushSubscription()
  if (!sub) return
  await fetch('/api/push/subscribe', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(sub.toJSON()),
  })
  await sub.unsubscribe()
}

function urlB64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (b64.length % 4)) % 4)
  const base64 = (b64 + padding).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(base64)
  const out = new Uint8Array(new ArrayBuffer(raw.length))
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}
