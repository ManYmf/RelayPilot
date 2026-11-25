import { load } from 'js-yaml'
import { isEqual } from 'lodash-es'

type Mapping = Record<string, unknown>
export type PolicyGroup = Mapping & { name: string; type: string }
type Attachment = { parent: string; child: string }
export type DomainRoute = {
  type: 'DOMAIN' | 'DOMAIN-SUFFIX'
  domain: string
  target: string
}
type Overlay = Mapping & {
  prepend: PolicyGroup[]
  append: PolicyGroup[]
  delete: string[]
  'policy-imported'?: string[]
  'policy-replacements'?: PolicyGroup[]
  'policy-attachments'?: Attachment[]
  'policy-routes'?: DomainRoute[]
}

type Source =
  | { kind: 'groups'; groups: PolicyGroup[] }
  | { kind: 'profile' | 'nodes'; config: Mapping }

interface ImportOptions {
  groups: PolicyGroup[]
  base: unknown
  overlay?: unknown
  runtime?: unknown
  replace?: boolean
  attach?: Attachment
  route?: DomainRoute
}

export interface PolicyPreview {
  overlay: Overlay
  added: string[]
  replaced: string[]
  unchanged: string[]
  conflicts: string[]
  errors: string[]
  warnings: string[]
  unreachable: string[]
  selectors: string[]
  affectedRules: string[]
  proposedRule?: string
  canApply: boolean
}

const builtins = new Set([
  'DIRECT',
  'REJECT',
  'REJECT-DROP',
  'PASS',
  'PASS-RULE',
  'COMPATIBLE',
  'GLOBAL',
])
const groupTypes = new Set(['select', 'url-test', 'fallback', 'load-balance'])
const isMapping = (value: unknown): value is Mapping =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const isName = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0

const importCommandCodes = new Set([
  'PROFILE_CREATE_FAILED',
  'PROFILE_IMPORT_FAILED',
  'PROFILE_ENHANCE_FAILED',
  'PROFILE_READ_FAILED',
  'PROFILE_UPDATE_FAILED',
  'PROFILE_SWITCH_FAILED',
])
const importErrors = {
  IMPORT_BUSY: '另一项配置操作正在进行，请稍后重试。',
  IMPORT_MISSING_REFERENCE:
    '找不到引用的节点、策略组、提供者或依赖文件。请检查名称和节点来源。',
  IMPORT_VALIDATION_FAILED:
    '配置未通过内核校验。请检查配置格式、节点参数和分流规则。',
  IMPORT_STALE_PREVIEW: '订阅或策略已更新。请返回并重新预览，再应用更改。',
  IMPORT_VALIDATION_SKIPPED: '本次配置校验已跳过。请稍后重新应用。',
  IMPORT_FAILED: '导入失败。请检查来源和网络连接后重试。',
}

export function policyImportError(error: unknown): string {
  const failure = isMapping(error) ? error : {}
  const detail =
    [failure.detail, failure.message, error].find(
      (value): value is string => typeof value === 'string',
    ) ?? ''
  let diagnosis: keyof typeof importErrors = 'IMPORT_FAILED'
  if (
    failure.status === 'busy' ||
    /\bbusy\b|configuration validation is already running/iu.test(detail)
  ) {
    diagnosis = 'IMPORT_BUSY'
  } else if (
    detail === importErrors.IMPORT_STALE_PREVIEW ||
    /preview the import again/iu.test(detail)
  ) {
    diagnosis = 'IMPORT_STALE_PREVIEW'
  } else if (
    failure.status === 'skipped' ||
    /configuration validation skipped/iu.test(detail)
  ) {
    diagnosis = 'IMPORT_VALIDATION_SKIPPED'
  } else if (
    detail.includes('缺少引用或依赖文件') ||
    (/\b(?:proxy|proxies|node|provider|policy)\b|节点|策略组|提供者/iu.test(
      detail,
    ) &&
      /not found|not exist|missing|找不到|不存在|缺少/iu.test(detail))
  ) {
    diagnosis = 'IMPORT_MISSING_REFERENCE'
  } else if (
    failure.status === 'invalid' ||
    /\byaml\b|parse config|\bvalidation\b|配置校验|配置验证|内核预检/iu.test(
      detail,
    )
  ) {
    diagnosis = 'IMPORT_VALIDATION_FAILED'
  }
  const command =
    typeof failure.code === 'string' && importCommandCodes.has(failure.code)
      ? ` / ${failure.code}`
      : ''
  return `${importErrors[diagnosis]}（${diagnosis}${command}）`
}

