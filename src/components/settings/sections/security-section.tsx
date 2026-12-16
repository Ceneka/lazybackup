"use client"

import { useState } from "react"
import { toast } from "sonner"
import { LockIcon } from "lucide-react"
import { AuditLogPanel } from "@/components/audit-log-panel"
import { ConfirmActionDialog } from "@/components/settings/confirm-action-dialog"
import { PasskeySettingsPanel } from "@/components/passkey-settings-panel"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { LoadingButton } from "@/components/ui/loading-button"
import { MIN_PASSWORD_LENGTH } from "@/lib/auth/constants"
import { useAuth } from "@/lib/hooks/useAuth"

export function SecuritySection() {
  const auth = useAuth()

  const [newPassword, setNewPassword] = useState("")
  const [confirmPassword, setConfirmPassword] = useState("")
  const [currentPassword, setCurrentPassword] = useState("")
  const [revokeTokensOnChange, setRevokeTokensOnChange] = useState(false)

  const authEnabled = Boolean(auth.data?.authEnabled)
  const hasPassword = Boolean(auth.data?.hasPassword)
  const hasPasskeys = Boolean(auth.data?.hasPasskeys)

  const clearPasswordFields = () => {
    setNewPassword("")
    setConfirmPassword("")
    setCurrentPassword("")
  }

  const handleSetPassword = async () => {
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      toast.error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`)
      return
    }
    if (newPassword !== confirmPassword) {
      toast.error("Passwords do not match")
      return
    }
    try {
      await auth.updatePassword.mutateAsync({
        action: "set",
        password: newPassword,
      })
      clearPasswordFields()
    } catch {
      // toast in hook
    }
  }

  const handleChangePassword = async () => {
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      toast.error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`)
      return
    }
    if (newPassword !== confirmPassword) {
      toast.error("Passwords do not match")
      return
    }
    try {
      await auth.updatePassword.mutateAsync({
        action: "change",
        currentPassword,
        password: newPassword,
        revokeApiTokens: revokeTokensOnChange,
      })
      setRevokeTokensOnChange(false)
      clearPasswordFields()
    } catch {
      // toast in hook
    }
  }

  const handleRemovePassword = async () => {
    if (!currentPassword) {
      toast.error("Enter your current password to remove protection")
      return
    }
    await auth.updatePassword.mutateAsync({
      action: "remove",
      currentPassword,
    })
    clearPasswordFields()
  }

  return (
    <div className="space-y-6">
      <Card id="app-password" className="w-full scroll-mt-24">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <LockIcon className="h-5 w-5" />
            App password
          </CardTitle>
          <CardDescription>
            Optional lock for the whole dashboard and APIs. Scheduled backups
            are unaffected.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Status:{" "}
            <span className="font-medium text-foreground">
              {auth.isLoading
                ? "Loading…"
                : hasPassword
                  ? "Password set"
                  : authEnabled
                    ? "No password (passkey or other lock)"
                    : "Open (no password / passkey)"}
            </span>
          </p>

          {!hasPassword ? (
            <div className="max-w-md space-y-3">
              <div className="space-y-2">
                <Label htmlFor="set-password">New password</Label>
                <Input
                  id="set-password"
                  type="password"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder={`At least ${MIN_PASSWORD_LENGTH} characters`}
                />
                <p className="text-xs text-muted-foreground">
                  At least {MIN_PASSWORD_LENGTH} characters.
                </p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="set-confirm">Confirm password</Label>
                <Input
                  id="set-confirm"
                  type="password"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                />
              </div>
              <LoadingButton
                onClick={() => void handleSetPassword()}
                isLoading={auth.updatePassword.isPending}
                loadingText="Saving…"
                disabled={!newPassword || !confirmPassword}
              >
                Enable password protection
              </LoadingButton>
            </div>
          ) : (
            <div className="max-w-md space-y-4">
              <div className="space-y-3">
                <div className="space-y-2">
                  <Label htmlFor="current-password">Current password</Label>
                  <Input
                    id="current-password"
                    type="password"
                    autoComplete="current-password"
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="change-password">New password</Label>
                  <Input
                    id="change-password"
                    type="password"
                    autoComplete="new-password"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder={`At least ${MIN_PASSWORD_LENGTH} characters`}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="change-confirm">Confirm new password</Label>
                  <Input
                    id="change-confirm"
                    type="password"
                    autoComplete="new-password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                  />
                </div>
                <label className="flex cursor-pointer items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={revokeTokensOnChange}
                    onChange={(e) => setRevokeTokensOnChange(e.target.checked)}
                  />
                  <span>
                    <span className="font-medium">Revoke all API tokens</span>
                    <span className="block text-muted-foreground">
                      Use this if the old password may have leaked. Agents using
                      existing tokens lose access immediately.
                    </span>
                  </span>
                </label>
                <LoadingButton
                  onClick={() => void handleChangePassword()}
                  isLoading={
                    auth.updatePassword.isPending &&
                    auth.updatePassword.variables?.action === "change"
                  }
                  loadingText="Updating…"
                  disabled={
                    !currentPassword || !newPassword || !confirmPassword
                  }
                >
                  Change password
                </LoadingButton>
              </div>

              <div className="space-y-2 rounded-md border border-destructive/40 bg-destructive/5 p-3">
                <p className="text-sm font-medium text-destructive">
                  Remove password protection
                </p>
                <p className="text-sm text-muted-foreground">
                  {hasPasskeys
                    ? "Passkeys will still protect this instance. The app password will stop working; vault operations will ask for a passkey instead."
                    : "The dashboard and API will be unlocked. Anyone who can reach this URL can manage backups, servers, and settings."}
                </p>
                <ConfirmActionDialog
                  title="Remove the app password?"
                  description={
                    hasPasskeys
                      ? "Passkeys will still protect this instance. The password will stop working, and sensitive vault operations will ask for a passkey instead."
                      : "The dashboard and API will be unlocked. Anyone who can reach this URL will be able to manage LazyBackup."
                  }
                  confirmLabel="Remove password"
                  pendingLabel="Removing…"
                  variant="destructive"
                  onConfirm={handleRemovePassword}
                  disabled={!currentPassword}
                >
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    disabled={!currentPassword}
                  >
                    Remove password
                  </Button>
                </ConfirmActionDialog>
                {!currentPassword ? (
                  <p className="text-xs text-muted-foreground">
                    Enter your current password above to enable removal.
                  </p>
                ) : null}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <PasskeySettingsPanel />

      <AuditLogPanel />
    </div>
  )
}
