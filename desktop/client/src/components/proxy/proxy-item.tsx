import { CheckCircleOutlineRounded } from '@mui/icons-material'
import {
  alpha,
  Box,
  ListItem,
  ListItemButton,
  ListItemIcon,
  ListItemText,
  styled,
  type SxProps,
  type Theme,
} from '@mui/material'
import { useTranslation } from 'react-i18next'

import { BaseLoading } from '@/components/base'
import { useProxyDelayState } from '@/hooks/use-proxy-delay-state'
import delayManager from '@/services/delay'
import {
  memberDetails,
  type ProxyGroupView,
  type ResolvedProxyMember,
} from '@/types/proxy-view'

interface Props {
  group: ProxyGroupView
  member: ResolvedProxyMember
  selected: boolean
  showType?: boolean
  sx?: SxProps<Theme>
  onClick?: (member: ResolvedProxyMember) => void
}

const Widget = styled(Box)(() => ({
  padding: '3px 8px',
  fontSize: 13,
  fontWeight: 600,
  fontVariantNumeric: 'tabular-nums',
  borderRadius: '999px',
}))

const TypeBox = styled('span')(({ theme }) => ({
  display: 'inline-block',
  border: `1px solid ${alpha(theme.palette.text.secondary, 0.24)}`,
  backgroundColor: alpha(theme.palette.text.secondary, 0.06),
  color: alpha(theme.palette.text.secondary, 0.78),
  borderRadius: 999,
  fontSize: 10,
  fontWeight: 600,
  marginRight: '4px',
  padding: '0 6px',
  lineHeight: 1.45,
}))

export const ProxyItem = (props: Props) => {
  const { t } = useTranslation()
  const { group, member, selected, showType = true, sx, onClick } = props
  const details = memberDetails(member)
  const unresolved = member.kind === 'unresolved'
  const name = member.ref.name
  const type = unresolved ? member.ref.reason : (details?.type ?? '')
  const now = member.kind === 'group' ? member.group.now : undefined

  // -1/<=0 为不显示，-2 为 loading
  const { delayValue, isPreset, timeout, onDelay } = useProxyDelayState(
    member,
    group.name,
  )

  return (
    <ListItem sx={sx}>
      <ListItemButton
        dense
        disabled={unresolved}
        selected={!unresolved && selected}
        onClick={unresolved ? undefined : () => onClick?.(member)}
        sx={[
          {
            position: 'relative',
            borderRadius: 2,
            border: '1px solid var(--rp-border-subtle)',
            overflow: 'hidden',
            transition:
              'border-color 180ms ease, background 180ms ease, box-shadow 180ms ease',
          },
          ({ palette: { mode, primary } }) => {
            const isDark = mode === 'dark'
            const selectColor = isDark ? primary.light : primary.main
            const showDelay = delayValue > 0

            return {
              backgroundColor: 'var(--rp-surface-card-solid)',
              marginBottom: '8px',
              height: '42px',
              '&:hover': {
                borderColor: 'var(--rp-border-strong)',
                backgroundColor: isDark
                  ? alpha(primary.main, 0.1)
                  : alpha(primary.main, 0.045),
              },
              '&:hover .the-check': { display: !showDelay ? 'block' : 'none' },
              '&:hover .the-delay': { display: showDelay ? 'block' : 'none' },
              '&:hover .the-icon': { display: 'none' },
              '&.Mui-selected': {
                borderColor: alpha(primary.main, isDark ? 0.42 : 0.34),
                background: `linear-gradient(95deg, ${alpha(primary.main, isDark ? 0.22 : 0.14)} 0%, ${alpha(primary.main, isDark ? 0.07 : 0.03)} 100%), var(--rp-surface-card-solid)`,
                boxShadow: `0 6px 16px -10px ${alpha(primary.main, isDark ? 0.5 : 0.32)}`,
                '&::before': {
                  content: '""',
                  position: 'absolute',
                  left: 0,
                  top: 7,
                  bottom: 7,
                  width: 3,
                  borderRadius: '0 999px 999px 0',
                  background: `linear-gradient(180deg, ${selectColor}, ${primary.main})`,
                  boxShadow: `0 0 10px ${alpha(primary.main, 0.7)}`,
                },
              },
              '&.Mui-selected:hover': {
                background: `linear-gradient(95deg, ${alpha(primary.main, isDark ? 0.28 : 0.18)} 0%, ${alpha(primary.main, isDark ? 0.1 : 0.05)} 100%), var(--rp-surface-card-solid)`,
              },
            }
          },
        ]}
      >
        <ListItemText
          title={name}
          secondary={
            <>
              <Box
                sx={{
                  display: 'inline-block',
                  marginRight: '8px',
                  fontSize: '14px',
                  color: 'text.primary',
                }}
              >
                {name}
                {showType && now && ` - ${now}`}
              </Box>
              {showType && <TypeBox>{type}</TypeBox>}
              {!unresolved && showType && details?.udp && (
                <TypeBox>UDP</TypeBox>
              )}
              {!unresolved && showType && details?.xudp && (
                <TypeBox>XUDP</TypeBox>
              )}
              {!unresolved && showType && details?.tfo && (
                <TypeBox>TFO</TypeBox>
              )}
              {!unresolved && showType && details?.mptcp && (
                <TypeBox>MPTCP</TypeBox>
              )}
              {!unresolved && showType && details?.smux && (
                <TypeBox>SMUX</TypeBox>
              )}
            </>
          }
        />

        <ListItemIcon
          sx={{
            justifyContent: 'flex-end',
            color: 'primary.main',
            display: isPreset ? 'none' : '',
          }}
        >
          {!unresolved && delayValue === -2 && (
            <Widget>
              <BaseLoading />
            </Widget>
          )}

          {!unresolved && delayValue !== -2 && (
            <Widget
              className="the-check"
              onClick={(e) => {
                e.preventDefault()
                e.stopPropagation()
                void onDelay()
              }}
              sx={({ palette }) => ({
                display: 'none', // hover 时显示
                ':hover': { bgcolor: alpha(palette.primary.main, 0.15) },
              })}
            >
              {t('shared.actions.check')}
            </Widget>
          )}

          {!unresolved && delayValue > 0 && (
            // 显示延迟
            <Widget
              className="the-delay"
              onClick={(e) => {
                e.preventDefault()
                e.stopPropagation()
                void onDelay()
              }}
              sx={({ palette }) => ({
                color: delayManager.formatDelayColor(delayValue, timeout),
                ':hover': { bgcolor: alpha(palette.primary.main, 0.15) },
              })}
            >
              {delayManager.formatDelay(delayValue, timeout)}
            </Widget>
          )}

          {!unresolved && delayValue !== -2 && delayValue <= 0 && selected && (
            // 展示已选择的 icon
            <CheckCircleOutlineRounded
              className="the-icon"
              sx={{ fontSize: 16 }}
            />
          )}
        </ListItemIcon>
      </ListItemButton>
    </ListItem>
  )
}
