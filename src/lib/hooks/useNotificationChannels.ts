import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"

export interface NotificationChannel {
  id: string
  name: string
  type: "webhook" | "email"
  enabled: boolean
  config: Record<string, unknown>
  events: string[]
  hasPassword: boolean
  lastError: string | null
  lastSentAt: string | null
  createdAt: string
  updatedAt: string
}

const CHANNELS_KEY = ["notificationChannels"] as const

async function errorMessage(response: Response, fallback: string): Promise<string> {
  const data = (await response.json().catch(() => ({}))) as {
    error?: string
    details?: Array<{ message?: string }>
  }
  const detail = data.details?.[0]?.message
  return detail || data.error || fallback
}

export function useNotificationChannels() {
  const queryClient = useQueryClient()
  const query = useQuery<NotificationChannel[]>({
    queryKey: CHANNELS_KEY,
    queryFn: async () => {
      const response = await fetch("/api/settings/channels")
      if (!response.ok) {
        throw new Error(await errorMessage(response, "Failed to load notification channels"))
      }
      return response.json()
    },
  })

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: CHANNELS_KEY })

  const create = useMutation({
    mutationFn: async (body: {
      name: string
      type: "webhook" | "email"
      enabled: boolean
      config: Record<string, unknown>
      events: string[]
    }) => {
      const response = await fetch("/api/settings/channels", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      if (!response.ok) {
        throw new Error(await errorMessage(response, "Failed to create channel"))
      }
      return (await response.json()) as NotificationChannel
    },
    onSuccess: () => {
      void invalidate()
      toast.success("Notification channel saved")
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Failed to create channel")
    },
  })

  const update = useMutation({
    mutationFn: async ({
      id,
      body,
    }: {
      id: string
      body: {
        name?: string
        enabled?: boolean
        config?: Record<string, unknown>
        events?: string[]
      }
    }) => {
      const response = await fetch(`/api/settings/channels/${encodeURIComponent(id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      if (!response.ok) {
        throw new Error(await errorMessage(response, "Failed to update channel"))
      }
      return (await response.json()) as NotificationChannel
    },
    onSuccess: () => {
      void invalidate()
      toast.success("Notification channel saved")
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Failed to update channel")
    },
  })

  const remove = useMutation({
    mutationFn: async (id: string) => {
      const response = await fetch(`/api/settings/channels/${encodeURIComponent(id)}`, {
        method: "DELETE",
      })
      if (!response.ok) {
        throw new Error(await errorMessage(response, "Failed to delete channel"))
      }
      return response.json()
    },
    onSuccess: () => {
      void invalidate()
      toast.success("Notification channel deleted")
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Failed to delete channel")
    },
  })

  const test = useMutation({
    mutationFn: async (body: {
      id?: string
      type: "webhook" | "email"
      config: Record<string, unknown>
    }) => {
      const response = await fetch("/api/settings/channels/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      if (!response.ok) {
        throw new Error(await errorMessage(response, "Failed to send test notification"))
      }
      return response.json()
    },
    onSuccess: () => {
      toast.success("Test notification sent")
      void invalidate()
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Failed to send test notification")
    },
  })

  return { query, create, update, remove, test }
}
