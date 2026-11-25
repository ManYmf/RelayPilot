import { describe, expect, it } from 'vitest'

import {
  importableSmartGroups,
  parsePolicySource,
  policyImportError,
  previewPolicyImport,
} from './policy-import'

const select = (name: string, ...proxies: string[]) => ({
  name,
  type: 'select',
  proxies,
})
const base = {
  proxies: [{ name: 'HK' }, { name: 'JP' }],
  'proxy-providers': { subscription: { type: 'http' } },
  'proxy-groups': [select('main', 'HK'), select('parent', 'main')],
  rules: ['DOMAIN,example.org,parent', 'MATCH,main'],
}

describe('policy import', () => {
  it('shows safe diagnoses for both structured outcomes and Tauri failures', () => {
    const secret = 'https://source.invalid/?token=do-not-display'
    const cases = [
      [{ status: 'busy' }, 'IMPORT_BUSY'],
      [
        {
          code: 'PROFILE_CREATE_FAILED',
          detail: 'Configuration validation is already running',
        },
        'IMPORT_BUSY',
      ],
      [
        {
          code: 'PROFILE_IMPORT_FAILED',
          detail: `proxy group[0]: '${secret}' not found`,
        },
        'IMPORT_MISSING_REFERENCE',
      ],
      [
        {
          status: 'invalid',
          kind: 'coreRejected',
          message: `proxy '${secret}' not found`,
        },
        'IMPORT_MISSING_REFERENCE',
      ],
      [
        { status: 'invalid', kind: 'yamlMapping', message: secret },
        'IMPORT_VALIDATION_FAILED',
      ],
      [
        {
          code: 'PROFILE_CREATE_FAILED',
          detail: `Parse config error: ${secret}`,
        },
        'IMPORT_VALIDATION_FAILED',
      ],
      [
        {
          detail: `The profile was edited. Preview the import again. ${secret}`,
        },
        'IMPORT_STALE_PREVIEW',
      ],
      [
        {
          code: 'PROFILE_CREATE_FAILED',
          detail: '内核预检失败（退出码 1，proxy group 0）：缺少引用或依赖文件',
        },
        'IMPORT_MISSING_REFERENCE',
      ],
      [
        {
          code: 'PROFILE_CREATE_FAILED',
          detail: '内核预检失败（退出码 1）：WireGuard 私钥格式错误',
        },
        'IMPORT_VALIDATION_FAILED',
      ],
      [{ code: secret, detail: secret }, 'IMPORT_FAILED'],
      [new Error(`订阅或策略${secret}`), 'IMPORT_FAILED'],
    ] as const
    for (const [failure, diagnosis] of cases) {
      const notice = policyImportError(failure)
      expect(notice).toContain(diagnosis)
      expect(notice).not.toContain(secret)
      if ('code' in failure && failure.code.startsWith('PROFILE_'))
        expect(notice).toContain(failure.code)
    }
  })

  it('distinguishes group documents and full profiles without discarding fields', () => {
    const expected = { kind: 'groups', groups: [select('新组', 'HK')] }
    const row = '{name: 新组, type: select, proxies: [HK]}'
    expect(parsePolicySource(`- ${row}`)).toEqual(expected)
    expect(parsePolicySource(`proxy-groups: [${row}]`)).toEqual(expected)
    expect(
      parsePolicySource(`proxy-groups: [${row}]\nrules: [MATCH]`).kind,
    ).toBe('profile')
    expect(parsePolicySource('proxies: [{name: A, type: http}]').kind).toBe(
      'nodes',
    )
    expect(parsePolicySource('proxy-providers: {a: {type: http}}').kind).toBe(
      'nodes',
    )
  })

  it('reports malformed YAML without echoing source or keys and rejects non-group payloads', () => {
    const malformed = 'private-key: supersecret\nopen: ['
    expect(() => parsePolicySource(malformed)).toThrow(/\d/u)
    expect(() => parsePolicySource(malformed)).not.toThrow(/supersecret/u)
    expect(() => parsePolicySource('payload: [example.org]')).toThrow()
    expect(() => parsePolicySource('proxy-groups: []')).toThrow()
    expect(() =>
      parsePolicySource(
        '- {name: duplicate, type: select}\n- {name: duplicate, type: select}',
      ),
    ).toThrow()
  })

  it('keeps existing overlay data, tracks changes and attaches only once', () => {
    const existing = {
      prepend: [select('before', 'DIRECT')],
      append: [],
      delete: ['older'],
      custom: 42,
    }
    const groups = [
      select('app', 'chooser'),
      {
        name: 'chooser',
        type: 'fallback',
        use: ['subscription'],
        interval: 60,
      },
    ]
    const attach = { parent: 'main', child: 'app' }
    const first = previewPolicyImport({
      groups,
      base,
      overlay: existing,
      attach,
    })
    expect(first.canApply).toBe(true)
    expect(first.added).toEqual(['app', 'chooser'])
    expect(first.unreachable).toEqual([])
    expect(first.affectedRules).toContain('MATCH,main')
    expect(first.overlay).toMatchObject({
      ...existing,
      append: groups,
      'policy-attachments': [attach],
      'policy-imported': ['app', 'chooser'],
    })
    const again = previewPolicyImport({
      groups,
      base,
      overlay: first.overlay,
      attach,
    })
    expect(again.canApply).toBe(true)
    expect(again.unchanged).toEqual(['app', 'chooser'])
    expect(again.overlay).toEqual(first.overlay)
    expect(existing.append).toEqual([])
  })

  it('requires opt-in and preserves the positions of original and overlaid replacements', () => {
    const overlay = { prepend: [select('saved', 'HK')], append: [], delete: [] }
    const groups = [select('saved', 'JP'), select('main', 'JP')]
    const blocked = previewPolicyImport({ groups, base, overlay })
    expect(blocked.conflicts).toEqual(['saved', 'main'])
    expect(blocked.canApply).toBe(false)
    const ok = previewPolicyImport({ groups, base, overlay, replace: true })
    expect(ok.canApply).toBe(true)
    expect(ok.overlay.prepend).toEqual([groups[0]])
    expect(ok.overlay['policy-replacements']).toEqual([groups[1]])
    expect(ok.overlay.append).toEqual([])
    expect(ok.overlay.delete).toEqual([])
    expect(
      previewPolicyImport({ groups, base, overlay: ok.overlay }).overlay,
    ).toEqual(ok.overlay)
  })

  it('resolves references against current overlays and rejects duplicate names, cycles and missing references', () => {
    const overlay = { prepend: [], append: [], delete: ['main'] }
    for (const groups of [
      [select('new', 'unknown')],
      [select('new', 'main')],
      [select('a', 'b'), select('b', 'a')],
      [select('a', 'HK'), select('a', 'JP')],
      [select('HK', 'DIRECT')],
      [{ name: 'z', type: 'url-test', use: ['unavailable'] }],
    ]) {
      expect(previewPolicyImport({ groups, base, overlay }).canApply).toBe(
        false,
      )
    }
    const cycle = previewPolicyImport({
      groups: [select('child', 'main')],
      base,
      attach: { parent: 'main', child: 'child' },
    })
    expect(cycle.canApply).toBe(false)
  })

  it('distinguishes unreachable groups, reports affected rule chains and excludes RULE-SET names from targets', () => {
    const config = {
      ...base,
      rules: ['RULE-SET,list,main,no-resolve', 'DOMAIN,example.org,DIRECT'],
    }
    const result = previewPolicyImport({
      base: config,
      groups: [select('list', 'HK'), select('main', 'JP')],
      replace: true,
    })
    expect(result.unreachable).toEqual(['list'])
    expect(result.affectedRules).toEqual(['RULE-SET,list,main,no-resolve'])
    expect(result.canApply).toBe(true)
  })

  it('uses effective nodes/providers and protects prior imported dependencies on refresh', () => {
    const groups = [select('new', 'injected')]
    const runtime = {
      ...base,
      proxies: [{ name: 'injected' }, ...base.proxies],
    }
    const prior = previewPolicyImport({ base, groups, runtime })
    expect(prior.canApply).toBe(true)
    const refresh = previewPolicyImport({
      base,
      groups: [select('other', 'DIRECT')],
      overlay: prior.overlay,
    })
    expect(refresh.canApply).toBe(false)
    expect(refresh.errors.join()).toContain('injected')
  })

  it('routes without a parent, normalizes the domain, and updates each matcher once', () => {
    const groups = [select('Work', 'DIRECT'), select('Other', 'DIRECT')]
    const source = {
      rules: ['DOMAIN-SUFFIX,example.org,DIRECT', 'MATCH,DIRECT'],
    }
    const route = {
      type: 'DOMAIN-SUFFIX',
      domain: 'Example.Org.',
      target: 'Work',
    } as const
    const plain = previewPolicyImport({ groups, base: source })
    expect(plain.overlay).not.toHaveProperty('policy-routes')
    const first = previewPolicyImport({ groups, base: source, route })
    expect(first.canApply).toBe(true)
    expect(first.unreachable).toEqual(['Other'])
    expect(first.affectedRules).toEqual(['DOMAIN-SUFFIX,example.org,Work'])
    const runtime = { rules: [first.proposedRule, ...source.rules] }
    const again = previewPolicyImport({
      groups,
      base: source,
      overlay: first.overlay,
      runtime,
      route,
    })
    expect(again.overlay).toEqual(first.overlay)
    expect(again.affectedRules).toEqual(first.affectedRules)
    const updated = previewPolicyImport({
      groups,
      base: source,
      overlay: first.overlay,
      runtime,
      route: { ...route, target: 'Other' },
    })
    expect(updated.affectedRules).toEqual(['DOMAIN-SUFFIX,example.org,Other'])
    expect(updated.overlay['policy-routes']).toEqual([
      { type: 'DOMAIN-SUFFIX', domain: 'example.org', target: 'Other' },
    ])
    expect(source.rules).toEqual([
      'DOMAIN-SUFFIX,example.org,DIRECT',
      'MATCH,DIRECT',
    ])
    const exact = previewPolicyImport({
      groups,
      base: source,
      overlay: updated.overlay,
      route: { type: 'DOMAIN', domain: 'one.example.org', target: 'Work' },
    })
    expect(exact.affectedRules).toEqual([
      'DOMAIN,one.example.org,Work',
      'DOMAIN-SUFFIX,example.org,Other',
    ])
  })

  it('rejects invalid domains, separators and targets before saving an overlay', () => {
    for (const [domain, target] of [
      ['example.org,DIRECT', 'Work'],
      ['example.org\n', 'Work'],
      ['*.example.org', 'Work'],
      ['https://user:secret@example.org', 'Work'],
      ['127.0.0.1', 'Work'],
      ['valid.example', 'Work,extra'],
      ['valid.example', 'Work\nextra'],
      ['valid.example', 'Missing'],
    ]) {
      const result = previewPolicyImport({
        groups: [select(target === 'Missing' ? 'Work' : target, 'DIRECT')],
        base,
        route: { type: 'DOMAIN', domain, target },
      })
      expect(result.canApply).toBe(false)
      expect(result.errors.join()).not.toContain('secret')
    }
  })
})

describe('smart group selection on local import', () => {
  it('offers comparable manual groups including dynamic providers, but excludes builtins, duplicates and nested-only groups', () => {
    expect(
      importableSmartGroups({
        ...base,
        'proxy-groups': [
          select('Work', 'HK', 'JP'),
          select('Parent', 'Work', 'DIRECT'),
          select('One distinct node', 'HK', 'HK'),
          select('GLOBAL', 'HK', 'JP'),
          { name: 'All nodes', type: 'select', 'include-all': true },
          { name: 'Provider group', type: 'select', use: ['subscription'] },
          { name: 'Missing provider', type: 'select', use: ['absent'] },
          { name: 'Automatic', type: 'url-test', proxies: ['HK', 'JP'] },
        ],
      }),
    ).toEqual(['Work', 'All nodes', 'Provider group'])
    expect(
      importableSmartGroups({
        proxies: [{ name: 'HK' }],
        'proxy-groups': [{ name: 'One', type: 'select', 'include-all': true }],
      }),
    ).toEqual([])
  })
})
