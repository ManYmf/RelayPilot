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
