"use client"

import { SSHKeyBootstrap } from "@/components/ssh-key-bootstrap"
import {
  ConnectionTestResultPanel,
  ServerTransportDetails,
} from "@/components/connections/connection-test-result"
import {
  connectionInputClass,
  FieldError,
  PasswordInput,
} from "@/components/connections/form-controls"
import { PasswordAuthWarning } from "@/components/connections/server-auth"
import { Button } from "@/components/ui/button"
import { NativeSelect } from "@/components/ui/select"
import { textareaClassName } from "@/components/ui/textarea"
import { ApiError, readApiError } from "@/lib/api/client-error"
import { cn } from "@/lib/utils"
import { getSystemKeyPathFromId, isSystemKeyId, useSSHKeys } from "@/lib/hooks/useSSHKeys"
import { useTestNewServerBackupCapabilities } from "@/lib/hooks/useServers"
import { ResourceEditLayout } from "@/components/resource-detail-layout"
import { useQueryClient } from "@tanstack/react-query"
import { KeyIcon, Loader2Icon } from "lucide-react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { useState } from "react"
import { toast } from "sonner"

type SshKeyOption = {
  id: string
  name: string
  privateKeyPath?: string | null
  isSystemKey?: boolean
}

const PORT_ERROR = "Port must be between 1 and 65535"

// The port input keeps its raw text while typing (it may be empty mid-edit);
// returns null until it is a whole number in range.
function parsePort(raw: string): number | null {
  const port = Number(raw)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null
}

