import { compareVersions } from 'compare-versions'

import type {
  ComponentAction,
  ComponentOutcome,
  ExternalComponent,
} from '@/services/bindings'

export type ComponentRequest = {
  item: ExternalComponent
  action: ComponentAction
  name: string
}

export function serverNeedsStop(item: ExternalComponent) {
  return (
    item.id === 'sshServer' &&
    !item.standalone &&
    item.state === 'installed' &&
    item.running !== false
  )
}

export function componentActions(
  item: ExternalComponent,
  editorInstalled: boolean,
): ComponentAction[] {
  if (item.standalone || (item.id === 'extension' && !editorInstalled))
    return []
  if (item.state === 'missing') return ['install']
  if (item.state === 'installed') return ['update', 'uninstall']
  return []
}

export function actionLabel(
  id: ExternalComponent['id'],
  action: ComponentAction,
  localPackage = false,
) {
  if (id === 'campus' && localPackage) {
    if (action === 'install') return 'installPackage'
    if (action === 'update') return 'updatePackage'
  }
  if (action === 'update' && (id === 'sshClient' || id === 'sshServer'))
    return 'windowsUpdate'
  return action
}

export function verifiedOutcome(
  before: ExternalComponent,
  action: ComponentAction,
  outcome: ComponentOutcome,
  after?: ExternalComponent,
) {
  if (outcome !== 'completed' && outcome !== 'upToDate') return outcome
  if (!after || after.id !== before.id) return 'unverified'
  if (action === 'uninstall')
    return after.state === 'missing' ? outcome : 'unverified'
  if (after.state !== 'installed') return 'unverified'
  if (action === 'install' || outcome === 'upToDate') return outcome
  if (!before.version || !after.version) return 'unverified'
  try {
    return compareVersions(after.version, before.version) > 0
      ? outcome
      : 'unverified'
  } catch {
    return 'unverified'
  }
}
