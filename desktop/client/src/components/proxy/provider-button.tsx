import { RefreshRounded, StorageOutlined } from '@mui/icons-material'
import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  IconButton,
  LinearProgress,
  List,
  ListItem,
  ListItemText,
  Typography,
  alpha,
  styled,
} from '@mui/material'
import { useLockFn } from 'ahooks'
import dayjs from 'dayjs'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { updateProxyProvider } from 'tauri-plugin-mihomo-api'

import { useAppRefreshers, useProxiesData } from '@/providers/app-data-context'
import { syncRuntimeProviders } from '@/services/cmds'
import { mutate } from '@/services/mutate'
import { showNotice } from '@/services/notice-service'
import parseTraffic from '@/utils/parse-traffic'

const TypeBox = styled(Box)<{ component?: React.ElementType }>(({ theme }) => ({
  display: 'inline-block',
  border: `1px solid ${alpha(theme.palette.secondary.main, 0.36)}`,
  backgroundColor: alpha(theme.palette.secondary.main, 0.1),
  color: theme.palette.secondary.main,
  borderRadius: 999,
  fontSize: 10,
  fontWeight: 600,
  marginRight: '4px',
  padding: '0 6px',
  lineHeight: 1.45,
}))

const parseExpire = (expire?: number) => {
  if (!expire) return '-'
  return dayjs(expire * 1000).format('YYYY-MM-DD')
}