function label(value: string) {
  if (/:\/\/|[?&](?:token|key|auth)=|[A-Za-z0-9+/]{43}=/iu.test(value))
    return '〈已隐藏〉'
  return value.slice(0, 128).replace(/[\r\n\t]/gu, ' ')
}

function list<T>(
  value: unknown,
  predicate: (item: unknown) => item is T,
  path: string,
): T[] {
  if (!Array.isArray(value) || !value.every(predicate))
    throw new Error(`${path} 的列表格式无效`)
  return [...value]
}

function groupsIn(value: unknown, path: string): PolicyGroup[] {
  if (!Array.isArray(value)) throw new Error(`${path} 应为策略组列表`)
  return value.map((group: unknown, index) => {
    const location = `${path}[${index + 1}]`
    if (!isMapping(group) || !isName(group.name) || !isName(group.type)) {
      throw new Error(`${location} 需要字符串 name 和 type`)
    }
    for (const key of ['proxies', 'use']) {
      if (group[key] !== undefined)
        list(group[key], isName, `${location}.${key}`)
    }
    return { ...group, name: group.name, type: group.type }
  })
}

function importedGroups(value: unknown): PolicyGroup[] {
  const groups = groupsIn(value, 'proxy-groups')
  if (!groups.length) throw new Error('策略组列表为空')
  const names = new Set<string>()
  for (const group of groups) {
    if (names.has(group.name))
      throw new Error(`策略组名称重复：${label(group.name)}`)
    names.add(group.name)
    if (!groupTypes.has(group.type))
      throw new Error(`策略组 ${label(group.name)} 的类型不受当前内核支持`)
    if (
      !(group.proxies as string[] | undefined)?.length &&
      !(group.use as string[] | undefined)?.length &&
      !['include-all', 'include-all-proxies', 'include-all-providers'].some(
        (key) => group[key] === true,
      )
    ) {
      throw new Error(`策略组 ${label(group.name)} 没有成员或提供者`)
    }
  }
  return groups
}

export function parsePolicySource(text: string): Source {
  let parsed: unknown
  try {
    parsed = load(text)
  } catch (cause) {
    const mark =
      isMapping(cause) && isMapping(cause.mark) ? cause.mark : undefined
    const line = typeof mark?.line === 'number' ? mark.line + 1 : 1
    const column = typeof mark?.column === 'number' ? mark.column + 1 : 1
    // eslint-disable-next-line preserve-caught-error -- Parser exceptions include unredacted subscription credentials.
    throw new Error(`YAML 语法错误（第 ${line} 行，第 ${column} 列）`)
  }
  if (Array.isArray(parsed))
    return { kind: 'groups', groups: importedGroups(parsed) }
  if (!isMapping(parsed)) throw new Error('需要完整的 Mihomo 配置或策略组 YAML')
  const keys = Object.keys(parsed)
  if (keys.length === 1 && keys[0] === 'proxy-groups') {
    return { kind: 'groups', groups: importedGroups(parsed['proxy-groups']) }
  }
  if (
    keys.length &&
    keys.every((key) => key === 'proxies' || key === 'proxy-providers')
  ) {
    return { kind: 'nodes', config: parsed }
  }
  if (
    keys.some((key) =>
      [
        'proxies',
        'proxy-providers',
        'proxy-groups',
        'rules',
        'rule-providers',
        'sub-rules',
      ].includes(key),
    )
  ) {
    return { kind: 'profile', config: parsed }
  }
  throw new Error('未找到节点、策略组或分流规则')
}

