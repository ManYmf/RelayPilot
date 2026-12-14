import {
  FolderOpenRounded,
  InsertDriveFileOutlined,
  RefreshRounded,
} from '@mui/icons-material'
import {
  Box,
  Button,
  IconButton,
  List,
  ListItem,
  ListItemText,
  MenuItem,
  Select,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material'
import { open as openDialog } from '@tauri-apps/plugin-dialog'
import { useLockFn } from 'ahooks'
import type { Ref } from 'react'
import { useImperativeHandle, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  BaseDialog,
  BaseSplitChipEditor,
  DialogRef,
  Switch,
  TooltipIcon,
} from '@/components/base'
import { useClash } from '@/hooks/use-clash'
import { useVerge } from '@/hooks/use-verge'
import {
  enhanceProfiles,
  listTunBypassApps,
  type TunBypassApp,
} from '@/services/cmds'
import { mutate } from '@/services/mutate'
import { showNotice } from '@/services/notice-service'
import getSystem from '@/utils/get-system'
import { areValidIpCidrs } from '@/utils/network'

import { DnsModeSwitch } from './dns-mode-switch'
import { StackModeSwitch } from './stack-mode-switch'

const OS = getSystem()
const BYPASS_SPLIT_PATTERN = /[\r\n]+/

const splitRouteExcludeAddress = (value: string) =>
  value
    .split(/[,\n;\r]+/)
    .map((item) => item.trim())
    .filter(Boolean)

const normalizeBypassKey = (item: string) =>
  OS === 'windows' ? item.toLowerCase() : item

const splitBypassApps = (value: string) => {
  const seen = new Set<string>()
  const items: string[] = []
  for (const raw of value.split(BYPASS_SPLIT_PATTERN)) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const key = normalizeBypassKey(trimmed)
    if (!seen.has(key)) {
      seen.add(key)
      items.push(trimmed)
    }
  }
  return items
}

const appendBypassApps = (current: string, additions: string[]) =>
  splitBypassApps([current, ...additions].filter(Boolean).join('\n')).join('\n')

const ensureTrailingSeparator = (dirPath: string) => {
  const separator = OS === 'windows' ? '\\' : '/'
  return dirPath.endsWith('\\') || dirPath.endsWith('/')
    ? dirPath
    : `${dirPath}${separator}`
}

