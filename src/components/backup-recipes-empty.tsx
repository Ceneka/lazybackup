"use client"

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { LoadingButton } from "@/components/ui/loading-button"
import { useSeedDemo } from "@/lib/hooks/useDashboard"
import { usePeers } from "@/lib/hooks/usePeers"
import { friendPossessive } from "@/lib/peer/friend-copy"
import {
  DatabaseIcon,
  HardDriveIcon,
  CloudIcon,
  ArrowRightIcon,
  PlusIcon,
  ServerIcon,
  FolderIcon,
  UsersIcon,
} from "lucide-react"
import Link from "next/link"
import { useState, type ReactNode } from "react"

type Recipe = {
  id: string
  title: string
  description: string
  href: string
  icon: ReactNode
  from: string
  to: string
}

const RECIPES: Recipe[] = [
  {
    id: "server-path-local",
    title: "Server path → this host",
    description:
      "Pull a filesystem path from an SSH server into /backups on this host. The default From → To job.",
    href: "/backups/new?recipe=server-path-local",
    icon: <ServerIcon className="h-5 w-5 text-muted-foreground" />,
    from: "server path",
    to: "this host",
  },
  {
    id: "volume-local",
    title: "Docker volume → this host",
    description:
      "Pack a named Docker volume on a source server to a .tar.gz on this host.",
    href: "/backups/new?recipe=volume-local",
    icon: <FolderIcon className="h-5 w-5 text-muted-foreground" />,
    from: "volume",
    to: "this host",
  },
  {
    id: "database-local",
    title: "Database dump → this host",
    description:
      "Logical Postgres/MySQL/MariaDB dump to a local path. Pick a server and its container; the dump runs with docker exec.",
    href: "/backups/new?recipe=database-local",
    icon: <DatabaseIcon className="h-5 w-5 text-muted-foreground" />,
    from: "database",
    to: "this host",
  },
  {
    id: "path-s3",
    title: "Path → S3",
    description:
      "Rsync a filesystem path into an S3-compatible bucket (MinIO, R2, B2, AWS).",
    href: "/backups/new?recipe=path-s3",
    icon: <CloudIcon className="h-5 w-5 text-muted-foreground" />,
    from: "path",
    to: "S3",
  },
  {
    id: "instance",
    title: "Instance meta-backup",
    description:
      "Pack this LazyBackup’s SQLite DB, age vault, and SSH keys for disaster recovery.",
    href: "/backups/new?recipe=instance",
    icon: <HardDriveIcon className="h-5 w-5 text-muted-foreground" />,
    from: "this instance",
    to: "path / S3",
  },
]

export function BackupRecipesEmpty() {
  const peersQuery = usePeers()
  const friend = (peersQuery.data?.peers || []).find((peer) => peer.status === "active")
  const recipes: Recipe[] = friend
    ? [
        {
          id: "bro-peer",
          title: `Back up to ${friend.name}`,
          description:
            "Encrypt files here and store them on your friend's computer when their app checks in.",
          href: `/backups/new?recipe=bro-peer&peerId=${encodeURIComponent(friend.id)}`,
          icon: <UsersIcon className="h-5 w-5 text-muted-foreground" />,
          from: "this host",
          to: `${friendPossessive(friend.name)} disk`,
        },
        ...RECIPES,
      ]
    : RECIPES

  return (
    <div className="space-y-6 py-4">
      <div className="text-center space-y-2">
        <h3 className="text-base font-semibold">No backups yet</h3>
        <p className="text-sm text-muted-foreground max-w-md mx-auto">
          Start with a common From → To job. Each recipe opens the new-backup form with sensible
          defaults — edit paths and credentials before saving.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 sm:gap-4">
        {recipes.map((recipe) => (
          <Link
            key={recipe.id}
            href={recipe.href}
            className="group flex flex-col gap-3 rounded-lg border bg-card p-4 text-left shadow-xs sm:p-5 transition-colors hover:bg-accent/40 hover:border-foreground/20"
          >
            <div className="flex items-center gap-2">
              {recipe.icon}
              <span className="text-sm font-semibold">{recipe.title}</span>
            </div>
            <p className="text-sm text-muted-foreground flex-1">{recipe.description}</p>
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span>{recipe.from}</span>
              <ArrowRightIcon className="h-3 w-3 shrink-0" />
              <span>{recipe.to}</span>
            </p>
          </Link>
        ))}
      </div>

      <div className="flex flex-col items-center gap-3">
        <Button asChild>
          <Link href="/backups/new">
            <PlusIcon aria-hidden="true" className="h-4 w-4" />
            Start from scratch
          </Link>
        </Button>
        <p className="text-sm text-muted-foreground">
          Restoring a lost LazyBackup?{" "}
          <Link href="/recover" className="underline underline-offset-4">
            Recover from a backup
          </Link>
        </p>
        {process.env.NODE_ENV !== "production" ? <DevSeedCta /> : null}
      </div>
    </div>
  )
}

/** Screenshot fixtures — compiled out of production builds (`NODE_ENV` inlined). */
function DevSeedCta() {
  const seed = useSeedDemo()
  const [open, setOpen] = useState(false)

  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger asChild>
        <Button variant="ghost" size="sm" className="text-muted-foreground">
          Load screenshot fixtures
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Replace data with demo fixtures?</AlertDialogTitle>
          <AlertDialogDescription>
            This wipes servers, SSH keys, backup configs, and history, then loads
            screenshot-friendly demo data. Auth (password and passkeys) is left
            alone. Use only on a disposable local instance.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={seed.isPending}>Cancel</AlertDialogCancel>
          <LoadingButton
            type="button"
            onClick={() => {
              seed.mutate(undefined, { onSuccess: () => setOpen(false) })
            }}
            isLoading={seed.isPending}
            loadingText="Loading..."
          >
            Load fixtures
          </LoadingButton>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
