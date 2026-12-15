import DnsOutlinedIcon from '@mui/icons-material/DnsOutlined'
import ExploreOutlinedIcon from '@mui/icons-material/ExploreOutlined'
import ExtensionOutlinedIcon from '@mui/icons-material/ExtensionOutlined'
import FolderOpenOutlinedIcon from '@mui/icons-material/FolderOpenOutlined'
import ForkRightOutlinedIcon from '@mui/icons-material/ForkRightOutlined'
import HealthAndSafetyOutlinedIcon from '@mui/icons-material/HealthAndSafetyOutlined'
import HomeOutlinedIcon from '@mui/icons-material/HomeOutlined'
import HubOutlinedIcon from '@mui/icons-material/HubOutlined'
import InsightsOutlinedIcon from '@mui/icons-material/InsightsOutlined'
import LanguageOutlinedIcon from '@mui/icons-material/LanguageOutlined'
import LockOpenOutlinedIcon from '@mui/icons-material/LockOpenOutlined'
import SchoolOutlinedIcon from '@mui/icons-material/SchoolOutlined'
import SettingsOutlinedIcon from '@mui/icons-material/SettingsOutlined'
import SubjectOutlinedIcon from '@mui/icons-material/SubjectOutlined'
import WifiOutlinedIcon from '@mui/icons-material/WifiOutlined'
import { lazy, type ComponentType, type ReactNode } from 'react'

import ConnectionsSvg from '@/assets/image/itemicon/connections.svg?react'
import HomeSvg from '@/assets/image/itemicon/home.svg?react'
import LogsSvg from '@/assets/image/itemicon/logs.svg?react'
import ProfilesSvg from '@/assets/image/itemicon/profiles.svg?react'
import ProxiesSvg from '@/assets/image/itemicon/proxies.svg?react'
import RulesSvg from '@/assets/image/itemicon/rules.svg?react'
import SettingsSvg from '@/assets/image/itemicon/settings.svg?react'
import UnlockSvg from '@/assets/image/itemicon/unlock.svg?react'

import { navigationItems } from './_navigation-meta'
import HomePage from './home'
import TasksPage, { TasksIcon } from './tasks'

type NavigationItem = {
  label: (typeof navigationItems)[keyof typeof navigationItems]['label']
  path: string
  icon: ReactNode[]
  Component: ComponentType
  group?: 'network' | 'work' | 'policy' | 'analysis' | 'system'
  insertAfter?: string
}

export const navItems: NavigationItem[] = [
  {
    ...navigationItems.home,
    icon: [<HomeOutlinedIcon key="mui" />, <HomeSvg key="svg" />],
    Component: HomePage,
  },
  {
    ...navigationItems.proxies,
    group: 'network',
    icon: [<WifiOutlinedIcon key="mui" />, <ProxiesSvg key="svg" />],
    Component: lazy(() => import('./proxies')),
  },
  {
    ...navigationItems.campus,
    icon: [
      <SchoolOutlinedIcon key="mui" />,
      <SchoolOutlinedIcon key="svg" color="primary" />,
    ],
    Component: lazy(() => import('./campus')),
  },
  {
    ...navigationItems.mesh,
    icon: [
      <HubOutlinedIcon key="mui" />,
      <HubOutlinedIcon key="svg" color="primary" />,
    ],
    Component: lazy(() => import('./mesh')),
  },
  {
    ...navigationItems.scenes,
    insertAfter: navigationItems.mesh.path,
    icon: [
      <ExploreOutlinedIcon key="mui" />,
      <ExploreOutlinedIcon key="svg" color="primary" />,
    ],
    Component: lazy(() => import('./scenes')),
  },
  {
    ...navigationItems.workspace,
    group: 'work',
    insertAfter: navigationItems.scenes.path,
    icon: [
      <FolderOpenOutlinedIcon key="mui" />,
      <FolderOpenOutlinedIcon key="svg" color="primary" />,
    ],
    Component: lazy(() => import('./workspace')),
  },
  {
    ...navigationItems.profiles,
    group: 'policy',
    icon: [<DnsOutlinedIcon key="mui" />, <ProfilesSvg key="svg" />],
    Component: lazy(() => import('./profiles')),
  },
  {
    ...navigationItems.rules,
    icon: [<ForkRightOutlinedIcon key="mui" />, <RulesSvg key="svg" />],
    Component: lazy(() => import('./rules')),
  },
  {
    ...navigationItems.strategy,
    insertAfter: navigationItems.rules.path,
    icon: [
      <InsightsOutlinedIcon key="mui" />,
      <InsightsOutlinedIcon key="svg" color="primary" />,
    ],
    Component: lazy(() => import('./strategy')),
  },
  {
    ...navigationItems.connections,
    group: 'analysis',
    icon: [<LanguageOutlinedIcon key="mui" />, <ConnectionsSvg key="svg" />],
    Component: lazy(() => import('./connections')),
  },
  {
    ...navigationItems.diagnostics,
    insertAfter: navigationItems.connections.path,
    icon: [
      <HealthAndSafetyOutlinedIcon key="mui" />,
      <HealthAndSafetyOutlinedIcon key="svg" color="primary" />,
    ],
    Component: lazy(() => import('./diagnostics')),
  },
  {
    ...navigationItems.logs,
    icon: [<SubjectOutlinedIcon key="mui" />, <LogsSvg key="svg" />],
    Component: lazy(() => import('./logs')),
  },
  {
    ...navigationItems.unlock,
    icon: [<LockOpenOutlinedIcon key="mui" />, <UnlockSvg key="svg" />],
    Component: lazy(() => import('./unlock')),
  },
  {
    ...navigationItems.components,
    group: 'system',
    insertAfter: navigationItems.unlock.path,
    icon: [
      <ExtensionOutlinedIcon key="mui" />,
      <ExtensionOutlinedIcon key="svg" color="primary" />,
    ],
    Component: lazy(() => import('./components')),
  },
  {
    ...navigationItems.tasks,
    insertAfter: navigationItems.components.path,
    icon: [<TasksIcon key="mui" />, <TasksIcon key="svg" colorful />],
    Component: TasksPage,
  },
  {
    ...navigationItems.settings,
    icon: [<SettingsOutlinedIcon key="mui" />, <SettingsSvg key="svg" />],
    Component: lazy(() => import('./settings')),
  },
]
