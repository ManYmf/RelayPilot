import type { VisualRoute } from '@/services/bindings'

export function sameRules(a: VisualRoute[], b: VisualRoute[]) {
  return (
    a.length === b.length &&
    a.every((item, index) => {
      const other = b[index]
      return (
        item.kind === other.kind &&
        item.value === other.value &&
        item.target === other.target &&
        item.enabled === other.enabled
      )
    })
  )
}

export function routeTargets(groups: string[], smart?: string | null) {
  const known = new Set(
    groups.filter(
      (name) =>
        !!name &&
        name.trim() === name &&
        new TextEncoder().encode(name).length <= 512 &&
        !/[(),\p{Cc}]/u.test(name) &&
        name !== 'GLOBAL' &&
        name !== 'DIRECT' &&
        name !== 'REJECT',
    ),
  )
  const targets = ['DIRECT', 'REJECT']
  if (smart && known.delete(smart)) targets.push(smart)
  return [...targets, ...known]
}

export function reordered(rules: VisualRoute[], index: number, delta: -1 | 1) {
  const next = index + delta
  if (!rules[index] || !rules[next]) return rules
  const result = [...rules]
  result[index] = rules[next]
  result[next] = rules[index]
  return result
}
