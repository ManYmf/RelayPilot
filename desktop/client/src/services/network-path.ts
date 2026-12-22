import { getConnections } from 'tauri-plugin-mihomo-api'

import { observedPaths } from '@/utils/observed-paths'

import { getProfiles, previewNetworkPath } from './cmds'

export async function inspectPath(
  profile: string,
  query: string,
  process: boolean,
) {
  const [prediction, snapshot] = await Promise.allSettled([
    previewNetworkPath(profile, query, process),
    getConnections(),
  ])
  if ((await getProfiles()).current !== profile)
    throw new Error('Profile changed')
  return {
    query,
    process,
    time: Date.now(),
    preview: prediction.status === 'fulfilled' ? prediction.value : null,
    paths:
      snapshot.status === 'fulfilled'
        ? observedPaths(snapshot.value.connections ?? [], query, process)
        : null,
  }
}
