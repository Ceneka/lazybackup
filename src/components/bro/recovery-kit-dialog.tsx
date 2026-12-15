"use client"

import { CopyIcon, DownloadIcon, FingerprintIcon, KeyRoundIcon } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { LoadingButton } from "@/components/ui/loading-button"
import { Textarea } from "@/components/ui/textarea"
import { useAuth } from "@/lib/hooks/useAuth"
import { performVaultPasskeyStepUp } from "@/lib/hooks/useEncryption"
import { useRecoveryKit, type RecoveryKitPayload } from "@/lib/hooks/usePeers"
import { encodeRecoveryKit } from "@/lib/peer/recovery-kit-codec"

export type RecoveryKitDialogPeer = { id: string; name: string }

function kitFileText(friend: string, kitText: string, createdAt: string): string {
  return [
    `LazyBackup recovery kit for "${friend}"`,
    `Created: ${createdAt}`,
    "",
    "WHAT THIS IS",
    "A secret that lets your friend's LazyBro reconnect to this LazyBackup",
    "instance. If this instance is lost, the kit plus your archive passphrase",
    "let you rebuild it from the encrypted copy your friend keeps.",
    "It also restores your friend's access to the backups they keep on this",
    "instance, so their LazyBro can keep storing and restoring them after a rebuild.",
    "",
    "KEEP IT SAFE",
    "Anyone with this text can act as your LazyBackup instance towards your",
    "friend's LazyBro. Store it somewhere private (a password manager is ideal),",
    "and keep it together with your archive passphrase: you need both to recover.",
    "Do not paste it into chats, tickets or shared notes.",
    "",
    "--- recovery kit ---",
    kitText,
    "",
  ].join("\n")
}

