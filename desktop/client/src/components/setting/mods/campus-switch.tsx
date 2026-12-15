import { Button } from '@mui/material'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'

import { Switch } from '@/components/base'
import { useVisibility } from '@/hooks/use-visibility'
import type { CampusStatus } from '@/services/bindings'
import {
  campusStatusKey,
  getCampusStatus,
  setCampusEnabled,
} from '@/services/campus'
import { useQuery } from '@/services/query-client'

import { SettingItem } from './setting-comp'

const statusInterval = (data?: CampusStatus) =>
  data?.stage === 'checking' ||
  data?.stage === 'confirming' ||
  data?.stage === 'launched'
    ? 3000
    : 15000

export function CampusSwitch({ showLink = true }: { showLink?: boolean }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const visible = useVisibility()
  const [saving, setSaving] = useState(false)
  const { data, error } = useQuery({
    queryKey: campusStatusKey,
    queryFn: getCampusStatus,
    refetchInterval: visible ? statusInterval : false,
    refetchOnWindowFocus: true,
  })
  const label = t('settings.campus.label')
  const status = error ? 'unavailable' : (data?.stage ?? 'loading')
  return (
    <SettingItem
      label={label}
      secondary={
        !showLink && data?.enabled && !error && status !== 'missingClient'
          ? t('connections.campus.auto')
          : t(`settings.campus.${status}`)
      }
    >
      {showLink && (
        <Button size="small" onClick={() => navigate('/campus')} sx={{ mr: 1 }}>
          {t('connections.campus.manage')}
        </Button>
      )}
      <Switch
        edge="end"
        checked={data?.enabled ?? false}
        disabled={saving || !data}
        slotProps={{ input: { 'aria-label': label } }}
        onChange={async (_, enabled) => {
          setSaving(true)
          try {
            await setCampusEnabled(enabled)
          } catch {
            // The mutation service displays the backend failure.
          } finally {
            setSaving(false)
          }
        }}
      />
    </SettingItem>
  )
}
