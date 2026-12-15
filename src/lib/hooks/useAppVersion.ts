import { APP_VERSION } from "@/lib/app-version"
import type { SecurityAdvisory } from "@/lib/version/advisories"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"

export type AppVersionInfo = {
  current: string
  latest: string | null
  htmlUrl: string | null
  updateAvailable: boolean
  status: "ok" | "unknown" | "disabled"
  checkedAt: string
  /** Advisories whose affected range includes this running version. */
  advisories: SecurityAdvisory[]
}

export const versionKeys = {
  all: ["app-version"] as const,
}

function unknownInfo(): AppVersionInfo {
  return {
    current: APP_VERSION,
    latest: null,
    htmlUrl: null,
    updateAvailable: false,
    status: "unknown",
    checkedAt: new Date().toISOString(),
    advisories: [],
  }
}

async function fetchVersionInfo(refresh = false): Promise<AppVersionInfo> {
  try {
    const res = await fetch(refresh ? "/api/version?refresh=1" : "/api/version", {
      cache: "no-store",
    })
    if (!res.ok) return unknownInfo()
    return res.json()
  } catch {
    return unknownInfo()
  }
}

/** Settings (and similar) — 1h staleTime; server caches GitHub for ~24h. Never throws. */
export function useAppVersion() {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: versionKeys.all,
    queryFn: () => fetchVersionInfo(),
    staleTime: 60 * 60 * 1000,
    retry: false,
  })

  const refreshAppVersion = useMutation({
    mutationFn: () => fetchVersionInfo(true),
    onSuccess: (info) => {
      queryClient.setQueryData(versionKeys.all, info)
      if (info.status === "disabled") {
        toast.info("Update check is disabled (DISABLE_UPDATE_CHECK)")
      } else if (info.status === "unknown") {
        toast.error("Couldn't reach GitHub to check for updates")
      } else {
        toast.success("Update check complete")
      }
    },
  })

  return { ...query, refreshAppVersion }
}
