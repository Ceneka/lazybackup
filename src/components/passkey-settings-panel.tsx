"use client"

import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { LoadingButton } from "@/components/ui/loading-button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { QueryState } from "@/components/ui/query-state"
import { ConfirmActionDialog } from "@/components/settings/confirm-action-dialog"
import { startRegistration } from "@simplewebauthn/browser"
import { FingerprintIcon, KeyRoundIcon } from "lucide-react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"
import { toast } from "sonner"
import { authStatusKey, useAuthStatus } from "@/lib/hooks/useAuth"
import { performVaultPasskeyStepUp } from "@/lib/hooks/useEncryption"

type PasskeyRow = {
  id: string
  name: string
  credentialId: string
  createdAt: string
  lastUsedAt: string | null
}

export function PasskeySettingsPanel() {
  const queryClient = useQueryClient()
  const auth = useAuthStatus()
  const [name, setName] = useState("")
  const [currentPassword, setCurrentPassword] = useState("")
  const [stepUpToken, setStepUpToken] = useState("")
  const [verifyingPasskey, setVerifyingPasskey] = useState(false)

  const locked = Boolean(auth.data?.authEnabled)
  const stepUpReady =
    !locked ||
    Boolean(stepUpToken) ||
    (Boolean(auth.data?.hasPassword) && currentPassword.length > 0)

  const verifyPasskey = async () => {
    setVerifyingPasskey(true)
    try {
      const proof = await performVaultPasskeyStepUp()
      setStepUpToken(proof.stepUpToken ?? "")
      toast.success("Passkey verified — valid for 2 minutes")
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Passkey verification failed"
      )
    } finally {
      setVerifyingPasskey(false)
    }
  }

  const listQuery = useQuery({
    queryKey: ["passkeys"],
    queryFn: async (): Promise<PasskeyRow[]> => {
      const res = await fetch("/api/auth/webauthn/credentials")
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        throw new Error((err as { error?: string }).error || "Failed to load passkeys")
      }
      const data = await res.json()
      return data.passkeys
    },
  })

  const register = useMutation({
    mutationFn: async () => {
      const optRes = await fetch("/api/auth/webauthn/register")
      if (!optRes.ok) {
        const err = await optRes.json().catch(() => ({}))
        throw new Error((err as { error?: string }).error || "Failed to start registration")
      }
      const options = await optRes.json()
      const response = await startRegistration({ optionsJSON: options })
      const verifyRes = await fetch("/api/auth/webauthn/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          response,
          name: name.trim() || undefined,
          currentPassword: currentPassword || undefined,
          stepUpToken: stepUpToken || undefined,
        }),
      })
      if (!verifyRes.ok) {
        const err = await verifyRes.json().catch(() => ({}))
        throw new Error((err as { error?: string }).error || "Registration failed")
      }
      return verifyRes.json()
    },
    onSuccess: () => {
      setName("")
      setCurrentPassword("")
      setStepUpToken("")
      void queryClient.invalidateQueries({ queryKey: ["passkeys"] })
      void queryClient.invalidateQueries({ queryKey: authStatusKey })
      toast.success("Passkey registered")
    },
    onError: (e: Error) => toast.error(e.message),
  })

  const remove = useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/auth/webauthn/credentials?id=${encodeURIComponent(id)}`, {
        method: "DELETE",
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        throw new Error((err as { error?: string }).error || "Failed to remove passkey")
      }
      return res.json()
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["passkeys"] })
      void queryClient.invalidateQueries({ queryKey: authStatusKey })
      toast.success("Passkey removed")
    },
    onError: (e: Error) => toast.error(e.message),
  })

  const passkeys = listQuery.data ?? []
  const hasPassword = Boolean(auth.data?.hasPassword)
  const authStatusLoading = auth.isLoading || !auth.data
  const lastPasskeyWithoutPassword =
    !authStatusLoading && passkeys.length === 1 && !hasPassword

  return (
    <Card id="passkeys" className="w-full scroll-mt-24">
      <CardHeader>
        <CardTitle>Passkeys</CardTitle>
        <CardDescription>
          Sign in with a device passkey (Touch ID, Windows Hello, security key).
          Works alongside or instead of the app password.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <QueryState
          query={listQuery}
          dataLabel="passkeys"
          isDataEmpty={(data) => data.length === 0}
          emptyMessage="No passkeys registered"
          emptyDescription="Register a passkey below to sign in without typing a password."
          emptyIcon={<KeyRoundIcon className="h-8 w-8 text-muted-foreground" />}
          className="py-6"
        >
          <ul className="divide-y">
            {passkeys.map((pk) => (
              <li
                key={pk.id}
                className="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0 text-sm"
              >
                <div className="min-w-0">
                  <div className="break-words font-medium">{pk.name}</div>
                  <div className="text-xs text-muted-foreground">
                    Added {new Date(pk.createdAt).toLocaleString()}
                    {pk.lastUsedAt
                      ? ` · last used ${new Date(pk.lastUsedAt).toLocaleString()}`
                      : ""}
                  </div>
                </div>
                <ConfirmActionDialog
                  title={`Remove the passkey “${pk.name}”?`}
                  description={
                    lastPasskeyWithoutPassword
                      ? "This is the only passkey and no app password is set. Add a password first — removing it would unlock the instance."
                      : "This device will no longer be able to sign in with this passkey. You can register it again later."
                  }
                  confirmLabel="Remove passkey"
                  pendingLabel="Removing…"
                  variant="destructive"
                  onConfirm={async () => {
                    await remove.mutateAsync(pk.id)
                  }}
                  disabled={
                    authStatusLoading || lastPasskeyWithoutPassword || remove.isPending
                  }
                >
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                    disabled={
                      authStatusLoading || lastPasskeyWithoutPassword || remove.isPending
                    }
                  >
                    Remove
                  </Button>
                </ConfirmActionDialog>
              </li>
            ))}
          </ul>
        </QueryState>

        {lastPasskeyWithoutPassword ? (
          <p className="text-xs text-amber-700 dark:text-amber-400">
            This is the only passkey and no app password is set. Add an app
            password in Security before removing it.
          </p>
        ) : null}

        <div className="max-w-md space-y-3">
          <div className="space-y-2">
            <Label htmlFor="passkey-name">Name (optional)</Label>
            <Input
              id="passkey-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Laptop"
            />
          </div>

          {!locked && (
            <Alert variant="warning">
              <AlertDescription>
                Set an app password first, then add passkeys. Unprotected
                instances cannot register authenticators.
              </AlertDescription>
            </Alert>
          )}

          {locked && (
            <div className="space-y-3">
              <p className="text-sm text-muted-foreground">
                Confirm it&apos;s you before registering a passkey
              </p>
              {auth.data?.hasPassword && (
                <div className="space-y-2">
                  <Label htmlFor="passkey-current-password">Current password</Label>
                  <Input
                    id="passkey-current-password"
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
              {auth.data?.hasPasskeys && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={verifyingPasskey}
                    onClick={() => void verifyPasskey()}
                  >
                    <FingerprintIcon className="h-4 w-4" />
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
          )}

          <LoadingButton
            type="button"
            isLoading={register.isPending}
            disabled={!locked || !stepUpReady}
            onClick={() => register.mutate()}
          >
            Register passkey
          </LoadingButton>
        </div>
      </CardContent>
    </Card>
  )
}
