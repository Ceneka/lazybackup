import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { AlertTriangleIcon } from "lucide-react"
import Link from "next/link"

export type UsedByBackup = {
  id: string
  name: string
  roles: Array<"source" | "destination">
}

export function backupRoleLabel(roles: UsedByBackup["roles"]) {
  if (roles.includes("source") && roles.includes("destination")) {
    return "Source & destination"
  }
  if (roles.includes("destination")) return "Destination"
  return "Source"
}

/** Persistent list of backups that blocked a delete (DELETE 409). */
export function InUseBlockers({
  blockers,
  className,
}: {
  blockers: UsedByBackup[] | null | undefined
  className?: string
}) {
  if (!blockers?.length) return null
  return (
    <Alert variant="destructive" className={className}>
      <AlertTriangleIcon aria-hidden />
      <AlertTitle>Cannot delete — still used by:</AlertTitle>
      <AlertDescription>
        <ul className="space-y-1">
          {blockers.map((backup) => (
            <li key={backup.id}>
              <Link
                href={`/backups/${backup.id}`}
                className="underline underline-offset-2 hover:no-underline"
              >
                {backup.name}
              </Link>{" "}
              ({backupRoleLabel(backup.roles)})
            </li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  )
}

export function UsedByBackupsCard({
  description,
  backups,
}: {
  description: string
  backups: UsedByBackup[]
}) {
  return (
    <div className="rounded-lg border bg-card p-4 text-card-foreground shadow-xs sm:p-5">
      <div className="mb-3">
        <h2 className="text-base font-semibold">Used by backups</h2>
        <p className="mt-1 text-sm text-muted-foreground">{description}</p>
      </div>
      {backups.length === 0 ? (
        <p className="text-sm text-muted-foreground">No backups reference this yet.</p>
      ) : (
        <ul className="-mx-2 divide-y border-t">
          {backups.map((backup) => (
            <li key={backup.id}>
              <Link
                href={`/backups/${backup.id}`}
                className="flex items-center justify-between gap-3 px-2 py-2.5 text-sm transition-colors hover:bg-accent/50"
              >
                <span className="min-w-0 truncate font-medium">{backup.name}</span>
                <Badge variant="muted" className="shrink-0">
                  {backupRoleLabel(backup.roles)}
                </Badge>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
