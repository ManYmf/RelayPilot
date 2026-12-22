import { dnsHost } from './network-report'

export function pathQuery(text: string, process: boolean) {
  const value = text.trim().toLowerCase()
  if (!process) return dnsHost(value.replace(/\.$/, ''))
  return /^[^\\/:*?"<>|,\p{Cc}]+\.exe$/iu.test(value) && value.length <= 260
    ? value
    : null
}

type Flow = Pick<
  IConnectionsItem,
  'chains' | 'rule' | 'rulePayload' | 'start'
> & {
  metadata: Pick<IConnectionsItem['metadata'], 'host' | 'process'>
}

export function observedPaths(rows: Flow[], query: string, process: boolean) {
  const paths = new Map<
    string,
    { rule: string; chain: string[]; count: number }
  >()
  for (const row of rows) {
    const name = process ? row.metadata.process : row.metadata.host
    if (!name || pathQuery(name, process) !== query) continue
    const rule = [row.rule, row.rulePayload].filter(Boolean).join(' · ')
    const chain = [...row.chains].reverse()
    const key = JSON.stringify([rule, chain])
    const previous = paths.get(key)
    if (previous) previous.count++
    else paths.set(key, { rule, chain, count: 1 })
  }
  return [...paths.values()].sort((a, b) => b.count - a.count)
}
