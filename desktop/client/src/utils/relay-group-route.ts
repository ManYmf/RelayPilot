import type { ProxyMemberRef } from '@/services/bindings'

const manualTypes = new Set([
  'Direct',
  'Reject',
  'RejectDrop',
  'Compatible',
  'Pass',
  'PassRule',
  'Dns',
])

export function eligibleRelayNodes(
  group: { type: string; name: string; members: readonly ProxyMemberRef[] },
  records: Record<string, { type: string }> = {},
) {
  if (group.type !== 'Selector' || group.name === 'GLOBAL') return []
  const counts = new Map<string, number>()
  for (const member of group.members)
    counts.set(member.name, (counts.get(member.name) ?? 0) + 1)
  return group.members.filter(
    (m) =>
      m.kind === 'node' &&
      counts.get(m.name) === 1 &&
      !manualTypes.has(records[m.recordId]?.type ?? 'Direct'),
  )
}

type Group = {
  name: string
  type: string
  now?: string | null
  members: readonly { kind: string; name: string }[]
}

export function smartRoutePath(
  mode: string | undefined,
  name: string,
  groups: readonly Group[],
  global: Group | null | undefined,
  rules: readonly { proxy: string }[] | undefined,
) {
  const currentMode = mode?.toLowerCase()
  if (currentMode === 'direct') return 'direct'
  if (currentMode !== 'rule' && currentMode !== 'global') return 'unknown'
  if (currentMode === 'global' ? !global : !rules) return 'unknown'

  const byName = new Map(groups.map((g) => [g.name, g]))
  if (global) byName.set(global.name, global)
  if (!byName.has(name)) return 'unknown'
  const roots =
    currentMode === 'global'
      ? [global!.name]
      : [...new Set(rules!.map((rule) => rule.proxy))]
  const reachable = (selectedOnly: boolean) => {
    const pending = [...roots]
    const seen = new Set<string>()
    while (pending.length) {
      const key = pending.pop()!
      if (key === name) return true
      if (seen.has(key)) continue
      seen.add(key)
      const parent = byName.get(key)
      if (!parent) continue
      const balance = ['loadbalance', 'load-balance'].includes(
        parent.type.toLowerCase(),
      )
      for (const member of parent.members) {
        if (member.kind !== 'group') continue
        if (!selectedOnly || (!balance && member.name === parent.now))
          pending.push(member.name)
      }
    }
    return false
  }
  if (reachable(true)) return 'linked'
  return reachable(false) ? 'potential' : 'unlinked'
}
