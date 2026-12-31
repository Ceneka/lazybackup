"use client"

import { format } from "date-fns"
import { DownloadIcon, SearchIcon } from "lucide-react"
import { useState, type FormEvent } from "react"

import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { LoadingButton } from "@/components/ui/loading-button"
import { NativeSelect } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { formatBytesShort } from "@/lib/bro/format"
import {
  useRecoveryActions,
  type RecoveryCandidate,
  type RecoveryS3Connection,
  type RecoverySshConnection,
} from "@/lib/hooks/useRecovery"

function CandidateList({
  candidates,
  busy,
  onDownload,
}: {
  candidates: RecoveryCandidate[] | null
  busy: boolean
  onDownload: (candidate: RecoveryCandidate) => void
}) {
  if (candidates === null) return null
  if (candidates.length === 0) {
    return (
      <Alert variant="warning">
        <AlertDescription>
          No instance backups were found there. Check the folder or prefix, then list again.
        </AlertDescription>
      </Alert>
    )
  }
  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">Newest first. Pick the newest complete archive.</p>
      <ul className="divide-y rounded-md border">
        {candidates.map((candidate) => (
          <li
            key={candidate.objectKey}
            className="flex flex-wrap items-center justify-between gap-2 p-3"
          >
            <div className="min-w-0">
              <p className="truncate font-mono text-xs" title={candidate.objectKey}>
                {candidate.objectKey}
              </p>
              <p className="text-xs text-muted-foreground">
                {candidate.modifiedAt ? format(new Date(candidate.modifiedAt), "PPp") : "Unknown date"}
                {" · "}
                {formatBytesShort(candidate.sizeBytes)}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => onDownload(candidate)}
            >
              <DownloadIcon className="h-3.5 w-3.5" />
              Download
            </Button>
          </li>
        ))}
      </ul>
    </div>
  )
}

function ErrorAlert({ message }: { message: string | null }) {
  if (!message) return null
  return (
    <Alert variant="destructive">
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  )
}

