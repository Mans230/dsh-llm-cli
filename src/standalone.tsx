import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { UsageExplorer } from './dashboard'
import { useAccounts } from './accounts-ui'
import { DASHBOARD_REFRESH_MS } from '../refresh.js'

// Parse the server payload once for the module, not on every render. A large
// retained timeline used to be decoded again on each range/refresh state change.
const initial = JSON.parse(document.getElementById('du-payload')!.textContent!)

export function Standalone() {
  const [data, setData] = React.useState(initial)
  const [days, setDays] = React.useState(initial.windowDays ?? 7)
  const [auto, setAuto] = React.useState(new URLSearchParams(location.search).get('refresh') !== 'off')
  const [tick, setTick] = React.useState(0)
  const [refreshing, setRefreshing] = React.useState(false)
  const [error, setError] = React.useState('')
  const [setup, setSetup] = React.useState(null)
  const [auth, setAuth] = React.useState({})
  const force = React.useRef(false)
  const first = React.useRef(true)
  // The standalone page owns the same owner-only account read as the hosted
  // dashboard. The hook is client-only (its effect starts the request), so the
  // server-rendered summary and the boot payload stay free of account probes.
  const accounts = useAccounts()
  React.useEffect(() => {
    let live = true
    fetch('/llm-cli/setup.json', { headers: { accept: 'application/json' } })
      .then(response => response.ok ? response.json() : null)
      .then(value => { if (live) setSetup(value) })
      .catch(() => { if (live) setSetup(null) })
    return () => { live = false }
  }, [])
  const providerAction = (provider, action) => {
    if (!setup?.actionToken) return
    setAuth(current => ({ ...current, [provider]: { ...current[provider], busy: true, error: '' } }))
    fetch('/llm-cli/setup', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json', 'x-llm-cli-setup': setup.actionToken },
      body: JSON.stringify({ provider, action }),
    }).then(async response => {
      const value = await response.json()
      if (!response.ok) throw new Error(value.error ?? `HTTP ${response.status}`)
      return value
    }).then(value => {
      setAuth(current => ({ ...current, [provider]: { ...value, busy: false } }))
      force.current = true
      setTick(value => value + 1)
    }).catch(error => setAuth(current => ({ ...current, [provider]: { ...current[provider], busy: false, error: error.message } })))
  }
  React.useEffect(() => {
    if (!setup?.actionToken || !Object.values(auth).some(value => value.pending)) return
    const timer = setInterval(() => {
      for (const [provider, value] of Object.entries(auth)) if (value.pending && !value.busy) providerAction(provider, 'status')
    }, 5000)
    return () => clearInterval(timer)
  }, [auth, setup?.actionToken])
  React.useEffect(() => {
    if (first.current) { first.current = false; return }
    const abort = new AbortController()
    setRefreshing(true)
    fetch(`/llm-cli/usage.json?days=${days || 'all'}${force.current ? '&force=1' : ''}`, { headers: { accept: 'application/json' }, signal: abort.signal })
      .then(async response => { if (!response.ok) throw new Error(`Usage refresh failed (${response.status}). Reload the page to check access.`); return response.json() })
      .then(value => { setData(value); setError('') })
      .catch(error => { if (error.name !== 'AbortError') setError(error.message) })
      .finally(() => { if (!abort.signal.aborted) setRefreshing(false) })
    force.current = false
    return () => abort.abort()
  }, [days, tick])
  React.useEffect(() => { if (!auto) return; const timer = setInterval(() => setTick(value => value + 1), DASHBOARD_REFRESH_MS); return () => clearInterval(timer) }, [auto])
  const changeDays = value => {
    setDays(value)
    const url = new URL(location.href); url.searchParams.delete('hours'); url.searchParams.set('days', String(value || 'all')); history.replaceState(null, '', url)
  }
  return <>{error && <p role="alert">{error}</p>}<UsageExplorer data={data} days={days} onDaysChange={changeDays} auto={auto} onAutoChange={setAuto} refreshing={refreshing} onRefresh={() => { force.current = true; setTick(value => value + 1) }} providerActions={auth} onProviderAction={providerAction} canManage={!!setup?.actionToken} accounts={accounts} linksManagedOnHost/></>
}
const mount = document.getElementById('du-root')
if (mount) {
  createRoot(mount).render(<Standalone/>)
  document.documentElement.classList.add('du-enhanced')
  document.querySelector('.du-static-management')?.removeAttribute('open')
  // The shared React view refreshes in place; cancel the fallback page reload.
  if (window.__duFallbackTimer) clearTimeout(window.__duFallbackTimer)
}
