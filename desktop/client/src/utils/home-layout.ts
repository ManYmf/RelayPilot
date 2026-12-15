import type { JsonValue } from '@/services/bindings'

export const moduleIds = [
  'workspace',
  'health',
  'network',
  'mode',
  'proxy',
  'profile',
  'traffic',
  'history',
  'test',
  'ip',
  'clashinfo',
  'systeminfo',
] as const

export type ModuleId = (typeof moduleIds)[number]
export type HomeLayout = Record<ModuleId, boolean> & {
  pinCampus: boolean
  pinMesh: boolean
  compact: boolean
  order: ModuleId[]
  wide: ModuleId[]
}

export const defaults: HomeLayout = {
  workspace: true,
  health: true,
  history: true,
  proxy: true,
  profile: true,
  network: true,
  mode: true,
  traffic: true,
  test: false,
  ip: false,
  clashinfo: false,
  systeminfo: false,
  pinCampus: true,
  pinMesh: true,
  compact: true,
  order: [...moduleIds],
  wide: ['traffic', 'history'],
}

const known = (id: JsonValue): id is ModuleId =>
  moduleIds.some((key) => key === id)
function ids(input: JsonValue | undefined, fallback: ModuleId[]) {
  return Array.isArray(input)
    ? [...new Set(input.filter(known))]
    : [...fallback]
}

// Keep the original booleans and treat an existing customised desktop as pro.
// Never mutate the saved map when a new version adds, moves or removes cards.
export function homeLayout(input: JsonValue | undefined): HomeLayout {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return defaults
  const layout = { ...defaults }
  for (const key of [...moduleIds, 'pinCampus', 'pinMesh'] as const) {
    const flag = input[key]
    if (typeof flag === 'boolean') layout[key] = flag
  }
  layout.compact =
    typeof input.compact === 'boolean'
      ? input.compact
      : !moduleIds.some((k) => typeof input[k] === 'boolean')
  const saved = ids(input.order, [])
  layout.order = [...saved, ...moduleIds.filter((key) => !saved.includes(key))]
  layout.wide = ids(input.wide, defaults.wide)
  return layout
}

export function saveHomeLayout(
  previous: JsonValue | undefined,
  layout: HomeLayout,
): JsonValue {
  return {
    ...(previous && typeof previous === 'object' && !Array.isArray(previous)
      ? previous
      : {}),
    ...layout,
  }
}

export const isCompactModule = (id: ModuleId) =>
  id === 'workspace' || id === 'health' || id === 'network' || id === 'mode'

export const visibleModules = (layout: HomeLayout) =>
  layout.order.filter(
    (id) => layout[id] && (!layout.compact || isCompactModule(id)),
  )