export function TunViewer({ ref }: { ref?: Ref<DialogRef> }) {
  const { t } = useTranslation()

  const { clash, mutateClash, patchClash } = useClash()
  const { verge, mutateVerge, patchVerge } = useVerge()

  const [open, setOpen] = useState(false)
  const [runningApps, setRunningApps] = useState<TunBypassApp[]>([])
  const [loadingApps, setLoadingApps] = useState(false)
  const [values, setValues] = useState({
    stack: 'mips',
    device: OS === 'macos' ? 'utun1024' : 'Mihomo',
    autoRoute: true,
    routeExcludeAddress: '',
    bypassApps: '',
    autoRedirect: false,
    autoDetectInterface: true,
    dnsHijack: ['any:53'],
    strictRoute: false,
    mtu: 1500,
    dnsMode: '',
  })

  const refreshRunningApps = useLockFn(async () => {
    if (OS !== 'windows') return
    setLoadingApps(true)
    try {
      const apps = await listTunBypassApps()
      setRunningApps(apps)
    } catch (err: any) {
      showNotice.error(err)
    } finally {
      setLoadingApps(false)
    }
  })

  const routeExcludeAddressItems = splitRouteExcludeAddress(
    values.routeExcludeAddress,
  )
  const routeExcludeAddressError =
    values.autoRoute &&
    routeExcludeAddressItems.length > 0 &&
    !areValidIpCidrs(routeExcludeAddressItems)
  const routeExcludeAddressHelperText = routeExcludeAddressError
    ? t('settings.modals.tun.messages.invalidRouteExcludeAddress')
    : t('settings.modals.tun.messages.routeExcludeAddressHint')

  const bypassAppKeySet = useMemo(() => {
    const keys = new Set<string>()
    for (const item of splitBypassApps(values.bypassApps)) {
      keys.add(normalizeBypassKey(item))
    }
    return keys
  }, [values.bypassApps])

  useImperativeHandle(ref, () => ({
    open: () => {
      setOpen(true)
      const nextAutoRoute = clash?.tun['auto-route'] ?? true
      const rawAutoRedirect = clash?.tun['auto-redirect'] ?? false
      const computedAutoRedirect =
        OS === 'linux' ? (nextAutoRoute ? rawAutoRedirect : false) : false
      setValues({
        stack: clash?.tun.stack ?? 'mips',
        device: clash?.tun.device ?? (OS === 'macos' ? 'utun1024' : 'Mihomo'),
        autoRoute: nextAutoRoute,
        routeExcludeAddress: (clash?.tun['route-exclude-address'] ?? []).join(
          ',',
        ),
        bypassApps: (verge?.relay_tun_bypass_apps ?? []).join('\n'),
        autoRedirect: computedAutoRedirect,
        autoDetectInterface: clash?.tun['auto-detect-interface'] ?? true,
        dnsHijack: clash?.tun['dns-hijack'] ?? ['any:53'],
        strictRoute: clash?.tun['strict-route'] ?? false,
        mtu: clash?.tun.mtu ?? 1500,
        dnsMode: clash?.tun['dns-mode'] ?? '',
      })
      void refreshRunningApps()
    },
    close: () => setOpen(false),
  }))

  const handleBrowseApp = useLockFn(async () => {
    try {
      const selected = await openDialog({
        multiple: true,
        directory: false,
        ...(OS === 'windows'
          ? { filters: [{ name: 'Executable', extensions: ['exe'] }] }
          : {}),
      })
      if (!selected) return
      const picked = Array.isArray(selected) ? selected : [selected]
      setValues((prev) => ({
        ...prev,
        bypassApps: appendBypassApps(prev.bypassApps, picked),
      }))
    } catch (err: any) {
      showNotice.error(err)
    }
  })

  const handleBrowseFolder = useLockFn(async () => {
    try {
      const selected = await openDialog({
        multiple: false,
        directory: true,
      })
      if (!selected || Array.isArray(selected)) return
      setValues((prev) => ({
        ...prev,
        bypassApps: appendBypassApps(prev.bypassApps, [
          ensureTrailingSeparator(selected),
        ]),
      }))
    } catch (err: any) {
      showNotice.error(err)
    }
  })

  const onSave = useLockFn(async () => {
    try {
      const routeExcludeAddress = routeExcludeAddressItems
      const bypassApps = splitBypassApps(values.bypassApps)

      if (routeExcludeAddressError) {
        showNotice.error(
          'settings.modals.tun.messages.invalidRouteExcludeAddress',
        )
        return
      }

      const tun: IConfigData['tun'] = {
        stack: values.stack,
        device:
          values.device === ''
            ? OS === 'macos'
              ? 'utun1024'
              : 'Mihomo'
            : values.device,
        'auto-route': values.autoRoute,
        'route-exclude-address': routeExcludeAddress,
        ...(OS === 'linux'
          ? {
              'auto-redirect': values.autoRedirect,
            }
          : {}),
        'auto-detect-interface': values.autoDetectInterface,
        'dns-hijack': values.dnsHijack[0] === '' ? [] : values.dnsHijack,
        'dns-mode': values.dnsMode,
        'strict-route': values.strictRoute,
        mtu: values.mtu ?? 1500,
      }
      await patchVerge({ relay_tun_bypass_apps: bypassApps })
      await mutateVerge(
        (old) => ({
          ...old,
          relay_tun_bypass_apps: bypassApps,
        }),
        false,
      )
      await patchClash({ tun })
      await mutateClash(
        (old) => ({
          ...old!,
          tun,
        }),
        false,
      )
      setOpen(false)
      showNotice.success('settings.modals.tun.messages.applied')
      void mutate(() => enhanceProfiles(), {
        id: 'enhance-profiles',
        errorNotice: false,
      }).catch((err: any) => {
        showNotice.error(err)
      })
    } catch (err: any) {
      showNotice.error(err)
    }
  })

  return (
    <BaseDialog
      open={open}
      title={
        <Box sx={{ display: 'flex', justifyContent: 'space-between', gap: 1 }}>
          <Typography variant="h6">{t('settings.modals.tun.title')}</Typography>
          <Button
            variant="outlined"
            size="small"
            onClick={async () => {
              const tun: IConfigData['tun'] = {
                stack: 'mips',
                device: OS === 'macos' ? 'utun1024' : 'Mihomo',
                'auto-route': true,
                ...(OS === 'linux'
                  ? {
                      'auto-redirect': false,
                    }
                  : {}),
                'auto-detect-interface': true,
                'dns-hijack': ['any:53'],
                'route-exclude-address': [],
                'dns-mode': '',
                'strict-route': false,
                mtu: 1500,
              }
              setValues({
                stack: 'mips',
                device: OS === 'macos' ? 'utun1024' : 'Mihomo',
                autoRoute: true,
                routeExcludeAddress: '',
                bypassApps: '',
                autoRedirect: false,
                autoDetectInterface: true,
                dnsHijack: ['any:53'],
                strictRoute: false,
                mtu: 1500,
                dnsMode: '',
              })
              await patchVerge({ relay_tun_bypass_apps: [] })
              await mutateVerge(
                (old) => ({
                  ...old,
                  relay_tun_bypass_apps: [],
                }),
                false,
              )
              await patchClash({ tun })
              await mutateClash(
                (old) => ({
                  ...old!,
                  tun,
                }),
                false,
              )
            }}
          >
            {t('shared.actions.resetToDefault')}
          </Button>
        </Box>
      }
      contentSx={{ width: 450 }}
      okBtn={t('shared.actions.save')}
      cancelBtn={t('shared.actions.cancel')}
      onClose={() => setOpen(false)}
      onCancel={() => setOpen(false)}
      onOk={onSave}
    >
      <List>
        <ListItem sx={{ padding: '5px 2px' }}>
          <ListItemText primary={t('settings.modals.tun.fields.stack')} />
          <StackModeSwitch
            value={values.stack}
            onChange={(value) => {
              setValues((v) => ({
                ...v,
                stack: value,
              }))
            }}
          />
        </ListItem>

        <ListItem sx={{ padding: '5px 2px' }}>
          <ListItemText
            primary={t('settings.modals.tun.fields.dnsMode')}
            sx={{ maxWidth: 'fit-content' }}
          />
          <TooltipIcon
            title={t('settings.modals.tun.tooltips.dnsMode')}
            sx={{ opacity: 0.7 }}
          />
          <Box sx={{ marginLeft: 'auto' }}>
            <DnsModeSwitch
              value={values.dnsMode}
              onChange={(value) => {
                setValues((v) => ({ ...v, dnsMode: value }))
              }}
            />
          </Box>
        </ListItem>

        <ListItem sx={{ padding: '5px 2px' }}>
          <ListItemText primary={t('settings.modals.tun.fields.device')} />
          <TextField
            autoComplete="new-password"
            size="small"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck="false"
            sx={{ width: 250 }}
            value={values.device}
            placeholder="Mihomo"
            onChange={(e) =>
              setValues((v) => ({ ...v, device: e.target.value }))
            }
          />
        </ListItem>

        <ListItem sx={{ padding: '5px 2px' }}>
          <ListItemText primary={t('settings.modals.tun.fields.autoRoute')} />
          <Switch
            edge="end"
            checked={values.autoRoute}
            onChange={(_, c) =>
              setValues((v) => ({
                ...v,
                autoRoute: c,
                autoRedirect: c ? v.autoRedirect : false,
              }))
            }
          />
        </ListItem>

        {OS === 'linux' && (
          <ListItem sx={{ padding: '5px 2px' }}>
            <ListItemText
              primary={t('settings.modals.tun.fields.autoRedirect')}
              sx={{ maxWidth: 'fit-content' }}
            />
            <TooltipIcon
              title={t('settings.modals.tun.tooltips.autoRedirect')}
              sx={{ opacity: values.autoRoute ? 0.7 : 0.3 }}
            />
            <Switch
              edge="end"
              checked={values.autoRedirect}
              onChange={(_, c) =>
                setValues((v) => ({
                  ...v,
                  autoRedirect: v.autoRoute ? c : v.autoRedirect,
                }))
              }
              disabled={!values.autoRoute}
              sx={{ marginLeft: 'auto' }}
            />
          </ListItem>
        )}

        <ListItem sx={{ padding: '5px 2px' }}>
          <ListItemText primary={t('settings.modals.tun.fields.strictRoute')} />
          <Switch
            edge="end"
            checked={values.strictRoute}
            onChange={(_, c) => setValues((v) => ({ ...v, strictRoute: c }))}
          />
        </ListItem>

        <ListItem sx={{ padding: '5px 2px' }}>
          <ListItemText
            primary={t('settings.modals.tun.fields.autoDetectInterface')}
          />
          <Switch
            edge="end"
            checked={values.autoDetectInterface}
            onChange={(_, c) =>
              setValues((v) => ({ ...v, autoDetectInterface: c }))
            }
          />
        </ListItem>

        <ListItem sx={{ padding: '5px 2px' }}>
          <ListItemText primary={t('settings.modals.tun.fields.dnsHijack')} />
          <TextField
            autoComplete="new-password"
            size="small"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck="false"
            sx={{ width: 250 }}
            value={values.dnsHijack.join(',')}
            placeholder={t('settings.modals.tun.tooltips.dnsHijack')}
            onChange={(e) =>
              setValues((v) => ({ ...v, dnsHijack: e.target.value.split(',') }))
            }
          />
        </ListItem>

        <ListItem sx={{ padding: '5px 2px' }}>
          <ListItemText primary={t('settings.modals.tun.fields.mtu')} />
          <TextField
            autoComplete="new-password"
            size="small"
            type="number"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck="false"
            sx={{ width: 250 }}
            value={values.mtu}
            placeholder="1500"
            onChange={(e) =>
              setValues((v) => ({
                ...v,
                mtu: parseInt(e.target.value),
              }))
            }
          />
        </ListItem>

        <BaseSplitChipEditor
          value={values.routeExcludeAddress}
          placeholder="192.168.0.0/16"
          ariaLabel={t('settings.modals.tun.fields.routeExcludeAddress')}
          disabled={!values.autoRoute}
          error={routeExcludeAddressError}
          helperText={routeExcludeAddressHelperText}
          onChange={(nextValue) =>
            setValues((v) => ({ ...v, routeExcludeAddress: nextValue }))
          }
          renderHeader={(modeToggle) => (
            <ListItem sx={{ padding: '5px 2px' }}>
              <ListItemText
                primary={t('settings.modals.tun.fields.routeExcludeAddress')}
              />
              {modeToggle ? (
                <Box sx={{ marginLeft: 'auto' }}>{modeToggle}</Box>
              ) : null}
            </ListItem>
          )}
        />

        <BaseSplitChipEditor
          value={values.bypassApps}
          separator="\n"
          splitPattern={BYPASS_SPLIT_PATTERN}
          placeholder={
            OS === 'windows'
              ? 'ToDesk.exe'
              : '/Applications/App.app/Contents/MacOS/App'
          }
          ariaLabel={t('settings.modals.tun.fields.bypassApps')}
          helperText={t('settings.modals.tun.messages.bypassAppsHint')}
          onChange={(nextValue) =>
            setValues((v) => ({ ...v, bypassApps: nextValue }))
          }
          renderHeader={(modeToggle) => (
            <>
              <ListItem sx={{ padding: '8px 2px 4px' }}>
                <ListItemText
                  primary={t('settings.modals.tun.fields.bypassApps')}
                />
                <Box
                  sx={{
                    marginLeft: 'auto',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 0.5,
                  }}
                >
                  <Button
                    variant="outlined"
                    size="small"
                    startIcon={<InsertDriveFileOutlined fontSize="small" />}
                    onClick={handleBrowseApp}
                    sx={{ minHeight: 28, py: 0, px: 1 }}
                  >
                    {t('settings.modals.tun.actions.browseApp')}
                  </Button>
                  <Button
                    variant="outlined"
                    size="small"
                    startIcon={<FolderOpenRounded fontSize="small" />}
                    onClick={handleBrowseFolder}
                    sx={{ minHeight: 28, py: 0, px: 1 }}
                  >
                    {t('settings.modals.tun.actions.browseFolder')}
                  </Button>
                  {modeToggle}
                </Box>
              </ListItem>
              {OS === 'windows' && (
                <Box
                  sx={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 0.5,
                    px: '2px',
                    pb: 1,
                  }}
                >
                  <Select
                    size="small"
                    fullWidth
                    displayEmpty
                    value=""
                    disabled={loadingApps}
                    sx={{ '& > .MuiSelect-select': { py: '5px' } }}
                    onChange={(event) => {
                      const picked = event.target.value as string
                      if (!picked) return
                      setValues((prev) => ({
                        ...prev,
                        bypassApps: appendBypassApps(prev.bypassApps, [picked]),
                      }))
                    }}
                  >
                    <MenuItem value="" disabled>
                      {t('settings.modals.tun.actions.pickRunningApp')}
                    </MenuItem>
                    {runningApps.length === 0 ? (
                      <MenuItem value="__empty__" disabled>
                        {t('settings.modals.tun.messages.noRunningApps')}
                      </MenuItem>
                    ) : (
                      runningApps.map((app) => {
                        const alreadyAdded =
                          bypassAppKeySet.has(normalizeBypassKey(app.path)) ||
                          bypassAppKeySet.has(normalizeBypassKey(app.name))
                        return (
                          <MenuItem
                            key={app.path}
                            value={app.path}
                            disabled={alreadyAdded}
                          >
                            <Box sx={{ overflow: 'hidden' }}>
                              <Typography variant="body2" noWrap>
                                {app.name}
                              </Typography>
                              <Typography
                                variant="caption"
                                color="text.secondary"
                                sx={{ display: 'block' }}
                                noWrap
                              >
                                {app.path}
                              </Typography>
                            </Box>
                          </MenuItem>
                        )
                      })
                    )}
                  </Select>
                  <Tooltip
                    title={t('settings.modals.tun.actions.refreshRunningApps')}
                  >
                    <span>
                      <IconButton
                        size="small"
                        disabled={loadingApps}
                        aria-label={t(
                          'settings.modals.tun.actions.refreshRunningApps',
                        )}
                        onClick={() => {
                          void refreshRunningApps()
                        }}
                      >
                        <RefreshRounded fontSize="small" />
                      </IconButton>
                    </span>
                  </Tooltip>
                </Box>
              )}
            </>
          )}
        />
      </List>
    </BaseDialog>
  )
}
