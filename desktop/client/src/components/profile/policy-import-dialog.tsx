import {
  Alert,
  Box,
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  MenuItem,
  Stack,
  TextField,
  Typography,
} from '@mui/material'
import * as yaml from 'js-yaml'
import { useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  createProfile,
  getProfiles,
  getRuntimeConfig,
  importProfile,
  readProfileFile,
  saveProfileFileOutcome,
} from '@/services/cmds'
import { mutate } from '@/services/mutate'
import { isValidUrl } from '@/utils/network'
import {
  type DomainRoute,
  importableSmartGroups,
  parsePolicySource,
  policyImportError,
  previewPolicyImport,
} from '@/utils/policy-import'
import { parseWireGuardProfile } from '@/utils/wireguard-import'

export interface ImportDraft {
  name: string
  text: string
}

type Groups = Extract<
  ReturnType<typeof parsePolicySource>,
  { kind: 'groups' }
>['groups']
type Target = Awaited<ReturnType<typeof readTarget>>
type Prepared =
  | { kind: 'groups'; groups: Groups; target: Target }
  | {
      kind: 'profile'
      content: string
      summary: string
      wireguard: boolean
      smartGroups: string[]
    }
  | { kind: 'url'; url: string }

async function readTarget() {
  const state = await getProfiles()
  const profile = state.items?.find((item) => item.uid === state.current)
  if (!profile?.uid || !profile.option?.groups) return null
  const [base, overlay, runtime] = await Promise.all([
    readProfileFile(profile.uid),
    readProfileFile(profile.option.groups),
    getRuntimeConfig(),
  ])
  try {
    return {
      uid: profile.uid,
      file: profile.file,
      groupId: profile.option.groups,
      name: profile.name,
      base,
      overlay,
      runtime,
      baseData: yaml.load(base),
      overlayData: yaml.load(overlay),
    }
  } catch {
    throw new Error('当前订阅或其策略组覆盖包含无效 YAML。请先修复该订阅。')
  }
}

function nodeProfile(config: Record<string, unknown>) {
  const nodes = Array.isArray(config.proxies) ? config.proxies : []
  const used = new Set(nodes.map((node) => node?.name))
  let selector = '节点选择'
  while (used.has(selector)) selector += '组'
  return {
    ...config,
    'proxy-groups': [{ name: selector, type: 'select', 'include-all': true }],
    rules: [`MATCH,${selector}`],
  }
}