export function RecoveryKitDialog({
  peer,
  open,
  onOpenChange,
}: {
  peer: RecoveryKitDialogPeer | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const auth = useAuth()
  const makeKit = useRecoveryKit()
  const [currentPassword, setCurrentPassword] = useState("")
  const [stepUpToken, setStepUpToken] = useState("")
  const [verifyingPasskey, setVerifyingPasskey] = useState(false)
  const [kit, setKit] = useState<{ text: string; createdAt: string; friend: string } | null>(null)
  const [rotating, setRotating] = useState(false)

  const locked = Boolean(auth.data?.authEnabled)
  const hasPassword = Boolean(auth.data?.hasPassword)
  const hasPasskeys = Boolean(auth.data?.hasPasskeys)
  const friend = peer?.name?.trim() || "your friend"
  const stepUpReady =
    !locked || Boolean(stepUpToken) || (hasPassword && currentPassword.length > 0)

  const reset = () => {
    setCurrentPassword("")
    setStepUpToken("")
    setKit(null)
    setRotating(false)
  }

  const handleOpenChange = (next: boolean) => {
    if (!next) reset()
    onOpenChange(next)
  }

  const handleVerifyPasskey = async () => {
    setVerifyingPasskey(true)
    try {
      const proof = await performVaultPasskeyStepUp()
      setStepUpToken(proof.stepUpToken ?? "")
      toast.success("Passkey verified — valid for 2 minutes")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Passkey verification failed")
    } finally {
      setVerifyingPasskey(false)
    }
  }

  const handleMake = async () => {
    if (!peer) return
    try {
      const result = await makeKit.mutateAsync({
        peerId: peer.id,
        ...(locked
          ? {
              currentPassword: currentPassword || undefined,
              stepUpToken: stepUpToken || undefined,
            }
          : {}),
      })
      setCurrentPassword("")
      setStepUpToken("")
      if (result.status === "rotating") {
        setRotating(true)
        return
      }
      const payload: RecoveryKitPayload = result.kit
      setKit({
        text: encodeRecoveryKit(payload),
        createdAt: payload.createdAt,
        friend: peer.name?.trim() || "friend",
      })
    } catch {
      // toast in hook
    }
  }

  const handleCopy = async () => {
    if (!kit) return
    try {
      await navigator.clipboard.writeText(kit.text)
      toast.success("Recovery kit copied")
    } catch {
      toast.error("Copy failed — select the text and copy it manually")
    }
  }

  const handleDownload = () => {
    if (!kit) return
    const blob = new Blob([kitFileText(kit.friend, kit.text, kit.createdAt)], {
      type: "text/plain;charset=utf-8",
    })
    const url = URL.createObjectURL(blob)
    const link = document.createElement("a")
    const safeName = kit.friend.replace(/[^a-z0-9-_]+/gi, "-").replace(/^-+|-+$/g, "") || "friend"
    link.href = url
    link.download = `lazybackup-recovery-kit-${safeName}.txt`
    document.body.appendChild(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 0)
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <KeyRoundIcon className="h-5 w-5" />
            Recovery kit for {friend}
          </DialogTitle>
          <DialogDescription>
            Use this kit to rebuild LazyBackup from {friend}&apos;s copy if this
            instance is lost. It also restores {friend}&apos;s access to the
            backups they keep here, so their LazyBro can keep using this
            LazyBackup. It is a secret: keep it with your archive passphrase.
          </DialogDescription>
        </DialogHeader>

        {!locked && (
          <div className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm text-amber-950 dark:text-amber-100">
            Set an app password first (Settings → Sign-in & access). A recovery kit can only
            be made on a password-protected instance.
          </div>
        )}

        {rotating && (
          <div className="rounded-md border p-3 text-sm">
            Waiting for {friend}&apos;s app to update the connection — keep LazyBro
            running and try again in a minute.
          </div>
        )}

        {kit ? (
          <div className="space-y-3">
            <Label htmlFor="recovery-kit-text">Recovery kit</Label>
            <Textarea
              id="recovery-kit-text"
              readOnly
              rows={6}
              value={kit.text}
              className="font-mono text-xs"
              onFocus={(event) => event.currentTarget.select()}
            />
            <p className="text-xs text-muted-foreground">
              Keep this text private. Your archive passphrase is not included, and you
              need both to recover.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" onClick={() => void handleCopy()}>
                <CopyIcon className="h-4 w-4" />
                Copy
              </Button>
              <Button type="button" variant="outline" onClick={handleDownload}>
                <DownloadIcon className="h-4 w-4" />
                Download .txt
              </Button>
            </div>
          </div>
        ) : (
          locked && (
            <div className="space-y-3 rounded-md border p-3">
              <p className="text-sm font-medium">Confirm it&apos;s you</p>
              {hasPassword && (
                <div className="space-y-2">
                  <Label htmlFor="recovery-kit-password">Current password</Label>
                  <Input
                    id="recovery-kit-password"
                    type="password"
                    autoComplete="current-password"
                    value={currentPassword}
                    onChange={(e) => {
                      setCurrentPassword(e.target.value)
                      if (e.target.value) setStepUpToken("")
                    }}
                    placeholder="Required unless you verify a passkey"
                  />
                </div>
              )}
              {hasPasskeys && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={verifyingPasskey}
                    onClick={() => void handleVerifyPasskey()}
                  >
                    <FingerprintIcon className="mr-2 h-4 w-4" />
                    {verifyingPasskey ? "Waiting for passkey…" : "Verify with passkey"}
                  </Button>
                  {stepUpToken && (
                    <span className="text-xs text-emerald-600 dark:text-emerald-400">
                      Passkey verified (valid for 2 minutes)
                    </span>
                  )}
                </div>
              )}
            </div>
          )
        )}

        <DialogFooter>
          {kit ? (
            <Button type="button" onClick={() => handleOpenChange(false)}>
              Done
            </Button>
          ) : (
            <LoadingButton
              type="button"
              onClick={() => void handleMake()}
              isLoading={makeKit.isPending}
              disabled={!peer || !locked || !stepUpReady}
            >
              {rotating ? "Try again" : "Make recovery kit"}
            </LoadingButton>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