export default function NewServerPage() {
  const router = useRouter()
  const queryClient = useQueryClient()
  const [loading, setLoading] = useState(false)
  const [authType, setAuthType] = useState<'password' | 'key'>('key')
  const [formError, setFormError] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [testError, setTestError] = useState<string | null>(null)
  const [testFieldErrors, setTestFieldErrors] = useState<Record<string, string>>({})
  const { keys, allKeys, isLoading: keysLoading } = useSSHKeys(true) // Include system keys
  const {
    testServer,
    isLoading: testingBackup,
    result: testResult,
    resetResult,
  } = useTestNewServerBackupCapabilities()

  const [formData, setFormData] = useState({
    name: '',
    host: '',
    port: '22', // raw input; parsed with parsePort on submit so the field can be cleared while typing
    username: '',
    password: '',
    privateKey: '',
    sshKeyId: '',
    systemKeyPath: '',
  })

  const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
    const { name, value } = e.target
    setFormData(prev => ({
      ...prev,
      [name]: value
    }))
    clearTestState()
  }

  const handleAuthTypeChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    setAuthType(e.target.value as 'password' | 'key')
    clearTestState()
  }

  function clearTestState() {
    resetResult()
    setTestError(null)
    setTestFieldErrors({})
  }

  function handleSshKeySelectChange(e: React.ChangeEvent<HTMLSelectElement>) {
    const raw = e.target.value
    setFormData((prev) => ({
      ...prev,
      privateKey: "",
      sshKeyId: isSystemKeyId(raw) ? "" : raw,
      systemKeyPath: isSystemKeyId(raw) ? getSystemKeyPathFromId(raw) : "",
    }))
    clearTestState()
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const port = parsePort(formData.port)
    if (port === null) {
      setFieldErrors({ port: PORT_ERROR })
      return
    }
    setLoading(true)
    setFormError(null)
    setFieldErrors({})

    try {
      const payload = {
        ...formData,
        port,
        authType,
        // Only include authentication data based on authType and selected key type
        password: authType === 'password' ? formData.password : undefined,
        privateKey: authType === 'key' && !formData.sshKeyId && !formData.systemKeyPath ? formData.privateKey : undefined,
        sshKeyId: authType === 'key' && formData.sshKeyId ? formData.sshKeyId : undefined,
        systemKeyPath: authType === 'key' && formData.systemKeyPath ? formData.systemKeyPath : undefined,
      }

      const response = await fetch('/api/servers', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      })

      if (!response.ok) {
        const { message, fieldErrors } = await readApiError(response)
        setFormError(message)
        setFieldErrors(fieldErrors)
        return
      }

      // Invalidate servers query cache
      queryClient.invalidateQueries({ queryKey: ['servers'] })

      toast.success('Server added successfully')
      router.push('/connections?tab=servers')
    } catch (error) {
      console.error('Error adding server:', error)
      const message = error instanceof Error ? error.message : 'Failed to add server'
      setFormError(message)
      toast.error(message)
    } finally {
      setLoading(false)
    }
  }

  // Add a new function to test backup capabilities
  const handleTestBackupCapabilities = async () => {
    clearTestState()

    const nextErrors: Record<string, string> = {}
    if (!formData.host.trim()) nextErrors.host = "Host is required"
    if (!formData.username.trim()) nextErrors.username = "Username is required"
    const port = parsePort(formData.port)
    if (port === null) {
      nextErrors.port = PORT_ERROR
    }
    if (authType === 'password' && !formData.password.trim()) {
      nextErrors.password = "Password is required to test"
    }
    if (
      authType === 'key' &&
      !formData.sshKeyId &&
      !formData.systemKeyPath &&
      !formData.privateKey.trim()
    ) {
      nextErrors.privateKey = "Select or paste an SSH key to test"
    }

    if (Object.keys(nextErrors).length > 0) {
      setTestFieldErrors(nextErrors)
      setTestError("Fix the highlighted fields to test the connection.")
      return
    }

    try {
      // Prepare server data from form
      const serverData = {
        ...formData,
        port: Number(formData.port),
        authType,
        // Only include authentication data based on authType and selected key type
        password: authType === 'password' ? formData.password : undefined,
        privateKey: authType === 'key' && !formData.sshKeyId && !formData.systemKeyPath ? formData.privateKey : undefined,
        sshKeyId: authType === 'key' && formData.sshKeyId ? formData.sshKeyId : undefined,
        systemKeyPath: authType === 'key' && formData.systemKeyPath ? formData.systemKeyPath : undefined,
      }

      // Run the test — the hook keeps the inline result (success or failure).
      await testServer(serverData)
    } catch (error) {
      if (error instanceof ApiError) setTestFieldErrors(error.fieldErrors)
    }
  }

  const errorFor = (name: string) =>
    testFieldErrors[name] ?? fieldErrors[name]

  return (
    <ResourceEditLayout
      backHref="/connections?tab=servers"
      backLabel="Back to servers"
      title="Add server"
    >
            <form onSubmit={handleSubmit} className="space-y-6">
              <div className="space-y-4">
                <div>
                  <label htmlFor="name" className="mb-1.5 block text-sm font-medium">
                    Server Name
                  </label>
                  <input
                    id="name"
                    name="name"
                    type="text"
                    required
                    value={formData.name}
                    onChange={handleChange}
                    className={connectionInputClass}
                    placeholder="My Server"
                    aria-invalid={fieldErrors.name ? true : undefined}
                    aria-describedby={fieldErrors.name ? "server-name-error" : undefined}
                  />
                  <FieldError id="server-name-error" message={fieldErrors.name} />
                </div>

                {/* Host + Port share a row; Port gets a compact column. */}
                <div className="grid grid-cols-[minmax(0,1fr)_5.5rem] gap-3 sm:grid-cols-[minmax(0,1fr)_8rem] sm:gap-4">
                <div>
                  <label htmlFor="host" className="mb-1.5 block text-sm font-medium">
                    Host
                  </label>
                  <input
                    id="host"
                    name="host"
                    type="text"
                    required
                    value={formData.host}
                    onChange={handleChange}
                    className={connectionInputClass}
                    placeholder="example.com or 192.168.1.1"
                    aria-invalid={errorFor("host") ? true : undefined}
                    aria-describedby={errorFor("host") ? "server-host-error" : undefined}
                  />
                  <FieldError id="server-host-error" message={errorFor("host")} />
                </div>

                <div>
                  <label htmlFor="port" className="mb-1.5 block text-sm font-medium">
                    Port
                  </label>
                  <input
                    id="port"
                    name="port"
                    type="number"
                    required
                    value={formData.port}
                    onChange={handleChange}
                    className={connectionInputClass}
                    placeholder="22"
                    min="1"
                    max="65535"
                    aria-invalid={errorFor("port") ? true : undefined}
                    aria-describedby={errorFor("port") ? "server-port-error" : undefined}
                  />
                  <FieldError id="server-port-error" message={errorFor("port")} />
                </div>
                </div>

                <div>
                  <label htmlFor="username" className="mb-1.5 block text-sm font-medium">
                    Username
                  </label>
                  <input
                    id="username"
                    name="username"
                    type="text"
                    required
                    value={formData.username}
                    onChange={handleChange}
                    className={connectionInputClass}
                    placeholder="root"
                    aria-invalid={errorFor("username") ? true : undefined}
                    aria-describedby={errorFor("username") ? "server-username-error" : undefined}
                  />
                  <FieldError id="server-username-error" message={errorFor("username")} />
                </div>

                <SSHKeyBootstrap
                  provisional
                  selectedKeyId={
                    authType === "key" ? formData.sshKeyId || undefined : undefined
                  }
                  suggestedName={formData.name || formData.host}
                  onKeyGenerated={(key) => {
                    setAuthType("key")
                    setFormData((prev) => ({
                      ...prev,
                      privateKey: "",
                      systemKeyPath: "",
                      sshKeyId: key.id,
                    }))
                    clearTestState()
                  }}
                  onKeyDiscarded={(id) =>
                    setFormData((prev) =>
                      prev.sshKeyId === id ? { ...prev, sshKeyId: "" } : prev
                    )
                  }
                />

                <div>
                  <label htmlFor="authType" className="mb-1.5 block text-sm font-medium">
                    Authentication Type
                  </label>
                  <NativeSelect
                    id="authType"
                    name="authType"
                    value={authType}
                    onChange={handleAuthTypeChange}
                  >
                    <option value="key">SSH Key</option>
                    <option value="password">Password</option>
                  </NativeSelect>
                </div>

                {authType === 'password' ? (
                  <div>
                    <label htmlFor="password" className="mb-1.5 block text-sm font-medium">
                      Password
                    </label>
                    <PasswordInput
                      id="password"
                      name="password"
                      required={authType === 'password'}
                      value={formData.password}
                      onChange={handleChange}
                      placeholder="Enter password"
                      autoComplete="new-password"
                      aria-invalid={errorFor("password") ? true : undefined}
                      aria-describedby={errorFor("password") ? "server-password-error" : undefined}
                    />
                    <FieldError id="server-password-error" message={errorFor("password")} />
                    <p className="mt-1.5 text-xs text-muted-foreground">
                      Password can test a connection, but backups need an SSH key — use Create key above.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-4">
                    <div>
                      <label htmlFor="sshKeyId" className="mb-1.5 block text-sm font-medium">
                        Select SSH Key
                      </label>
                      <div className="flex items-center gap-2">
                        <NativeSelect
                          id="sshKeyId"
                          name="sshKeyId"
                          value={
                            formData.sshKeyId ||
                            (formData.systemKeyPath ? `system:${formData.systemKeyPath}` : "")
                          }
                          onChange={handleSshKeySelectChange}
                        >
                          <option value="">-- Enter key manually or select below --</option>
                          {keysLoading ? (
                            <option disabled>Loading keys...</option>
                          ) : allKeys.length === 0 ? (
                            <option disabled>No SSH keys available</option>
                          ) : (
                            <>
                              {keys.length > 0 && (
                                <optgroup label="Database Keys">
                                  {keys.map((key: SshKeyOption) => (
                                    <option key={key.id} value={key.id}>
                                      [DB] {key.name} {key.privateKeyPath ? `(${key.privateKeyPath})` : ''}
                                    </option>
                                  ))}
                                </optgroup>
                              )}

                              {allKeys.filter(k => k.isSystemKey).length > 0 && (
                                <optgroup label="System Keys">
                                  {allKeys.filter(k => k.isSystemKey).map((key: SshKeyOption) => (
                                    <option key={key.id} value={key.id}>
                                      [System] {key.name} ({key.privateKeyPath})
                                    </option>
                                  ))}
                                </optgroup>
                              )}
                            </>
                          )}
                        </NativeSelect>
                        <Button asChild variant="outline" className="shrink-0">
                          <Link href="/settings?tab=ssh-keys">
                            <KeyIcon />
                            Manage
                          </Link>
                        </Button>
                      </div>

                      {formData.systemKeyPath && (
                        <p className="mt-1.5 text-xs text-muted-foreground">
                          Using system key: {formData.systemKeyPath}
                        </p>
                      )}

                      {!keysLoading && allKeys.length === 0 && (
                        <p className="mt-1.5 text-xs text-muted-foreground">
                          No SSH keys found. Create one above, add keys in Settings, or paste a private key below.
                        </p>
                      )}
                    </div>

                    {!formData.sshKeyId && !formData.systemKeyPath && (
                      <div>
                        <label htmlFor="privateKey" className="mb-1.5 block text-sm font-medium">
                          Private Key
                        </label>
                        <textarea
                          id="privateKey"
                          name="privateKey"
                          required={authType === 'key' && !formData.sshKeyId && !formData.systemKeyPath}
                          value={formData.privateKey}
                          onChange={handleChange}
                          className={cn(textareaClassName, "min-h-[120px] font-mono text-xs md:text-xs")}
                          placeholder="Paste your private key here"
                          aria-invalid={errorFor("privateKey") ? true : undefined}
                          aria-describedby={errorFor("privateKey") ? "server-private-key-error" : undefined}
                        />
                        <FieldError id="server-private-key-error" message={errorFor("privateKey")} />
                      </div>
                    )}
                  </div>
                )}
              </div>

              {formError ? (
                <p className="text-sm text-destructive" role="alert">
                  {formError}
                </p>
              ) : null}

              {/* Test connection after the form fields, before the submit button */}
              <div className="space-y-2">
                <div className="flex gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={testingBackup || loading}
                    onClick={handleTestBackupCapabilities}
                  >
                    {testingBackup ? (
                      <>
                        <Loader2Icon className="animate-spin" />
                        Testing…
                      </>
                    ) : (
                      <>Test connection</>
                    )}
                  </Button>
                </div>

                {testError ? (
                  <p className="text-sm text-destructive" role="alert">
                    {testError}
                  </p>
                ) : null}

                {testResult ? (
                  <ConnectionTestResultPanel
                    result={testResult}
                    showMessage={!testResult.success}
                    details={
                      testResult.success ? (
                        <ServerTransportDetails result={testResult} />
                      ) : null
                    }
                    warning={
                      authType === "password" ? (
                        <PasswordAuthWarning />
                      ) : null
                    }
                  />
                ) : null}
              </div>

              <div className="flex justify-end gap-2 border-t pt-4 max-sm:*:flex-1">
                <Button type="button" variant="outline" onClick={() => router.push('/connections?tab=servers')}>
                  Cancel
                </Button>
                <Button type="submit" disabled={loading}>
                  {loading ? (
                    <>
                      <Loader2Icon className="animate-spin" />
                      Adding...
                    </>
                  ) : (
                    'Add server'
                  )}
                </Button>
              </div>
            </form>
    </ResourceEditLayout>
  )
}
