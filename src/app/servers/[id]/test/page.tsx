"use client"

import {
  ConnectionTestResultPanel,
  ServerTransportDetails,
} from "@/components/connections/connection-test-result"
import { PasswordAuthWarning } from "@/components/connections/server-auth"
import { ResourcePageHeader } from "@/components/resource-detail-layout"
import { Button } from "@/components/ui/button"
import { DataState } from "@/components/ui/data-state"
import { LoadingButton } from "@/components/ui/loading-button"
import { QueryState } from "@/components/ui/query-state"
import {
  useServer,
  useTestServer,
  type ServerTestResult,
} from "@/lib/hooks/useServers"
import { Loader2Icon, ServerIcon } from "lucide-react"
import Link from "next/link"
import { useParams, useRouter } from "next/navigation"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"

type TestOutcome = ServerTestResult & {
  testedAt?: number
  testedLabel?: string
}

export default function TestConnectionPage() {
  const router = useRouter()
  const params = useParams()
  const serverId = params.id as string
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<TestOutcome | null>(null)
  const autoRan = useRef(false)

  const query = useServer(serverId)
  const testQuery = useTestServer(serverId)

  useEffect(() => {
    if (query.error?.message === "Server not found") {
      toast.error("Server not found")
      router.push("/connections?tab=servers")
    }
  }, [query.error, router])

  const runServerTest = async () => {
    if (!query.data) return
    const testedLabel = `Saved server · ${query.data.username}@${query.data.host}:${query.data.port}`
    setTesting(true)
    setTestResult(null)

    try {
      const { data, isError, error } = await testQuery.refetch()

      if (isError || !data) {
        throw error instanceof Error ? error : new Error("Failed to test server")
      }

      setTestResult({ ...data, testedAt: Date.now(), testedLabel })
    } catch (error) {
      setTestResult({
        success: false,
        rsyncAvailable: false,
        scpAvailable: false,
        dockerAvailable: false,
        message: error instanceof Error ? error.message : "Failed to test server",
        testedAt: Date.now(),
        testedLabel,
      })
    } finally {
      setTesting(false)
    }
  }

  useEffect(() => {
    if (query.isSuccess && query.data && !autoRan.current) {
      autoRan.current = true
      void runServerTest()
    }
    // Auto-run once per server; retries use the panel/button.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query.isSuccess, query.data])

  return (
    <QueryState
      query={query}
      dataLabel="server"
      errorIcon={<ServerIcon className="h-12 w-12 text-destructive" />}
      emptyIcon={<ServerIcon className="size-8 text-muted-foreground" />}
      emptyMessage="Server not found"
      isDataEmpty={(data) => !data}
    >
      {query.data && (
        <div className="space-y-6">
          <ResourcePageHeader
            backHref={`/servers/${serverId}`}
            backLabel="Back to server"
            title={`Test server: ${query.data.name}`}
            description={
              <span className="[overflow-wrap:anywhere]">
                {query.data.username}@{query.data.host}:{query.data.port}
              </span>
            }
          />

          <div className="rounded-lg border bg-card p-4 text-card-foreground shadow-xs sm:p-5">
            <h2 className="mb-3 text-base font-semibold">Connection and backup tools</h2>

            <DataState
              isLoading={testing && !testResult}
              loadingComponent={
                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2Icon className="size-4 animate-spin" />
                  <span>Testing connection and tools...</span>
                </div>
              }
            >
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
                    query.data.authType === "password" ? (
                      <PasswordAuthWarning
                        editHref={`/servers/${serverId}/edit`}
                      />
                    ) : null
                  }
                />
              ) : null}
            </DataState>

            <div className="mt-4 flex flex-wrap gap-2">
              <LoadingButton
                onClick={runServerTest}
                isLoading={testing}
                loadingText="Testing..."
              >
                Test again
              </LoadingButton>

              <Button asChild variant="outline">
                <Link href={`/servers/${serverId}`}>Back to server</Link>
              </Button>
            </div>
          </div>
        </div>
      )}
    </QueryState>
  )
}