export function S3StoragePanel() {
  const actions = useRecoveryActions()
  const [endpoint, setEndpoint] = useState("")
  const [region, setRegion] = useState("")
  const [bucket, setBucket] = useState("")
  const [accessKeyId, setAccessKeyId] = useState("")
  const [secretAccessKey, setSecretAccessKey] = useState("")
  const [prefix, setPrefix] = useState("")
  const [allowPrivateEndpoint, setAllowPrivateEndpoint] = useState(false)
  const [candidates, setCandidates] = useState<RecoveryCandidate[] | null>(null)
  const [listedConnection, setListedConnection] = useState<RecoveryS3Connection | null>(null)
  const [error, setError] = useState<string | null>(null)

  const connection = (): RecoveryS3Connection => ({
    endpoint: endpoint.trim(),
    region: region.trim() || undefined,
    bucket: bucket.trim(),
    accessKeyId: accessKeyId.trim(),
    secretAccessKey: secretAccessKey.trim(),
    prefix: prefix.trim() || undefined,
    allowPrivateEndpoint,
  })
  const canList =
    endpoint.trim() !== "" &&
    bucket.trim() !== "" &&
    accessKeyId.trim() !== "" &&
    secretAccessKey.trim() !== ""

  const handleList = async (event: FormEvent) => {
    event.preventDefault()
    setError(null)
    setCandidates(null)
    setListedConnection(null)
    const current = connection()
    try {
      const result = await actions.listS3.mutateAsync(current)
      setCandidates(result.candidates)
      setListedConnection(current)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Couldn’t list the S3 storage")
    }
  }

  const handleDownload = async (candidate: RecoveryCandidate) => {
    if (!listedConnection) return
    setError(null)
    try {
      await actions.downloadS3.mutateAsync({
        connection: listedConnection,
        objectKey: candidate.objectKey,
        sizeBytes: candidate.sizeBytes,
      })
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Couldn’t start the download")
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Type the S3 storage details used by your instance backup. They are used for this
        recovery only and are not saved.
      </p>
      <form onSubmit={(event) => void handleList(event)} className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-2 sm:col-span-2">
            <Label htmlFor="recovery-s3-endpoint">Endpoint</Label>
            <Input
              id="recovery-s3-endpoint"
              value={endpoint}
              onChange={(event) => setEndpoint(event.target.value)}
              placeholder="https://s3.example.com or http://192.168.1.20:9000"
              autoComplete="off"
              required
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="recovery-s3-bucket">Bucket</Label>
            <Input
              id="recovery-s3-bucket"
              value={bucket}
              onChange={(event) => setBucket(event.target.value)}
              autoComplete="off"
              required
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="recovery-s3-prefix">Prefix (optional)</Label>
            <Input
              id="recovery-s3-prefix"
              value={prefix}
              onChange={(event) => setPrefix(event.target.value)}
              placeholder="backups/lazybackup"
              autoComplete="off"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="recovery-s3-access-key">Access key</Label>
            <Input
              id="recovery-s3-access-key"
              value={accessKeyId}
              onChange={(event) => setAccessKeyId(event.target.value)}
              autoComplete="off"
              required
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="recovery-s3-secret-key">Secret key</Label>
            <Input
              id="recovery-s3-secret-key"
              type="password"
              value={secretAccessKey}
              onChange={(event) => setSecretAccessKey(event.target.value)}
              autoComplete="off"
              required
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="recovery-s3-region">Region (optional)</Label>
            <Input
              id="recovery-s3-region"
              value={region}
              onChange={(event) => setRegion(event.target.value)}
              placeholder="us-east-1"
              autoComplete="off"
            />
          </div>
        </div>
        <div className="flex items-start justify-between gap-3 rounded-md border p-3">
          <div className="min-w-0">
            <Label htmlFor="recovery-s3-private">This storage is on my local network</Label>
            <p className="mt-1 text-xs text-muted-foreground">
              Tick this for MinIO, a NAS or another server on your LAN or this machine.
            </p>
          </div>
          <Switch
            id="recovery-s3-private"
            checked={allowPrivateEndpoint}
            onCheckedChange={setAllowPrivateEndpoint}
          />
        </div>
        <LoadingButton
          type="submit"
          variant="outline"
          isLoading={actions.listS3.isPending}
          loadingText="Listing…"
          disabled={!canList}
        >
          <SearchIcon className="h-4 w-4" />
          List backups
        </LoadingButton>
      </form>

      <ErrorAlert message={error} />
      <CandidateList
        candidates={candidates}
        busy={actions.downloadS3.isPending}
        onDownload={(candidate) => void handleDownload(candidate)}
      />
    </div>
  )
}

export function SshServerPanel() {
  const actions = useRecoveryActions()
  const [host, setHost] = useState("")
  const [port, setPort] = useState("22")
  const [username, setUsername] = useState("")
  const [authType, setAuthType] = useState<"password" | "key">("password")
  const [password, setPassword] = useState("")
  const [privateKey, setPrivateKey] = useState("")
  const [pathValue, setPathValue] = useState("")
  const [candidates, setCandidates] = useState<RecoveryCandidate[] | null>(null)
  const [listedConnection, setListedConnection] = useState<RecoverySshConnection | null>(null)
  const [error, setError] = useState<string | null>(null)

  const parsedPort = Number(port)
  const portValid = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535
  const connection = (): RecoverySshConnection => ({
    host: host.trim(),
    port: parsedPort,
    username: username.trim(),
    authType,
    password: authType === "password" ? password : undefined,
    privateKey: authType === "key" ? privateKey : undefined,
    path: pathValue.trim(),
  })
  const canList =
    host.trim() !== "" &&
    username.trim() !== "" &&
    pathValue.trim() !== "" &&
    portValid &&
    (authType === "password" ? password !== "" : privateKey.trim() !== "")

  const handleList = async (event: FormEvent) => {
    event.preventDefault()
    setError(null)
    setCandidates(null)
    setListedConnection(null)
    const current = connection()
    try {
      const result = await actions.listSsh.mutateAsync(current)
      setCandidates(result.candidates)
      setListedConnection(current)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Couldn’t list the server files")
    }
  }

  const handleDownload = async (candidate: RecoveryCandidate) => {
    if (!listedConnection) return
    setError(null)
    try {
      await actions.downloadSsh.mutateAsync({
        connection: listedConnection,
        objectKey: candidate.objectKey,
        sizeBytes: candidate.sizeBytes,
      })
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Couldn’t start the download")
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Type the SSH server that holds your instance backup. The connection is used for
        this recovery only and is not saved.
      </p>
      <form onSubmit={(event) => void handleList(event)} className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="recovery-ssh-host">Host</Label>
            <Input
              id="recovery-ssh-host"
              value={host}
              onChange={(event) => setHost(event.target.value)}
              placeholder="192.168.1.20 or backup.example.com"
              autoComplete="off"
              required
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="recovery-ssh-port">Port</Label>
            <Input
              id="recovery-ssh-port"
              type="number"
              min={1}
              max={65535}
              value={port}
              onChange={(event) => setPort(event.target.value)}
              required
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="recovery-ssh-user">User name</Label>
            <Input
              id="recovery-ssh-user"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              autoComplete="off"
              required
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="recovery-ssh-auth">Sign in with</Label>
            <NativeSelect
              id="recovery-ssh-auth"
              value={authType}
              onChange={(event) => setAuthType(event.target.value as "password" | "key")}
            >
              <option value="password">Password</option>
              <option value="key">Private key</option>
            </NativeSelect>
          </div>
          <div className="space-y-2 sm:col-span-2">
            <Label htmlFor="recovery-ssh-path">Folder with the backup</Label>
            <Input
              id="recovery-ssh-path"
              value={pathValue}
              onChange={(event) => setPathValue(event.target.value)}
              placeholder="/backups/lazybackup or ~/backups"
              autoComplete="off"
              required
            />
          </div>
          {authType === "password" ? (
            <div className="space-y-2 sm:col-span-2">
              <Label htmlFor="recovery-ssh-password">Password</Label>
              <Input
                id="recovery-ssh-password"
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete="off"
                required
              />
            </div>
          ) : (
            <div className="space-y-2 sm:col-span-2">
              <Label htmlFor="recovery-ssh-key">Private key</Label>
              <Textarea
                id="recovery-ssh-key"
                rows={4}
                value={privateKey}
                onChange={(event) => setPrivateKey(event.target.value)}
                className="font-mono text-xs"
                placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                autoComplete="off"
                required
              />
              <p className="text-xs text-muted-foreground">
                Paste the full private key text (passphrase-protected keys are not supported).
              </p>
            </div>
          )}
        </div>
        {port.trim() !== "" && !portValid ? (
          <p role="alert" className="text-xs text-destructive">
            Port must be a number between 1 and 65535.
          </p>
        ) : null}
        <LoadingButton
          type="submit"
          variant="outline"
          isLoading={actions.listSsh.isPending}
          loadingText="Listing…"
          disabled={!canList}
        >
          <SearchIcon className="h-4 w-4" />
          List backups
        </LoadingButton>
      </form>

      <ErrorAlert message={error} />
      <CandidateList
        candidates={candidates}
        busy={actions.downloadSsh.isPending}
        onDownload={(candidate) => void handleDownload(candidate)}
      />
    </div>
  )
}
