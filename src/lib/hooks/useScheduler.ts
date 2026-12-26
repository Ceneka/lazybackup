import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import type { SchedulerStatus } from "@/lib/recovery/pause"

export const schedulerKey = ["scheduler"] as const

export function useSchedulerStatus() {
  return useQuery({
    queryKey: schedulerKey,
    queryFn: async (): Promise<SchedulerStatus> => {
      const res = await fetch("/api/scheduler")
      if (!res.ok) throw new Error("Failed to load the scheduler status")
      return res.json()
    },
    refetchInterval: 60_000,
  })
}

export function useResumeSchedules() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async () => {
      const res = await fetch("/api/scheduler/resume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: true }),
      })
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string }
        throw new Error(data.error || "Failed to resume schedules")
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: schedulerKey })
      void queryClient.invalidateQueries({ queryKey: ["status"] })
    },
  })
}