/** Static eligibility is a preview. Provider membership is resolved by Mihomo at runtime. */
export function importableSmartGroups(config: Mapping): string[] {
  const groups = Array.isArray(config['proxy-groups'])
    ? config['proxy-groups'].filter(isMapping)
    : []
  const groupNames = new Set(groups.map((g) => g.name))
  const uniqueNodes = new Set<string>()
  const duplicates = new Set<string>()
  for (const node of Array.isArray(config.proxies) ? config.proxies : []) {
    if (!isMapping(node) || !isName(node.name) || groupNames.has(node.name))
      continue
    const type = String(node.type ?? '').toUpperCase()
    if (builtins.has(node.name) || builtins.has(type) || type === 'DNS')
      continue
    if (uniqueNodes.has(node.name)) duplicates.add(node.name)
    uniqueNodes.add(node.name)
  }
  for (const name of duplicates) uniqueNodes.delete(name)
  const providers = new Set(
    Object.keys(
      isMapping(config['proxy-providers']) ? config['proxy-providers'] : {},
    ),
  )
  return groups.flatMap((g) => {
    if (g.type !== 'select' || !isName(g.name) || builtins.has(g.name))
      return []
    const inline =
      g['include-all'] || g['include-all-proxies']
        ? uniqueNodes
        : new Set(
            Array.isArray(g.proxies)
              ? g.proxies.filter((n) => uniqueNodes.has(n))
              : [],
          )
    const dynamic =
      providers.size > 0 &&
      (g['include-all'] ||
        g['include-all-providers'] ||
        (Array.isArray(g.use) && g.use.some((n) => providers.has(n))))
    return inline.size >= 2 || dynamic ? [g.name] : []
  })
}

function readOverlay(value: unknown): Overlay {
  if (value != null && !isMapping(value))
    throw new Error('当前订阅的策略组覆盖格式无效')
  const source = value ?? {}
  const overlay: Overlay = {
    ...source,
    prepend: groupsIn(source.prepend ?? [], 'prepend'),
    append: groupsIn(source.append ?? [], 'append'),
    delete: list(source.delete ?? [], isName, 'delete'),
  }
  if ('policy-replacements' in source) {
    overlay['policy-replacements'] = groupsIn(
      source['policy-replacements'],
      'policy-replacements',
    )
  }
  if ('policy-imported' in source) {
    overlay['policy-imported'] = list(
      source['policy-imported'],
      isName,
      'policy-imported',
    )
  }
  if ('policy-attachments' in source) {
    overlay['policy-attachments'] = list(
      source['policy-attachments'],
      (item): item is Attachment =>
        isMapping(item) && isName(item.parent) && isName(item.child),
      'policy-attachments',
    )
  }
  if ('policy-routes' in source) {
    if (!Array.isArray(source['policy-routes']))
      throw new Error('policy-routes 需要规则列表')
    overlay['policy-routes'] = source['policy-routes'].map(domainRoute)
  }
  return overlay
}

function domainRoute(input: unknown): DomainRoute {
  if (
    !isMapping(input) ||
    (input.type !== 'DOMAIN' && input.type !== 'DOMAIN-SUFFIX')
  )
    throw new Error('域名分流仅支持 DOMAIN 与 DOMAIN-SUFFIX')
  if (
    !isName(input.target) ||
    input.target.trim() !== input.target ||
    /[,\r\n]/u.test(input.target)
  )
    throw new Error('规则目标组名不能含逗号、换行或首尾空格')
  if (typeof input.domain !== 'string' || /[,\r\n]/u.test(input.domain))
    throw new Error('域名不能包含逗号或换行')
  const raw = input.domain.trim().replace(/\.$/u, '')
  const domain = raw.toLowerCase()
  const labels = domain.split('.')
  if (
    !/^[a-zA-Z0-9.-]+$/u.test(raw) ||
    domain.length > 253 ||
    /^\d+$/u.test(labels.at(-1) ?? '') ||
    labels.some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(part))
  ) {
    throw new Error(
      '请输入有效域名，不含通配符、协议、路径或端口；国际域名请使用 Punycode',
    )
  }
  return { type: input.type, domain, target: input.target }
}

function renderDomainRule(route: DomainRoute) {
  return `${route.type},${route.domain},${route.target}`
}

function ruleTarget(rule: string) {
  const parts = rule.split(',').map((part) => part.trim())
  if (parts.length < 2) return ''
  while (parts.length > 2 && ['no-resolve', 'src'].includes(parts.at(-1) ?? ''))
    parts.pop()
  return parts.at(-1) ?? ''
}

