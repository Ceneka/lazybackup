"use client"

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { LoadingButton } from "@/components/ui/loading-button"
import { useConvertServerToKey, type Server } from "@/lib/hooks/useServers"
import { KeyRoundIcon, ShieldCheckIcon } from "lucide-react"
import { useState } from "react"

/**
 * Password-only server callout: create a vault key, install it with the saved
 * password, verify it, and switch LazyBackup to key auth in one click.
 */
export function SwitchToKeyCard({ server }: { server: Server }) {
  const [open, setOpen] = useState(false)
  const convert = useConvertServerToKey()

  const handleConfirm = async () => {
    try {
      await convert.mutateAsync(server.id)
      setOpen(false)
    } catch {
      // The hook shows the error; keep the dialog open so it can be retried.
    }
  }

  return (
    <div
      role="note"
      className="rounded-md border border-amber-500/40 bg-amber-500/10 p-4 text-sm"
    >
      <div className="flex items-start gap-2">
        <KeyRoundIcon
          className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400"
          aria-hidden
        />
        <div className="space-y-2">
          <p className="font-medium text-amber-900 dark:text-amber-200">
            Password login can test and browse this server, but backups that move
            files need an SSH key.
          </p>
          <p className="text-muted-foreground">
            LazyBackup can create a key, install it on this server with the saved
            password, check that it works, and switch this server to key login.
            The server&apos;s own password login is not changed; LazyBackup stops
            storing the password.
          </p>
          <LoadingButton
            size="sm"
            isLoading={convert.isPending}
            loadingText="Switching…"
            onClick={() => setOpen(true)}
          >
            <ShieldCheckIcon className="h-4 w-4" />
            Switch to SSH key
          </LoadingButton>
          <AlertDialog
            open={open}
            onOpenChange={(next) => {
              if (!next && convert.isPending) return
              setOpen(next)
            }}
          >
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  Switch {server.name} to SSH key authentication?
                </AlertDialogTitle>
                <AlertDialogDescription>
                  LazyBackup will generate an Ed25519 key in its vault, add the
                  public key to <code>~/.ssh/authorized_keys</code> using the
                  saved password, verify that key login works, and then stop
                  storing the password. The server&apos;s own password login is
                  left unchanged.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={convert.isPending}>
                  Cancel
                </AlertDialogCancel>
                <LoadingButton
                  isLoading={convert.isPending}
                  loadingText="Switching…"
                  onClick={handleConfirm}
                >
                  Switch to SSH key
                </LoadingButton>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </div>
    </div>
  )
}
