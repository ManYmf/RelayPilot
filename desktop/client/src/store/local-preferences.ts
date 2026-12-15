import { useSyncExternalStore } from 'react'

// Versioned, opt-in desktop preferences live separately from subscription and
// pairing files. Never replace unrecognised versions or a newer window's data.
export function localPreferences<T>(
  key: string,
  initial: T,
  valid: (value: unknown) => value is T,
) {
  const subscribers = new Set<() => void>()
  let raw: string | null = null
  let current = initial
  let readable = true
  function load() {
    try {
      raw = window.localStorage.getItem(key)
      if (raw === null) return
      if (raw.length > 256 * 1024) throw Error()
      const record = JSON.parse(raw)
      if (record?.version !== 1 || !valid(record.data)) throw Error()
      current = record.data
    } catch {
      readable = false
    }
  }
  load()

  const get = () => current
  const subscribe = (listener: () => void) => {
    subscribers.add(listener)
    return () => subscribers.delete(listener)
  }
  function update(edit: (current: T) => T) {
    const next = edit(current)
    if (next === current) return true
    if (!readable || !valid(next)) return false
    try {
      const text = JSON.stringify({ version: 1, data: next })
      if (text.length > 256 * 1024 || window.localStorage.getItem(key) !== raw)
        return false
      window.localStorage.setItem(key, text)
      raw = text
    } catch {
      return false
    }
    current = next
    for (const notify of subscribers) notify()
    return true
  }
  return {
    get,
    update,
    readable,
    useValue: () => useSyncExternalStore(subscribe, get),
  }
}

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function label(value: unknown, limit = 48): value is string {
  return (
    typeof value === 'string' &&
    value.length <= limit &&
    value.trim() === value &&
    !!value &&
    !/\p{Cc}|[\u202a-\u202e\u2066-\u2069]/u.test(value)
  )
}

export function isOneOf<T extends string>(
  list: readonly T[],
  value: unknown,
): value is T {
  return typeof value === 'string' && list.some((item) => item === value)
}
