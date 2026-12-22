import type { RelayGroupPolicy } from './bindings'
import { setRelayGroupPolicy } from './cmds'
import { mutate } from './mutate'

export function saveRelayGroup(
  profileUid: string,
  group: string,
  policy: RelayGroupPolicy | null,
) {
  return mutate(() => setRelayGroupPolicy(profileUid, group, policy), {
    id: `patch-profile:${profileUid}`,
    revalidate: [['getProfiles'], ['relaypilot-controls'], 'relaypilot-line'],
    errorNotice: false,
  })
}
