import { writeText } from '@tauri-apps/plugin-clipboard-manager'
import { save } from '@tauri-apps/plugin-dialog'
import { writeFile } from '@tauri-apps/plugin-fs'

import { getDiagnosis, updateDiagnosis } from '@/store/diagnostics'
import { beginTask } from '@/store/tasks'
import {
  dnsHost,
  exportSummary,
  networkReport,
  type Report,
} from '@/utils/network-report'

import {
  diagnoseDns,
  getCampusRoute,
  getExternalComponents,
  getNetworkControls,
  getProfiles,
  getProxyView,
  getVergeConfig,
  meshPing,
  meshSnapshot,
} from './cmds'
import { meshStatusKey } from './mesh'
import { mutate } from './mutate'
import { revalidateQuery } from './query-client'

type Target = { kind: 'local' | 'peer' } | { kind: 'dns'; host: string }

// One unavailable dependency should not discard evidence from the others.
function read<T>(fetch: () => Promise<T>, ms = 15000): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms)
    Promise.resolve()
      .then(fetch)
      .then(resolve, () => resolve(null))
      .finally(() => clearTimeout(timer))
  })
}

export async function diagnose(target: Target) {
  if (getDiagnosis().running) return
  const host = target.kind === 'dns' && dnsHost(target.host)
  if (target.kind === 'dns' && !host) return
  updateDiagnosis({ running: true, report: null, failed: false })
  const task = beginTask('diagnostics')
  try {
    const [controls, profiles, config, mesh, components, dns] =
      await Promise.all([
        read(() => getNetworkControls(false)),
        read(getProfiles),
        read(getVergeConfig),
        read(() => meshSnapshot(true), 25000),
        read(getExternalComponents, 25000),
        host ? read(() => diagnoseDns(host)) : undefined,
      ])
    const routes =
      config && controls?.profile
        ? (config.relay_visual_rules?.[controls.profile] ?? [])
        : config
          ? []
          : null
    const [campus, view] = await Promise.all([
      mesh && mesh.campus !== 'unknown'
        ? mesh.campus
        : read(() => getCampusRoute(true)),
      routes?.some((r) => r.enabled) ? read(getProxyView) : null,
    ])
    let peer: 'ok' | 'failed' | 'unavailable' | undefined
    if (target.kind === 'peer') {
      const id = mesh?.peerId
      if (
        !id ||
        mesh?.route !== 'ok' ||
        mesh.exitNode ||
        mesh.needsIsolation ||
        !mesh.peers.some((p) => p.id === id && p.online)
      )
        peer = 'unavailable'
      else {
        const result = await mutate(() => meshPing(id), {
          id: meshStatusKey,
          errorNotice: false,
        }).catch(() => null)
        peer = result?.ok ? 'ok' : 'failed'
      }
    }
    const report = networkReport(
      {
        online: navigator.onLine,
        controls,
        profiles,
        mesh,
        campus,
        components,
        routes,
        dns,
        peer,
        groups: view?.groups.map((g) => g.name) ?? null,
      },
      Date.now(),
    )
    task.finish(
      report.rows.some((item) => item.state === 'unknown')
        ? 'partial'
        : 'completed',
    )
    updateDiagnosis({
      running: false,
      report,
      basis: controls,
      stale: getDiagnosis().stale,
      failed: false,
    })
    void revalidateQuery('relaypilot-network-overview').catch(() => {})
  } catch {
    task.finish('failed')
    updateDiagnosis({ running: false, report: null, failed: true })
  }
}

export const copyReport = (report: Report) =>
  mutate(() => writeText(exportSummary(report)), {
    id: 'clipboard',
    successNotice: 'center.diagnostic.copied',
    errorNotice: false,
  })

export async function saveReport(report: Report) {
  return mutate(
    async () => {
      const path = await save({
        defaultPath: 'RelayPilot-diagnostics.json',
        filters: [{ name: 'JSON', extensions: ['json'] }],
      })
      if (!path) return false
      await writeFile(path, new TextEncoder().encode(exportSummary(report)))
      return true
    },
    { id: 'relaypilot-diagnostic-export', errorNotice: false },
  )
}
