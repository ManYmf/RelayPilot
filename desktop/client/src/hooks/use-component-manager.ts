import type { ComponentUpdates, WindowsSshUpdates } from '@/services/bindings'
import {
  checkComponentUpdates,
  checkWindowsSshUpdates,
  getExternalComponents,
  manageExternalComponent,
} from '@/services/cmds'
import { componentInventoryKey } from '@/services/component-inventory'
import { mutate } from '@/services/mutate'
import { useQuery } from '@/services/query-client'
import {
  getComponentSession,
  runComponentTask,
  updateSession,
  useComponentSession,
} from '@/store/component-session'
import {
  componentActions,
  type ComponentRequest,
  serverNeedsStop,
  verifiedOutcome,
} from '@/utils/component-actions'

const noVersions: ComponentUpdates = {
  tailscale: null,
  code: null,
  campus: null,
  extension: null,
}
const noSsh: WindowsSshUpdates = {
  sshClient: 'unavailable',
  sshServer: 'unavailable',
}

export function useComponentManager(windows: boolean) {
  const { pending, report, updates, sshUpdates, scanFailed } =
    useComponentSession()
  const inventory = useQuery({
    queryKey: componentInventoryKey,
    queryFn: getExternalComponents,
    enabled: windows,
    revalidateOnMount: !pending,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  })
  const editorInstalled = !!inventory.data?.some(
    (item) => item.id === 'code' && item.state === 'installed',
  )
  const canStart = () =>
    windows && !inventory.isFetching && !getComponentSession().pending

  const check = async () => {
    if (!canStart()) return
    await runComponentTask('check', async () => {
      const { report, scanFailed } = getComponentSession()
      const stale = inventory.error || scanFailed || report?.stale
      const ssh = stale
        ? []
        : (inventory.data ?? []).flatMap(({ id, state, standalone }) =>
            (id === 'sshClient' || id === 'sshServer') &&
            state === 'installed' &&
            !standalone
              ? [id]
              : [],
          )
      updateSession({
        report: report?.stale ? report : null,
        updates: undefined,
        sshUpdates: undefined,
      })
      // Publish each source as soon as it resolves, even if Windows Update stalls.
      const [versions, windowsUpdates] = await Promise.all([
        checkComponentUpdates()
          .catch(() => noVersions)
          .then((updates) => {
            updateSession({ updates })
            return updates
          }),
        ssh.length
          ? checkWindowsSshUpdates()
              .catch(() => noSsh)
              .then((sshUpdates) => {
                updateSession({ sshUpdates })
                return sshUpdates
              })
          : undefined,
      ])
      const results = [
        !!versions.campus,
        !!versions.code,
        !!versions.tailscale,
        ...(editorInstalled ? [!!versions.extension] : []),
        ...ssh.map((id) => windowsUpdates?.[id] !== 'unavailable'),
      ]
      if (!results.some(Boolean)) return 'failed'
      return stale || !results.every(Boolean) ? 'partial' : 'completed'
    })
  }

  // SWR revalidation can return the old value on error. Only a fresh read
  // may verify a mutation or clear a previous scan failure.
  const rescan = async () => {
    const data = await inventory
      .mutate(() => getExternalComponents(), { revalidate: false })
      .catch(() => undefined)
    updateSession({ scanFailed: !data })
    return data
  }

  const refresh = async () => {
    if (!canStart()) return
    await runComponentTask('refresh', async () => {
      updateSession({ report: null, updates: undefined, sshUpdates: undefined })
      return (await rescan()) ? 'completed' : 'failed'
    })
  }

  const manage = async (
    { item, action, name }: ComponentRequest,
    localPackage = false,
  ) => {
    const current = inventory.data?.find((entry) => item.id === entry.id)
    const session = getComponentSession()
    if (
      !canStart() ||
      !current ||
      inventory.error ||
      session.scanFailed ||
      session.report?.stale ||
      (localPackage && (item.id !== 'campus' || action === 'uninstall')) ||
      (action === 'uninstall' && serverNeedsStop(current)) ||
      !componentActions(current, editorInstalled).includes(action) ||
      (item.id === 'tailscale' && action === 'install')
    )
      return
    await runComponentTask(
      action,
      async () => {
        updateSession({ report: null })
        if (item.id === 'sshClient' || item.id === 'sshServer')
          updateSession({ sshUpdates: undefined })
        if (item.id === 'code') updateSession({ updates: undefined })
        try {
          const result = await mutate(
            () => manageExternalComponent(item.id, action, localPackage),
            { id: 'manage-external-component' },
          )
          if (!result.ok) return 'busy'
          const after = (await rescan())?.find((entry) => entry.id === item.id)
          const outcome = verifiedOutcome(current, action, result.value, after)
          updateSession({ report: { name, result: outcome, stale: !after } })
          return outcome
        } catch {
          // A failed installer may already have changed the local inventory.
          await rescan()
          return 'failed'
        }
      },
      item.id,
    )
  }

  return {
    inventory,
    refresh,
    updates,
    sshUpdates,
    scanFailed,
    busy: inventory.isFetching || !!pending,
    checking: pending === 'check',
    managing: !!pending && pending !== 'check' && pending !== 'refresh',
    editorInstalled,
    check,
    report,
    manage,
  }
}
