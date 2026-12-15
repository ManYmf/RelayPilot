import { compareVersions } from 'compare-versions'

import type { ExternalComponent } from '@/services/bindings'

const campusVersion = /^\d{1,10}(?:\.\d{1,10}){2,3}$/
const stable = /^\d+\.\d+\.\d+$/
const installed =
  /^\d+\.\d+\.\d+(?:\.\d+)?(?:-[\dA-Za-z.-]+)?(?:\+[\dA-Za-z.-]+)?$/

function parseVersion(
  value: string | null,
  id: ExternalComponent['id'] | undefined,
  pattern: RegExp,
) {
  if (id === 'campus') {
    if (!value || !campusVersion.test(value)) return
    if (value.split('.').some((part) => Number(part) > 2_147_483_647)) return
    return value
  }
  const text = value?.trim().replace(/^v/i, '')
  return text && pattern.test(text) ? text : undefined
}

export function compareComponentVersion(
  local: string | null,
  latest: string | null,
  id?: ExternalComponent['id'],
) {
  const remote = parseVersion(latest, id, stable)
  if (!remote) return 'unavailable'
  const current = parseVersion(local, id, installed)
  if (!current) return 'unknown'
  try {
    const comparison = compareVersions(current, remote)
    if (comparison < 0) return 'available'
    return comparison > 0 ? 'ahead' : 'current'
  } catch {
    return 'unknown'
  }
}