export const ProviderButton = () => {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const { proxyView } = useProxiesData()
  const { refreshProxy } = useAppRefreshers()
  const [updating, setUpdating] = useState<Record<string, boolean>>({})
  const [failed, setFailed] = useState<Record<string, boolean>>({})
  const providers = proxyView?.providers ?? []
  const providerUnavailable = proxyView?.providerState === 'unavailable'

  const updateProvider = useLockFn(async (name: string) => {
    try {
      setUpdating((prev) => ({ ...prev, [name]: true }))

      await mutate(() => updateProxyProvider(name), {
        id: `update-proxy-provider-${name}`,
        errorNotice: false,
      })

      await refreshProxy()
      void mutate(() => syncRuntimeProviders(), {
        id: 'sync-runtime-providers',
        errorNotice: false,
      })

      setFailed((prev) => ({ ...prev, [name]: false }))
      showNotice.success(
        'proxies.feedback.notifications.provider.updateSuccess',
        {
          name,
        },
      )
    } catch {
      setFailed((prev) => ({ ...prev, [name]: true }))
      showNotice.error(`提供者「${name}」刷新失败，请检查来源连接。`)
    } finally {
      setUpdating((prev) => ({ ...prev, [name]: false }))
    }
  })

  const updateAllProviders = useLockFn(async () => {
    try {
      const allProviders = providers.map(({ name }) => name)
      if (allProviders.length === 0) {
        showNotice.info('proxies.feedback.notifications.provider.none')
        return
      }

      const newUpdating = allProviders.reduce(
        (acc, key) => {
          acc[key] = true
          return acc
        },
        {} as Record<string, boolean>,
      )
      setUpdating(newUpdating)

      const failures: Record<string, boolean> = {}
      for (const name of allProviders) {
        try {
          await mutate(() => updateProxyProvider(name), {
            id: `update-proxy-provider-${name}`,
            errorNotice: false,
          })
          setUpdating((prev) => ({ ...prev, [name]: false }))
        } catch {
          failures[name] = true
        }
      }
      setFailed(failures)

      await refreshProxy()
      void mutate(() => syncRuntimeProviders(), {
        id: 'sync-runtime-providers',
        errorNotice: false,
      })

      const count = Object.keys(failures).length
      if (count)
        showNotice.warning(`${count} 个提供者刷新失败，请查看各项状态。`)
      else
        showNotice.success('proxies.feedback.notifications.provider.allUpdated')
    } catch {
      showNotice.error('读取提供者状态失败，请重试。')
    } finally {
      setUpdating({})
    }
  })

  const handleClose = () => {
    setOpen(false)
    setFailed({})
  }

  if (providers.length === 0 && !providerUnavailable) return null

  return (
    <>
      <Button
        variant="outlined"
        size="small"
        startIcon={<StorageOutlined />}
        onClick={() => setOpen(true)}
        disabled={providerUnavailable}
        color={providerUnavailable ? 'warning' : 'primary'}
        sx={{
          mr: 1,
          ...(providerUnavailable && {
            '&.Mui-disabled': {
              color: 'warning.main',
              borderColor: 'warning.main',
            },
          }),
        }}
      >
        {t('proxies.page.provider.title')}
      </Button>

      <Dialog open={open} onClose={handleClose} maxWidth="sm" fullWidth>
        <DialogTitle>
          <Box
            sx={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
            }}
          >
            <Typography variant="h6">
              {t('proxies.page.provider.title')}
            </Typography>
            <Box>
              <Button
                variant="contained"
                size="small"
                onClick={updateAllProviders}
                aria-label={t('proxies.page.provider.actions.updateAll')}
              >
                {t('proxies.page.provider.actions.updateAll')}
              </Button>
            </Box>
          </Box>
        </DialogTitle>

        <DialogContent>
          <List sx={{ py: 0, minHeight: 250 }}>
            {providers.map((provider) => {
              const key = provider.name
              const updatedAt = provider.updatedAt
                ? dayjs(provider.updatedAt)
                : null
              const isUpdating = updating[key]

              const sub = provider.subscriptionInfo
              const hasSubInfo = !!sub
              const upload = sub?.upload || 0
              const download = sub?.download || 0
              const total = sub?.total || 0
              const expire = sub?.expire || 0

              const progress =
                total > 0
                  ? Math.min(
                      Math.round(((download + upload) * 100) / total) + 1,
                      100,
                    )
                  : 0

              return (
                <ListItem
                  key={key}
                  sx={[
                    {
                      p: 0,
                      mb: '8px',
                      borderRadius: 2.5,
                      border: '1px solid var(--rp-border-subtle)',
                      overflow: 'hidden',
                      transition: 'all 0.2s',
                    },
                    ({ palette: { mode, primary } }) => {
                      const hoverColor =
                        mode === 'light'
                          ? alpha(primary.main, 0.08)
                          : alpha(primary.main, 0.16)

                      return {
                        backgroundColor: 'var(--rp-surface-card-solid)',
                        '&:hover': {
                          backgroundColor: hoverColor,
                          borderColor: 'var(--rp-border-strong)',
                        },
                      }
                    },
                  ]}
                >
                  <ListItemText
                    sx={{ px: 2, py: 1 }}
                    primary={
                      <Box
                        sx={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                        }}
                      >
                        <Typography
                          variant="subtitle1"
                          component="div"
                          noWrap
                          title={key}
                          sx={{ display: 'flex', alignItems: 'center' }}
                        >
                          <span style={{ marginRight: '8px' }}>{key}</span>
                          <TypeBox component="span">
                            {provider.proxyRecordIds.length}
                          </TypeBox>
                          <TypeBox component="span">
                            {provider.vehicleType}
                          </TypeBox>
                        </Typography>

                        <Typography
                          variant="body2"
                          color="text.secondary"
                          noWrap
                        >
                          <small>{t('shared.labels.updateAt')}: </small>
                          {updatedAt?.fromNow() ?? '-'}
                        </Typography>
                      </Box>
                    }
                    secondary={
                      <>
                        {(provider.proxyRecordIds.length === 0 ||
                          failed[key]) && (
                          <Typography
                            component="span"
                            variant="body2"
                            color="warning.main"
                          >
                            {provider.proxyRecordIds.length === 0
                              ? '当前没有可用节点，请检查来源或刷新。'
                              : '本次刷新失败，继续使用已加载的节点。'}
                          </Typography>
                        )}
                        {hasSubInfo && (
                          <>
                            <Box
                              sx={{
                                mb: 1,
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                              }}
                            >
                              <span
                                title={t('shared.labels.usedTotal') as string}
                              >
                                {parseTraffic(upload + download)} /{' '}
                                {parseTraffic(total)}
                              </span>
                              <span
                                title={t('shared.labels.expireTime') as string}
                              >
                                {parseExpire(expire)}
                              </span>
                            </Box>

                            <LinearProgress
                              variant="determinate"
                              value={progress}
                              sx={{
                                height: 6,
                                borderRadius: 3,
                                opacity: total > 0 ? 1 : 0,
                              }}
                            />
                          </>
                        )}
                      </>
                    }
                  />
                  <Divider orientation="vertical" flexItem />
                  <Box
                    sx={{
                      width: 40,
                      display: 'flex',
                      justifyContent: 'center',
                      alignItems: 'center',
                    }}
                  >
                    <IconButton
                      size="small"
                      color="primary"
                      onClick={() => {
                        updateProvider(key)
                      }}
                      disabled={isUpdating}
                      sx={{
                        animation: isUpdating
                          ? 'spin 1s linear infinite'
                          : 'none',
                        '@keyframes spin': {
                          '0%': { transform: 'rotate(0deg)' },
                          '100%': { transform: 'rotate(360deg)' },
                        },
                      }}
                      title={t('proxies.page.provider.actions.update')}
                      aria-label={t('proxies.page.provider.actions.update')}
                    >
                      <RefreshRounded />
                    </IconButton>
                  </Box>
                </ListItem>
              )
            })}
          </List>
        </DialogContent>

        <DialogActions>
          <Button onClick={handleClose} variant="outlined">
            {t('shared.actions.close')}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  )
}