export function PolicyImportDialog({
  initial,
  onClose,
  onSaved,
  onAddSource,
}: {
  initial: ImportDraft
  onClose: () => void
  onSaved: () => Promise<void>
  onAddSource: (draft: ImportDraft) => void
}) {
  const [text, setText] = useState(initial.text)
  const [name, setName] = useState(initial.name.replace(/\.(conf|ya?ml)$/i, ''))
  const [prepared, setPrepared] = useState<Prepared>()
  const [error, setError] = useState('')
  const [replace, setReplace] = useState(false)
  const [parent, setParent] = useState('')
  const [child, setChild] = useState('')
  const [routeType, setRouteType] = useState<DomainRoute['type'] | ''>('')
  const [domain, setDomain] = useState('')
  const { t } = useTranslation()
  const [smartGroup, setSmartGroup] = useState('')
  const [activate, setActivate] = useState(true)
  const [busy, setBusy] = useState(false)
  const workingRef = useRef(false)
  const pickRef = useRef<HTMLInputElement>(null)
  const check = useMemo(() => {
    if (prepared?.kind !== 'groups') return undefined
    const result = previewPolicyImport({
      groups: prepared.groups,
      base: prepared.target?.baseData ?? {
        rules: [routeType ? 'MATCH,DIRECT' : `MATCH,${child}`],
      },
      overlay: prepared.target?.overlayData,
      runtime: prepared.target?.runtime,
      replace,
      attach: parent && child ? { parent, child } : undefined,
      route: routeType ? { type: routeType, domain, target: child } : undefined,
    })
    if (
      !prepared.target &&
      prepared.groups.some(
        (g) =>
          (!Array.isArray(g.proxies) || !g.proxies.length) &&
          (g['include-all'] ||
            g['include-all-proxies'] ||
            g['include-all-providers']),
      )
    ) {
      result.canApply = false
      result.errors.push('该策略组要从订阅收集节点。请先补充节点来源。')
    }
    return result
  }, [prepared, replace, parent, child, routeType, domain])

  const preview = async () => {
    if (workingRef.current) return
    workingRef.current = true
    setBusy(true)
    setError('')
    setReplace(false)
    setParent('')
    setRouteType('')
    setDomain('')
    setSmartGroup('')
    try {
      const value = text.trim()
      if (new Blob([value]).size > 16 * 1024 * 1024)
        throw new Error('导入内容超过 16 MiB。')
      if (isValidUrl(value)) {
        setPrepared({ kind: 'url', url: value })
      } else if (/^\s*\[Interface\]\s*(?:[#;].*)?$/im.test(value)) {
        const converted = parseWireGuardProfile(
          value,
          name.trim() || 'WireGuard',
        )
        setPrepared({
          kind: 'profile',
          content: yaml.dump(converted),
          summary: '已转换 WireGuard 节点、地址范围及分流规则。',
          wireguard: true,
          smartGroups: importableSmartGroups(converted),
        })
      } else {
        const source = parsePolicySource(value)
        if (source.kind === 'groups') {
          const target = await readTarget()
          setChild(source.groups[0]?.name ?? '')
          setPrepared({ kind: 'groups', groups: source.groups, target })
        } else {
          const nodesOnly = source.kind === 'nodes'
          const config = nodesOnly ? nodeProfile(source.config) : source.config
          setPrepared({
            kind: 'profile',
            content: nodesOnly ? yaml.dump(config) : value,
            smartGroups: importableSmartGroups(config),
            summary: nodesOnly
              ? '已识别节点集合，将生成一个手选组和默认分流规则。'
              : '完整 Clash / Mihomo 配置，将保留其中的策略组、节点提供者和规则。',
            wireguard: false,
          })
        }
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : '读取失败，请检查订阅和输入格式。',
      )
    } finally {
      workingRef.current = false
      setBusy(false)
    }
  }

  const apply = async () => {
    if (!prepared || workingRef.current) return
    workingRef.current = true
    setBusy(true)
    setError('')
    try {
      if (prepared.kind === 'groups' && check && !prepared.target) {
        if (!check.canApply) return
        const content = yaml.dump({
          proxies: [],
          'proxy-groups': prepared.groups,
          rules: check.proposedRule
            ? [check.proposedRule, 'MATCH,DIRECT']
            : [`MATCH,${child}`],
        })
        await mutate(
          () =>
            createProfile(
              { type: 'local', name: name.trim() || child },
              content,
              activate,
            ),
          { id: 'create-profile', errorNotice: false },
        )
      } else if (prepared.kind === 'groups' && check && prepared.target) {
        if (!check.canApply) return
        const snapshot = prepared.target
        const result = await mutate(
          async () => {
            const current = await readTarget()
            if (
              !current ||
              current.uid !== snapshot.uid ||
              current.groupId !== snapshot.groupId ||
              current.base !== snapshot.base ||
              current.overlay !== snapshot.overlay ||
              JSON.stringify(current.runtime) !==
                JSON.stringify(snapshot.runtime)
            )
              throw new Error(
                '订阅或策略已更新。请返回并重新预览，再应用更改。',
              )
            return saveProfileFileOutcome(
              current.groupId,
              yaml.dump(check.overlay),
              snapshot,
            )
          },
          { id: `save-profile-file:${snapshot.groupId}`, errorNotice: false },
        )
        if (!result.ok || result.value.status !== 'valid') {
          setError(policyImportError(result.value))
          return
        }
      } else if (prepared.kind !== 'groups') {
        const config = prepared
        await mutate(
          () =>
            config.kind === 'url'
              ? importProfile(config.url, undefined, activate)
              : createProfile(
                  {
                    type: 'local',
                    name: name.trim() || '导入的策略配置',
                    smart_group: smartGroup || null,
                  },
                  config.content,
                  activate,
                ),
          {
            task: config.kind === 'url' ? 'profileImport' : undefined,
            id: config.kind === 'url' ? 'import-profile' : 'create-profile',
            errorNotice: false,
          },
        )
      }
      await onSaved()
      onClose()
    } catch (err) {
      setError(policyImportError(err))
    } finally {
      workingRef.current = false
      setBusy(false)
    }
  }

  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle>导入配置与策略组</DialogTitle>
      <DialogContent dividers>
        <Stack spacing={2}>
          {!prepared && (
            <>
              <TextField
                label="配置名称（可选）"
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={busy}
              />
              <TextField
                autoFocus
                multiline
                minRows={6}
                maxRows={14}
                label="配置内容或订阅链接"
                value={text}
                disabled={busy}
                placeholder="粘贴订阅链接、Clash YAML、proxy-groups 片段或 WireGuard .conf"
                onChange={(e) => {
                  setText(e.target.value)
                  setError('')
                }}
              />
              <Box>
                <Button
                  variant="outlined"
                  onClick={() => pickRef.current?.click()}
                  disabled={busy}
                >
                  选择本地文件
                </Button>
                <input
                  hidden
                  type="file"
                  accept=".yaml,.yml,.conf,.txt"
                  ref={pickRef}
                  onChange={async (e) => {
                    const file = e.target.files?.[0]
                    if (!file) return
                    if (file.size > 16 * 1024 * 1024) {
                      setError('文件超过 16 MiB。')
                      return
                    }
                    try {
                      setText(await file.text())
                      setName(file.name.replace(/\.(conf|ya?ml|txt)$/i, ''))
                      setError('')
                    } catch {
                      setError('文件读取失败。')
                    }
                  }}
                />
              </Box>
            </>
          )}
          {prepared?.kind === 'url' && (
            <Typography>
              将从 {new URL(prepared.url).hostname} 导入订阅，并保留其更新地址。
            </Typography>
          )}
          {prepared?.kind === 'profile' && (
            <Typography>{prepared.summary}</Typography>
          )}
          {prepared?.kind === 'profile' && prepared.smartGroups.length > 0 && (
            <TextField
              select
              fullWidth
              label={t('home.relay.importGroup')}
              value={smartGroup}
              disabled={busy}
              onChange={(e) => setSmartGroup(e.target.value)}
              helperText={t('home.relay.importGroupHelp')}
              slotProps={{
                select: { displayEmpty: true },
                inputLabel: { shrink: true },
              }}
            >
              <MenuItem value="">{t('home.relay.manual')}</MenuItem>
              {prepared.smartGroups.map((g) => (
                <MenuItem key={g} value={g}>
                  {g}
                </MenuItem>
              ))}
            </TextField>
          )}
          {prepared?.kind === 'profile' && prepared.wireguard && (
            <Alert severity="info">
              WireGuard 作为策略出口运行。节点 DNS 用于该出口的域名解析；Windows
              的系统 DNS 由客户端网络模式管理。
            </Alert>
          )}
          {prepared && (prepared.kind !== 'groups' || !prepared.target) && (
            <FormControlLabel
              control={
                <Checkbox
                  checked={activate}
                  onChange={(e) => setActivate(e.target.checked)}
                  disabled={busy}
                />
              }
              label="导入后启用此配置"
            />
          )}
          {prepared?.kind === 'groups' && check && (
            <>
              <Typography>
                目标订阅：{prepared.target?.name ?? '新建本地配置'} ·{' '}
                {prepared.groups.length} 个策略组
              </Typography>
              {check.added.length > 0 && (
                <Typography>新增：{check.added.join('、')}</Typography>
              )}
              {check.unchanged.length > 0 && (
                <Typography>已存在：{check.unchanged.join('、')}</Typography>
              )}
              {(check.conflicts.length > 0 || check.replaced.length > 0) && (
                <FormControlLabel
                  control={
                    <Checkbox
                      checked={replace}
                      onChange={(e) => setReplace(e.target.checked)}
                      disabled={busy}
                    />
                  }
                  label={`替换同名策略组：${[...new Set([...check.conflicts, ...check.replaced])].join('、')}`}
                />
              )}
              {prepared.target && (
                <TextField
                  select
                  label="接入已有手选组"
                  value={parent}
                  onChange={(e) => setParent(e.target.value)}
                  disabled={busy}
                  slotProps={{
                    select: { displayEmpty: true },
                    inputLabel: { shrink: true },
                  }}
                >
                  <MenuItem value="">沿用现有规则与组引用</MenuItem>
                  {check.selectors.map((n) => (
                    <MenuItem key={n} value={n}>
                      {n}
                    </MenuItem>
                  ))}
                </TextField>
              )}
              <TextField
                select
                label="新增分流规则"
                value={routeType}
                onChange={(e) =>
                  setRouteType(e.target.value as DomainRoute['type'] | '')
                }
                disabled={busy}
                slotProps={{
                  select: { displayEmpty: true },
                  inputLabel: { shrink: true },
                }}
              >
                <MenuItem value="">不添加域名规则</MenuItem>
                <MenuItem value="DOMAIN">仅匹配此域名</MenuItem>
                <MenuItem value="DOMAIN-SUFFIX">匹配此域名及其子域名</MenuItem>
              </TextField>
              {routeType && (
                <TextField
                  label="域名"
                  placeholder="example.com"
                  value={domain}
                  onChange={(e) => setDomain(e.target.value)}
                  disabled={busy}
                  helperText={
                    prepared.target
                      ? '此规则优先于订阅原有规则。'
                      : '其他流量使用直连。'
                  }
                />
              )}
              {(routeType || parent || !prepared.target) && (
                <TextField
                  select
                  label={
                    routeType
                      ? '规则目标策略组'
                      : prepared.target
                        ? '加入该手选组的成员'
                        : '默认出口策略组'
                  }
                  value={child}
                  onChange={(e) => setChild(e.target.value)}
                  disabled={busy}
                >
                  {prepared.groups.map((g) => (
                    <MenuItem key={g.name} value={g.name}>
                      {g.name}
                    </MenuItem>
                  ))}
                </TextField>
              )}
              {!!check.unreachable.length && (
                <Alert severity="warning">
                  尚未接到分流规则：{check.unreachable.join('、')}
                  。可选择已有手选组或添加域名规则。
                </Alert>
              )}
              {!!check.affectedRules.length && (
                <Typography variant="body2">
                  涉及的规则：{check.affectedRules.slice(0, 6).join(' · ')}
                </Typography>
              )}
              {check.warnings.map((w) => (
                <Alert severity="warning" key={w}>
                  {w}
                </Alert>
              ))}
              {check.errors.map((e) => (
                <Alert severity="error" key={e}>
                  {e}
                </Alert>
              ))}
              {(!prepared.target || check.errors.length > 0) && (
                <Button
                  variant="outlined"
                  disabled={busy}
                  onClick={() => onAddSource({ name, text })}
                >
                  先导入节点来源，再返回此策略组
                </Button>
              )}
            </>
          )}
          {error && <Alert severity="error">{error}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          取消
        </Button>
        {prepared && (
          <Button
            onClick={() => {
              setPrepared(undefined)
              setError('')
            }}
            disabled={busy}
          >
            返回
          </Button>
        )}
        <Button
          variant="contained"
          disabled={
            busy || !text.trim() || (check !== undefined && !check.canApply)
          }
          onClick={prepared ? apply : preview}
        >
          {busy ? '处理中…' : prepared ? '应用导入' : '预览导入'}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
