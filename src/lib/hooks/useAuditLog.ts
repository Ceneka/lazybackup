'use client'

import { useInfiniteQuery } from '@tanstack/react-query'

export type AuditEntry = {
  id: string
  tokenId: string | null
  tokenName: string | null
  action: string
  detail: string | null
  ok: boolean
  createdAt: string
}

export type AuditPage = {
  entries: AuditEntry[]
  nextCursor: string | null
  actions: string[]
}

export type AuditFilters = {
  action?: string
  tokenId?: string
  limit?: number
}

export const auditKeys = {
  all: ['audit'] as const,
  list: (filters: AuditFilters) => ['audit', filters] as const,
}

/** Audit trail entries (newest first) with cursor pagination and filters. */
export function useAuditLog(filters: AuditFilters = {}) {
  const query = useInfiniteQuery({
    queryKey: auditKeys.list(filters),
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }): Promise<AuditPage> => {
      const searchParams = new URLSearchParams()
      if (pageParam) searchParams.set('cursor', pageParam)
      if (filters.action) searchParams.set('action', filters.action)
      if (filters.tokenId) searchParams.set('tokenId', filters.tokenId)
      if (filters.limit) searchParams.set('limit', String(filters.limit))

      const response = await fetch(`/api/audit?${searchParams.toString()}`)
      if (!response.ok) {
        const data = (await response.json().catch(() => ({}))) as {
          error?: string
        }
        throw new Error(data.error || 'Failed to load audit log')
      }
      return (await response.json()) as AuditPage
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor,
  })

  const pages = query.data?.pages ?? []
  const entries = pages.flatMap((page) => page.entries)
  const actions = pages[0]?.actions ?? []

  return {
    ...query,
    entries,
    actions,
    hasNextPage: Boolean(query.hasNextPage),
    fetchNextPage: query.fetchNextPage,
    isFetchingNextPage: query.isFetchingNextPage,
  }
}
