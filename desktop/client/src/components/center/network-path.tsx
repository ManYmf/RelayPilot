import { SearchRounded } from '@mui/icons-material'
import {
  Alert,
  Autocomplete,
  Box,
  Button,
  Chip,
  MenuItem,
  Stack,
  TextField,
  Typography,
} from '@mui/material'
import { useState } from 'react'

import { Panel } from '@/components/center/panel'
import { useNetworkCopy } from '@/hooks/use-network-copy'
import { useProfiles } from '@/hooks/use-profiles'
import { useRecentObservation } from '@/hooks/use-recent-observation'
import type { DnsCheck } from '@/services/bindings'
import { diagnoseDns, listTunBypassApps } from '@/services/cmds'
import { inspectPath } from '@/services/network-path'
import { useQuery } from '@/services/query-client'
import { pathQuery } from '@/utils/observed-paths'

type Result = Awaited<ReturnType<typeof inspectPath>>

export function NetworkPath() {
  const { current } = useProfiles()
  return <PathLookup key={current?.uid} profile={current?.uid ?? ''} />
}

function PathLookup({ profile }: { profile: string }) {
  const copy = useNetworkCopy()
  const [process, setProcess] = useState(false)
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const [result, setResult] = useState<Result>()
  const query = pathQuery(input, process)
  const { data: apps } = useQuery({
    queryKey: 'path-applications',
    enabled: process,
    queryFn: async () =>
      [...new Set((await listTunBypassApps()).map((a) => a.name))].sort(),
    retry: false,
  })
  const fresh = useRecentObservation(result ? result.time / 1000 : undefined)
  const search = async () => {
    if (!profile || !query || busy) return
    setBusy(true)
    setResult(undefined)
    setError(false)
    try {
      setResult(await inspectPath(profile, query, process))
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }
  const preview = result?.preview
  const source = {
    mode: copy('内核模式', 'Core mode'),
    mesh: copy('虚拟内网保护', 'Mesh protection'),
    custom: copy('自定义分流', 'Custom route'),
    bypass: copy('应用绕行', 'App bypass'),
    profile: copy('订阅与脚本', 'Profile and scripts'),
    unknown: copy('来源待核实', 'Unverified origin'),
  }
  return (
    <Panel
      title={copy('查询网络路径', 'Inspect a network path')}
      action={
        <Typography variant="caption" color="text.secondary">
          {copy('本机查询，不访问目标网站', 'Local lookup · no site request')}
        </Typography>
      }
    >
      <Stack spacing={1.5}>
        <Stack
          component="form"
          direction="row"
          sx={{ gap: 1, flexWrap: 'wrap' }}
          onSubmit={(e) => {
            e.preventDefault()
            void search()
          }}
        >
          <TextField
            size="small"
            select
            value={process ? 'app' : 'host'}
            disabled={busy}
            sx={{ minWidth: 100 }}
            slotProps={{
              select: {
                inputProps: { 'aria-label': copy('查询类型', 'Target type') },
              },
            }}
            onChange={(e) => {
              setProcess(e.target.value === 'app')
              setInput('')
              setResult(undefined)
              setError(false)
            }}
          >
            <MenuItem value="host">{copy('域名', 'Domain')}</MenuItem>
            <MenuItem value="app">{copy('应用', 'App')}</MenuItem>
          </TextField>
          <Autocomplete
            freeSolo
            disabled={busy}
            sx={{ flex: '1 1 180px' }}
            size="small"
            options={process ? (apps ?? []) : []}
            inputValue={input}
            onInputChange={(_, v) => {
              setInput(v)
              setResult(undefined)
              setError(false)
            }}
            renderInput={(params) => (
              <TextField
                {...params}
                error={!!input && !query}
                placeholder={
                  process
                    ? copy(
                        '选择进程或输入应用名.exe',
                        'Select or enter an .exe',
                      )
                    : 'www.nature.com'
                }
                slotProps={{
                  ...params.slotProps,
                  htmlInput: {
                    ...params.slotProps.htmlInput,
                    'aria-label': copy('查询目标', 'Lookup target'),
                  },
                }}
              />
            )}
          />
          <Button
            type="submit"
            variant="contained"
            startIcon={<SearchRounded />}
            disabled={busy || !query || !profile}
          >
            {busy ? copy('查询中', 'Checking') : copy('查询路径', 'Inspect')}
          </Button>
        </Stack>
        {!profile && (
          <Typography variant="body2">
            {copy(
              '启用订阅后可查询路径',
              'Activate a profile to inspect paths',
            )}
          </Typography>
        )}
        {error && (
          <Alert severity="warning">
            {copy(
              '当前订阅或内核不可用，请重新查询。',
              'Profile or core unavailable. Try again.',
            )}
          </Alert>
        )}
        {result && (
          <Stack spacing={1.25} aria-live="polite">
            <Typography variant="caption" color="text.secondary">
              {result.query} · {new Date(result.time).toLocaleTimeString()} ·{' '}
              {fresh
                ? copy('本次快照', 'Snapshot')
                : copy(
                    '结果已过期，请重新查询',
                    'Expired · refresh to check again',
                  )}
            </Typography>
            <Box>
              <Typography variant="subtitle2">
                {copy('规则预测', 'Rule prediction')}
              </Typography>
              <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
                {preview?.target
                  ? [
                      source[preview.source],
                      preview.position && '#' + preview.position,
                      preview.kind,
                      '→',
                      preview.target,
                    ]
                      .filter(Boolean)
                      .join('  ')
                  : copy('无法确定匹配规则', 'Matching rule unavailable')}
              </Typography>
              {preview?.partial && (
                <Typography variant="caption" color="text.secondary">
                  {copy(
                    '更靠前的规则需要 IP、进程或外部规则集等信息，预测仅供参考。',
                    'Earlier conditions require more context. This candidate may be overridden.',
                  )}
                </Typography>
              )}
            </Box>
            <Box>
              <Typography variant="subtitle2">
                {copy('内核实际连接', 'Live core connections')}
              </Typography>
              {!result.paths?.length && (
                <Typography variant="body2" color="text.secondary">
                  {result.paths
                    ? copy(
                        '未观察到匹配的活动连接。保持目标打开再查询，系统直连可能不经过内核。',
                        'No matching active flow. Direct traffic may bypass the core. Keep the target open and try again.',
                      )
                    : copy(
                        '内核连接读取失败',
                        'Could not read core connections',
                      )}
                </Typography>
              )}
              {result.paths?.slice(0, 5).map(({ rule, chain, count }) => (
                <Stack
                  key={JSON.stringify([rule, chain])}
                  direction="row"
                  sx={{
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    gap: 1,
                    mt: 0.75,
                  }}
                >
                  <Chip
                    size="small"
                    label={count + ' × ' + (rule || '—')}
                    sx={{ maxWidth: '100%' }}
                  />
                  <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
                    {chain.join(' → ') || '—'}
                  </Typography>
                </Stack>
              ))}
              {!!result.paths && result.paths.length > 5 && (
                <Typography variant="caption">
                  {copy(
                    '仅显示连接最多的 5 条路径',
                    'Showing the five busiest paths',
                  )}
                </Typography>
              )}
            </Box>
            {!process && fresh && (
              <ResolveHost key={result.time} host={result.query} />
            )}
          </Stack>
        )}
      </Stack>
    </Panel>
  )
}

function ResolveHost({ host }: { host: string }) {
  const copy = useNetworkCopy()
  const [check, setCheck] = useState<DnsCheck | null>()
  const [pending, setPending] = useState(false)
  return (
    <Stack
      direction="row"
      sx={{ gap: 1, alignItems: 'center', flexWrap: 'wrap' }}
    >
      <Button
        size="small"
        variant="outlined"
        disabled={pending}
        onClick={async () => {
          setPending(true)
          setCheck(await diagnoseDns(host).catch(() => null))
          setPending(false)
        }}
      >
        {copy('主动测试系统 DNS', 'Test system DNS')}
      </Button>
      <Typography variant="caption" color="text.secondary">
        {pending
          ? copy('正在解析', 'Resolving')
          : check === undefined
            ? copy(
                '将向系统解析器查询域名，不测试网页连通性。',
                'Sends a DNS query only.',
              )
            : check?.ipv4 || check?.ipv6
              ? [
                  check.ipv4 && 'IPv4',
                  check.ipv6 && 'IPv6',
                  check.elapsedMs + ' ms',
                ]
                  .filter(Boolean)
                  .join(' · ')
              : copy('未获得地址', 'No address returned')}
      </Typography>
    </Stack>
  )
}
