"use client"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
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
    <>
      <Alert role="note" variant="warning">
        <KeyRoundIcon aria-hidden />
        <AlertTitle>
          Password login can test and browse this server, but backups that move
          files need an SSH key.
        </AlertTitle>
        <AlertDescription>
          <p>
            LazyBackup can create a key, install it on this server with the saved
            password, check that it works, and switch this server to key login.
            The server&apos;s own password login is not changed; LazyBackup stops
            storing the password.
          </p>
          <LoadingButton
            size="sm"
            className="mt-2"
            isLoading={convert.isPending}
            loadingText="Switching…"
            onClick={() => setOpen(true)}
          >
            <ShieldCheckIcon />
            Switch to SSH key
          </LoadingButton>
        </AlertDescription>
      </Alert>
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
    </>
  )
}
