"use client"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import type { ArtifactDamage } from "@/lib/backup/artifact-damage"
import {
  artifactDamageSummary,
  artifactDamageTooltip,
} from "@/lib/dedup-verify-view"
import { cn } from "@/lib/utils"
import { AlertTriangleIcon } from "lucide-react"
import Link from "next/link"

/** Compact "Damaged" marker for history rows; hover explains the impact. */
export function ArtifactDamageBadge({
  damage,
  className,
}: {
  damage: ArtifactDamage
  className?: string
}) {
  return (
    <Badge
      variant="warning"
      className={cn("cursor-help gap-1", className)}
      title={artifactDamageTooltip(damage)}
    >
      <AlertTriangleIcon className="h-3 w-3" aria-hidden />
      Damaged
    </Badge>
  )
}

/** Detail-page notice explaining what damage means and how to fix it. */
export function ArtifactDamageAlert({
  damage,
  backupId,
  className,
}: {
  damage: ArtifactDamage
  backupId: string
  className?: string
}) {
  return (
    <Alert
      className={cn("border-amber-500/40 bg-amber-500/10", className)}
      data-testid="artifact-damage-alert"
    >
      <AlertTriangleIcon
        className="text-amber-600 dark:text-amber-400"
        aria-hidden
      />
      <AlertTitle>Damaged backup data</AlertTitle>
      <AlertDescription className="space-y-1">
        <p className="break-words text-foreground">
          This run&apos;s stored data is damaged: {artifactDamageSummary(damage)}.
          Restoring it will most likely fail.
        </p>
        <p className="break-words">
          To fix it, open the backup, run <strong>Verify</strong>, then{" "}
          <strong>Repair</strong>, and run a new backup.{" "}
          <Link
            href={`/backups/${backupId}`}
            className="font-medium text-foreground underline underline-offset-2 hover:no-underline"
          >
            Open backup
          </Link>
        </p>
      </AlertDescription>
    </Alert>
  )
}