function analyzeRouting(
  config: Mapping,
  groups: Map<string, PolicyGroup>,
  imported: Set<string>,
  result: PolicyPreview,
) {
  const reachable = new Set<string>()
  const subRules = isMapping(config['sub-rules']) ? config['sub-rules'] : {}
  const visitedRuleSets = new Set<string>()
  const touchesImport = new Map<string, boolean>()
  function visitGroup(name: string): boolean {
    if (touchesImport.has(name)) return touchesImport.get(name) === true
    const group = groups.get(name)
    if (!group) return false
    reachable.add(name)
    touchesImport.set(name, false)
    let touched = imported.has(name)
    for (const member of (group.proxies ?? []) as string[]) {
      if (visitGroup(member)) touched = true
    }
    touchesImport.set(name, touched)
    return touched
  }
  function visitRules(rules: unknown) {
    if (!Array.isArray(rules)) return
    for (const rule of rules) {
      if (typeof rule !== 'string') continue
      const target = ruleTarget(rule)
      if (rule.startsWith('SUB-RULE,')) {
        if (!visitedRuleSets.has(target)) {
          visitedRuleSets.add(target)
          visitRules(subRules[target])
        }
      } else if (visitGroup(target)) {
        result.affectedRules.push(rule)
      }
    }
  }
  visitRules(config.rules)
  result.unreachable = [...imported].filter((name) => !reachable.has(name))
}

