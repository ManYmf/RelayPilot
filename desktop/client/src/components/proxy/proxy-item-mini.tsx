import { CheckCircleOutlineRounded } from '@mui/icons-material'
import { alpha, Box, ListItemButton, styled, Typography } from '@mui/material'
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
  onClick?: (member: ResolvedProxyMember) => void
}

// 多列布局
export const ProxyItemMini = (props: Props) => {
  const { group, member, selected, showType = true, onClick } = props
  const details = memberDetails(member)
  const unresolved = member.kind === 'unresolved'
  const name = member.ref.name
  const type = unresolved ? member.ref.reason : (details?.type ?? '')
  const now = member.kind === 'group' ? member.group.now : undefined

  const { t } = useTranslation()

  // -1/<=0 为不显示，-2 为 loading
  const { delayValue, isPreset, timeout, onDelay } = useProxyDelayState(
    member,
    group.name,
  )

  return (
    <ListItemButton
      dense
      disabled={unresolved}
      selected={!unresolved && selected}
      onClick={unresolved ? undefined : () => onClick?.(member)}
      sx={[
        {
          position: 'relative',
          height: 56,
          borderRadius: 2.25,
          pl: 1.6,
          pr: 1,
          justifyContent: 'space-between',
          alignItems: 'center',
          border: '1px solid var(--rp-border-subtle)',
          transition:
            'border-color 180ms ease, background 180ms ease, box-shadow 180ms ease',
        },
        ({ palette: { mode, primary } }) => {
          const isDark = mode === 'dark'
          const showDelay = delayValue > 0
          const selectColor = isDark ? primary.light : primary.main

          return {
            backgroundColor: 'var(--rp-surface-card-solid)',
            '&:hover': {
              borderColor: 'var(--rp-border-strong)',
              backgroundColor: isDark
                ? alpha(primary.main, 0.1)
                : alpha(primary.main, 0.045),
            },
            '&:hover .the-check': { display: !showDelay ? 'block' : 'none' },
            '&:hover .the-delay': { display: showDelay ? 'block' : 'none' },
            '&:hover .the-icon': { display: 'none' },
            '& .the-pin, & .the-unpin': {
              position: 'absolute',
              fontSize: '12px',
              top: '-5px',
              right: '-5px',
            },
            '& .the-unpin': { filter: 'grayscale(1)' },
            '&.Mui-selected': {
              borderColor: alpha(primary.main, isDark ? 0.42 : 0.34),
              background: `linear-gradient(100deg, ${alpha(primary.main, isDark ? 0.22 : 0.14)} 0%, ${alpha(primary.main, isDark ? 0.07 : 0.03)} 100%), var(--rp-surface-card-solid)`,
              boxShadow: `0 6px 16px -10px ${alpha(primary.main, isDark ? 0.5 : 0.32)}`,
              '&::before': {
                content: '""',
                position: 'absolute',
                left: 0,
                top: 9,
                bottom: 9,
                width: 3,
                borderRadius: '0 999px 999px 0',
                background: `linear-gradient(180deg, ${selectColor}, ${primary.main})`,
                boxShadow: `0 0 10px ${alpha(primary.main, 0.7)}`,
              },
            },
            '&.Mui-selected:hover': {
              background: `linear-gradient(100deg, ${alpha(primary.main, isDark ? 0.28 : 0.18)} 0%, ${alpha(primary.main, isDark ? 0.1 : 0.05)} 100%), var(--rp-surface-card-solid)`,
            },
          }
        },
      ]}
    >
      <Box title={`${name}\n${now ?? ''}`} sx={{ overflow: 'hidden' }}>
        <Typography
          variant="body2"
          component="div"
          color="text.primary"
          sx={{
            display: 'block',
            textOverflow: 'ellipsis',
            wordBreak: 'break-all',
            overflow: 'hidden',
            whiteSpace: 'nowrap',
          }}
        >
          {name}
        </Typography>

        {showType && (
          <Box
            sx={{
              display: 'flex',
              flexWrap: 'nowrap',
              flex: 'none',
              marginTop: '4px',
            }}
          >
            {now && (
              <Typography
                variant="body2"
                component="div"
                color="text.secondary"
                sx={{
                  display: 'block',
                  textOverflow: 'ellipsis',
                  wordBreak: 'break-all',
                  overflow: 'hidden',
                  whiteSpace: 'nowrap',
                  marginRight: '8px',
                }}
              >
                {now}
              </Typography>
            )}
            <TypeBox color="text.secondary" component="span">
              {type}
            </TypeBox>
            {!unresolved && details?.udp && (
              <TypeBox color="text.secondary" component="span">
                UDP
              </TypeBox>
            )}
            {!unresolved && details?.xudp && (
              <TypeBox color="text.secondary" component="span">
                XUDP
              </TypeBox>
            )}
            {!unresolved && details?.tfo && (
              <TypeBox color="text.secondary" component="span">
                TFO
              </TypeBox>
            )}
            {!unresolved && details?.mptcp && (
              <TypeBox color="text.secondary" component="span">
                MPTCP
              </TypeBox>
            )}
            {!unresolved && details?.smux && (
              <TypeBox color="text.secondary" component="span">
                SMUX
              </TypeBox>
            )}
          </Box>
        )}
      </Box>
      <Box
        sx={{ ml: 0.5, color: 'primary.main', display: isPreset ? 'none' : '' }}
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

        {!unresolved && delayValue >= 0 && (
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
        {!unresolved &&
          type !== 'Direct' &&
          delayValue !== -2 &&
          delayValue < 0 &&
          selected && (
            // 展示已选择的 icon
            <CheckCircleOutlineRounded
              className="the-icon"
              sx={{ fontSize: 16, mr: 0.5, display: 'block' }}
            />
          )}
      </Box>
      {!unresolved && group.fixed && group.fixed === name && (
        // 展示 fixed 状态
        <span
          className={name === group.now ? 'the-pin' : 'the-unpin'}
          title={
            group.type === 'URLTest'
              ? t('proxies.page.labels.delayCheckReset')
              : ''
          }
        >
          📌
        </span>
      )}
    </ListItemButton>
  )
}

const Widget = styled(Box)(({ theme: { typography } }) => ({
  padding: '2px 6px',
  fontSize: 13,
  fontWeight: 600,
  fontVariantNumeric: 'tabular-nums',
  fontFamily: typography.fontFamily,
  borderRadius: '999px',
}))

const TypeBox = styled(Box, {
  shouldForwardProp: (prop) => prop !== 'component',
})<{ component?: React.ElementType }>(({ theme }) => ({
  display: 'inline-block',
  border: `1px solid ${alpha(theme.palette.text.secondary, 0.24)}`,
  backgroundColor: alpha(theme.palette.text.secondary, 0.06),
  color: alpha(theme.palette.text.secondary, 0.8),
  borderRadius: 999,
  fontSize: 10,
  fontWeight: 600,
  fontFamily: theme.typography.fontFamily,
  marginRight: '4px',
  marginTop: 'auto',
  padding: '0 6px',
  lineHeight: 1.5,
}))
