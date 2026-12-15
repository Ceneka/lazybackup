"use client"

import { LoadingButton } from "@/components/ui/loading-button"
import { Card, CardContent } from "@/components/ui/card"
import type { useSettings } from "@/lib/hooks/useSettings"
import { AlertCircleIcon } from "lucide-react"

type SettingsQuery = ReturnType<typeof useSettings>

export function SettingsLoadError({
  settingsQuery,
}: {
  settingsQuery: SettingsQuery
}) {
  if (!(settingsQuery.isError && !settingsQuery.hasLoaded)) return null
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-3 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm"
    >
      <AlertCircleIcon className="h-5 w-5 shrink-0 text-destructive" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="font-medium">Couldn’t load settings</p>
        <p className="text-muted-foreground">
          {settingsQuery.error instanceof Error
            ? settingsQuery.error.message
            : "The settings API did not respond."}{" "}
          Editable fields stay hidden until settings load so a save can’t
          overwrite them with defaults.
        </p>
      </div>
      <LoadingButton
        variant="outline"
        size="sm"
        isLoading={settingsQuery.isFetching}
        loadingText="Retrying…"
        onClick={() => void settingsQuery.refetch()}
      >
        Retry
      </LoadingButton>
    </div>
  )
}

export function SettingsLoadingCard() {
  return (
    <Card>
      <CardContent className="py-6 text-sm text-muted-foreground">
        Loading settings…
      </CardContent>
    </Card>
  )
}
