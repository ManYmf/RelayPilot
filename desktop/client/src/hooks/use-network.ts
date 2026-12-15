import { useRef } from 'react'

import { useVisibility } from '@/hooks/use-visibility'
import { getNetworkInterfacesInfo } from '@/services/cmds'
import { useQuery } from '@/services/query-client'

export function useNetworkObservation<T>(
  queryKey: string,
  read: (refresh: boolean) => Promise<T>,
  enabled = true,
) {
  const refreshRef = useRef(false)
  const visible = useVisibility()
  const query = useQuery({
    queryKey,
    queryFn: () => {
      // Consume the bypass once so retries and background reads can reuse the cache.
      const force = refreshRef.current
      refreshRef.current = false
      return read(force)
    },
    enabled,
    // Match the native display cache lifetime. Manual refresh still bypasses it.
    refetchInterval: visible ? 15000 : false,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    retry: 1,
  })
  return {
    ...query,
    refetch: () => {
      refreshRef.current = true
      return query.refetch()
    },
  }
}

export const useNetworkInterfaces = () => {
  const {
    data,
    error,
    isFetching,
    isLoading,
    refetch: mutate,
  } = useQuery({
    queryKey: ['getNetworkInterfacesInfo'],
    queryFn: getNetworkInterfacesInfo,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    placeholderData: [],
  })

  return {
    networkInterfaces: data || [],
    loading: isLoading || isFetching,
    error,
    mutate,
  }
}