function buildPreview(options: ImportOptions, result: PolicyPreview) {
  const groups = importedGroups(options.groups)
  const base = isMapping(options.base) ? options.base : {}
  const runtime = isMapping(options.runtime) ? options.runtime : {}
  const config = { ...base, ...runtime }
  const overlay = readOverlay(options.overlay)
  result.overlay = overlay
  const suppressed = new Set(overlay.delete)
  const sourceGroups = groupsIn(base['proxy-groups'] ?? [], '订阅.proxy-groups')
  const nativeGroups = [
    ...overlay.prepend,
    ...sourceGroups.filter((group) => !suppressed.has(group.name)),
    ...overlay.append,
  ]
  const namespace = new Map(nativeGroups.map((group) => [group.name, group]))
  const effective =
    'proxy-groups' in runtime
      ? new Map(
          groupsIn(runtime['proxy-groups'], '运行配置.proxy-groups').map(
            (group) => [group.name, group],
          ),
        )
      : new Map(namespace)
  result.selectors = [...effective.values()]
    .filter((group) => group.type === 'select')
    .map((group) => group.name)
  const nodes = new Set(
    (Array.isArray(config.proxies) ? config.proxies : [])
      .filter(isMapping)
      .map((proxy) => proxy.name)
      .filter(isName),
  )
  const providers = new Set(
    Object.keys(
      isMapping(config['proxy-providers']) ? config['proxy-providers'] : {},
    ),
  )
  const replacements = overlay['policy-replacements'] ?? []
  for (const group of replacements) {
    if (!effective.has(group.name))
      result.errors.push(`被覆盖的原策略组已不存在：${label(group.name)}`)
    namespace.set(group.name, group)
    effective.set(group.name, group)
  }
  const imported = new Set(groups.map((group) => group.name))
  const tracked = new Set(overlay['policy-imported'])
  for (const group of groups) {
    const name = group.name
    if (nodes.has(name) || builtins.has(name)) {
      result.errors.push(`组名与节点或内置策略重名：${label(name)}`)
      continue
    }
    const previous = namespace.get(name) ?? effective.get(name)
    if (previous && isEqual(previous, group)) {
      result.unchanged.push(name)
    } else if (previous) {
      result.conflicts.push(name)
      if (!options.replace) continue
      result.replaced.push(name)
      const location = [overlay.prepend, overlay.append, replacements].find(
        (array) => array.some((item) => item.name === name),
      )
      if (location)
        location[location.findIndex((item) => item.name === name)] = group
      else replacements.push(group)
    } else {
      overlay.append.push(group)
      result.added.push(name)
    }
    tracked.add(name)
    effective.set(name, group)
  }
  overlay['policy-imported'] = [...tracked]
  if (replacements.length) overlay['policy-replacements'] = replacements
  const attachments = overlay['policy-attachments'] ?? []
  if (options.attach) {
    const { parent, child } = options.attach
    if (!result.selectors.includes(parent) || !imported.has(child)) {
      result.errors.push('请选择当前订阅已有的手动选择组以及本次导入的子组')
    } else if (
      !attachments.some(
        (edge) => edge.parent === parent && edge.child === child,
      )
    ) {
      attachments.push({ parent, child })
    }
  }
  if (attachments.length) overlay['policy-attachments'] = attachments
  for (const { parent, child } of attachments) {
    const group = effective.get(parent)
    if (group?.type !== 'select' || !effective.has(child)) {
      result.errors.push(`挂接关系失效：${label(parent)} → ${label(child)}`)
      continue
    }
    const members = (group.proxies ?? []) as string[]
    if (!members.includes(child))
      effective.set(parent, { ...group, proxies: [...members, child] })
  }

  const routes = overlay['policy-routes'] ?? []
  const previousRules = routes.map(renderDomainRule)
  if (options.route) {
    const route = domainRoute(options.route)
    if (!imported.has(route.target))
      throw new Error('请选择本次导入的策略组作为规则目标')
    const existing = routes.findIndex(
      (r) => r.type === route.type && r.domain === route.domain,
    )
    if (existing < 0) routes.unshift(route)
    else if (routes[existing].target !== route.target) {
      routes.splice(existing, 1)
      routes.unshift(route)
    }
    result.proposedRule = renderDomainRule(route)
    overlay['policy-routes'] = routes
  }
  const matchers = new Set<string>()
  for (const route of routes) {
    if (!tracked.has(route.target) || !effective.has(route.target))
      result.errors.push(`域名规则的目标策略组已失效：${label(route.target)}`)
    const key = `${route.type},${route.domain}`
    if (matchers.has(key)) result.errors.push('覆盖中存在重复的域名匹配条件')
    matchers.add(key)
  }
  if (routes.length) {
    let rules = Array.isArray(config.rules) ? config.rules : []
    // The runtime already includes the previous overlay. The source file does not.
    if (
      Array.isArray(runtime.rules) &&
      previousRules.every((rule, index) => rules[index] === rule)
    )
      rules = rules.slice(previousRules.length)
    config.rules = [...routes.map(renderDomainRule), ...rules]
  }

  const completed = new Set<string>()
  const pending = new Set<string>()
  function visit(name: string) {
    if (pending.has(name)) {
      result.errors.push(
        `嵌套策略组存在循环：${[...pending, name].map(label).join(' → ')}`,
      )
      return
    }
    if (completed.has(name)) return
    const group = effective.get(name)
    if (!group) {
      result.errors.push(`已导入的策略组缺失：${label(name)}`)
      return
    }
    pending.add(name)
    for (const provider of (group.use ?? []) as string[]) {
      if (!providers.has(provider))
        result.errors.push(`组 ${label(name)} 缺少提供者 ${label(provider)}`)
    }
    for (const member of (group.proxies ?? []) as string[]) {
      if (effective.has(member)) visit(member)
      else if (!nodes.has(member) && !builtins.has(member))
        result.errors.push(`组 ${label(name)} 缺少节点或子组 ${label(member)}`)
    }
    pending.delete(name)
    completed.add(name)
  }
  for (const name of [...tracked, ...attachments.map(({ parent }) => parent)])
    visit(name)
  analyzeRouting(config, effective, imported, result)
  if (result.unreachable.length)
    result.warnings.push(
      '部分导入组尚未被当前分流规则引用，可挂接到已有手动组，或为该组添加域名规则。',
    )
  result.canApply =
    !result.errors.length &&
    (options.replace === true || !result.conflicts.length)
}

export function previewPolicyImport(options: ImportOptions): PolicyPreview {
  const result: PolicyPreview = {
    overlay: { prepend: [], append: [], delete: [] },
    added: [],
    replaced: [],
    unchanged: [],
    conflicts: [],
    errors: [],
    warnings: [],
    unreachable: [],
    selectors: [],
    affectedRules: [],
    canApply: false,
  }
  try {
    buildPreview(options, result)
  } catch (error) {
    result.errors.push(
      error instanceof Error ? error.message : '策略组配置无效',
    )
  }
  return result
}
