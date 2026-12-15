import { writeText } from '@tauri-apps/plugin-clipboard-manager'

import { expireDiagnosis } from '@/store/diagnostics'

import {
  getCampusRoute as queryRoute,
  getCampusStatus as queryCampus,
  openCampusClient,
  setCampusEnabled as enableCampus,
} from './cmds'
import { mutate } from './mutate'
import { campusPortal } from './network-tools'
import { setCacheData } from './query-client'

export const campusStatusKey = 'relaypilot-campus-status'
export const campusRouteKey = 'relaypilot-campus-route'

export const getCampusStatus = queryCampus
export const getCampusRoute = queryRoute

export function launchCampusClient() {
  return mutate(openCampusClient, {
    task: 'campusLaunch',
    id: campusStatusKey,
    onFulfilled: (status) => {
      expireDiagnosis()
      void setCacheData(campusStatusKey, status)
    },
    successNotice: 'connections.campus.opened',
  })
}

export const copyCampusPortal = () =>
  mutate(() => writeText(campusPortal), {
    id: 'clipboard',
    successNotice: 'connections.campus.copied',
  })

export function setCampusEnabled(enabled: boolean) {
  return mutate(() => enableCampus(enabled), {
    task: 'campusConfigure',
    id: campusStatusKey,
    onFulfilled: (status) => {
      expireDiagnosis()
      void setCacheData(campusStatusKey, status)
    },
  })
}
