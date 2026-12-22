import { Box, LinearProgress, Stack, Typography } from '@mui/material'
import { useMemo } from 'react'

import { Panel } from '@/components/center/panel'
import { useNetworkCopy } from '@/hooks/use-network-copy'
import parseTraffic from '@/utils/parse-traffic'

export function AppUsage({
  active,
  closed,
}: {
  active: IConnectionsItem[]
  closed: IConnectionsItem[]
}) {
  const copy = useNetworkCopy()
  const rows = useMemo(() => {
    const totals = new Map<
      string,
      { name: string; up: number; down: number; count: number }
    >()
    const seen = new Set<string>()
    for (const row of [...active, ...closed]) {
      if (seen.has(row.id)) continue
      seen.add(row.id)
      const name = row.metadata.process || ''
      const key = name.toLowerCase()
      const total = totals.get(key) ?? { name, up: 0, down: 0, count: 0 }
      total.up += row.upload
      total.down += row.download
      total.count++
      totals.set(key, total)
    }
    return [...totals.values()].sort((a, b) => b.down + b.up - a.down - a.up)
  }, [active, closed])
  const bytes = rows.reduce((sum, row) => sum + row.up + row.down, 0)
  return (
    <Box sx={{ overflow: 'auto', px: 1.5, py: 1 }}>
      <Panel
        title={copy('应用用量', 'App usage')}
        hint={copy(
          '仅统计内核当前连接和最近保留的已关闭连接。清除记录或旧连接移出列表时，用量会随之减少。',
          'Includes active and recently closed core connections. Totals decrease when records expire or are cleared.',
        )}
      >
        <Stack spacing={2}>
          {!rows.length && (
            <Typography variant="body2">
              {copy('暂无连接记录', 'No recorded flows')}
            </Typography>
          )}
          {rows.map(({ name, count, up, down }) => (
            <Box key={name}>
              <Stack
                direction="row"
                sx={{
                  alignItems: 'center',
                  gap: 1,
                  mb: 0.75,
                  flexWrap: 'wrap',
                }}
              >
                <Typography
                  variant="body2"
                  sx={{ fontWeight: 650, flex: 1, overflowWrap: 'anywhere' }}
                >
                  {name || copy('未识别应用', 'Unknown app')}
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  {count} {copy('条连接', 'flows')}
                </Typography>
                <Typography
                  variant="body2"
                  sx={{ fontVariantNumeric: 'tabular-nums' }}
                >
                  ↓ {parseTraffic(down).join(' ')} ↑{' '}
                  {parseTraffic(up).join(' ')}
                </Typography>
              </Stack>
              <LinearProgress
                variant="determinate"
                aria-label={name || copy('未识别应用', 'Unknown app')}
                value={bytes ? ((up + down) * 100) / bytes : 0}
                sx={{ borderRadius: 2 }}
              />
            </Box>
          ))}
        </Stack>
      </Panel>
    </Box>
  )
}
