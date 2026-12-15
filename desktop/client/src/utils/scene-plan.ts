import type {
  LineStrategy,
  NetworkChange,
  NetworkControls,
  RoutingMode,
} from '@/services/bindings'

export const strategies = [
  'balanced',
  'stable',
  'latency',
  'jitter',
  'economy',
] as const satisfies readonly LineStrategy[]

export type CustomStrategy = Exclude<LineStrategy, string>
export const defaultWeights: CustomStrategy = {
  custom: { latency: 4, jitter: 2, failures: 4 },
}
export const strategyId = (strategy: LineStrategy) =>
  typeof strategy === 'string' ? strategy : 'custom'

export function sameValue(
  a: NetworkChange[SceneField],
  b: NetworkChange[SceneField],
) {
  return (
    a === b ||
    !!(
      a &&
      b &&
      typeof a === 'object' &&
      typeof b === 'object' &&
      a.custom.latency === b.custom.latency &&
      a.custom.jitter === b.custom.jitter &&
      a.custom.failures === b.custom.failures
    )
  )
}

export const modes = [
  'rule',
  'global',
  'direct',
] as const satisfies readonly RoutingMode[]
export const fields = [
  'mode',
  'tun',
  'strategy',
  'proxy',
  'mesh',
  'campusAuto',
] as const
export type SceneField = (typeof fields)[number]

export const unchanged: NetworkChange = {
  proxy: null,
  tun: null,
  mode: null,
  strategy: null,
  mesh: null,
  campusAuto: null,
}

export const presets = {
  daily: { proxy: true, mode: 'rule', campusAuto: false, strategy: 'balanced' },
  research: {
    proxy: true,
    mode: 'rule',
    campusAuto: true,
    mesh: true,
    strategy: 'stable',
  },
  development: {
    proxy: true,
    mode: 'rule',
    campusAuto: true,
    mesh: true,
    strategy: 'latency',
  },
  gaming: { campusAuto: false, strategy: 'jitter' },
  campus: {
    proxy: true,
    mode: 'rule',
    campusAuto: false,
    mesh: true,
    strategy: 'balanced',
  },
  economy: { strategy: 'economy' },
} as const satisfies Record<string, Partial<NetworkChange>>

export type Preset = keyof typeof presets
export type Scene = {
  id: string
  name: string
  preset?: Preset
  change: NetworkChange
}
export const builtins: Scene[] = (Object.keys(presets) as Preset[]).map(
  (key) => ({
    id: key,
    name: '',
    preset: key,
    change: { ...unchanged, ...presets[key] },
  }),
)
export type Blocker =
  | 'owner'
  | 'profile'
  | 'core'
  | 'tun'
  | 'campus'
  | 'mesh'
  | 'login'
  | 'conflict'
  | 'changed'
  | 'account'
  | 'stale'
export type ScenePlan = {
  before: NetworkControls
  change: NetworkChange
  inverse: NetworkChange
  changes: SceneField[]
  blocked: Blocker[]
  mismatch: boolean
}

export function planScene(
  before: NetworkControls,
  change: NetworkChange,
): ScenePlan {
  const ownerKnown = before.owner === 'merged' || before.owner === 'disabled'
  const actual = before.owner === 'merged'
  const mismatch =
    change.proxy !== null && ownerKnown && actual !== before.proxy
  const current: NetworkChange = {
    proxy: ownerKnown ? actual : null,
    tun: before.tun,
    mode: before.mode,
    strategy: before.strategy,
    campusAuto: before.campusAuto,
    mesh:
      before.mesh === 'connected'
        ? true
        : before.mesh === 'stopped'
          ? false
          : null,
  }
  const changes = fields.filter(
    (key) =>
      change[key] !== null &&
      (!sameValue(change[key], current[key]) || (key === 'proxy' && mismatch)),
  )
  const blocked = new Set<Blocker>()
  if (change.proxy !== null && !ownerKnown) blocked.add('owner')
  if (changes.includes('mode') && !current.mode) blocked.add('core')
  if (
    changes.includes('mode') ||
    (changes.includes('proxy') && change.proxy) ||
    (changes.includes('tun') && change.tun)
  ) {
    if (!before.profile) blocked.add('profile')
    if (!before.coreReady) blocked.add('core')
  }
  if (changes.includes('tun')) {
    if (!before.coreReady) blocked.add('core')
    if (change.tun && !before.tunReady) blocked.add('tun')
  }
  if (
    changes.includes('campusAuto') &&
    change.campusAuto &&
    !before.campusInstalled
  )
    blocked.add('campus')
  if (change.mesh !== null && (current.mesh === null || !before.meshScope)) {
    blocked.add(
      before.mesh === 'login' || before.mesh === 'conflict'
        ? before.mesh
        : 'mesh',
    )
  }
  // An undo only touches what this operation actually changed. A proxy repair
  // records the observed OS switch, not a stale preference that disagreed.
  const inverse = {
    ...unchanged,
    ...Object.fromEntries(changes.map((key) => [key, current[key]])),
  }
  return { before, change, inverse, changes, blocked: [...blocked], mismatch }
}

// Any action that could open an authentication window, restart the core,
// replace a route, or disconnect a session always requires an explicit preview.
export function canApplySilently(plan: ScenePlan) {
  return (
    !plan.blocked.length &&
    !!plan.changes.length &&
    plan.changes.every(
      (key) =>
        key === 'strategy' || (key === 'campusAuto' && !plan.change.campusAuto),
    )
  )
}

export function matchesTrigger(
  trigger: {
    kind: 'network' | 'campus' | 'editor' | 'resume' | 'online'
    name: string
  },
  state: {
    names?: string[]
    editor?: boolean
    campus?: boolean
    event?: 'resume' | 'online'
  },
) {
  switch (trigger.kind) {
    case 'network':
      return state.names?.includes(trigger.name)
    case 'campus':
      return state.campus
    case 'editor':
      return state.editor
    default:
      return state.event === trigger.kind
  }
}
