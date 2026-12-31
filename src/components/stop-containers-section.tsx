"use client"

import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { databaseVolumeHint } from "@/lib/docker/database-image"
import type { VolumeContainerInfo } from "@/lib/hooks/useServers"

const checkClass = "mt-0.5 size-4 shrink-0 accent-primary"

export type StopContainersSectionProps = {
  sourceType: "path" | "docker_volume"
  stopContainers: string[]
  stopVolumeContainers: boolean
  onStopContainersChange: (next: string[]) => void
  onStopVolumeContainersChange: (next: boolean) => void
  /** The running containers are only listed once the user asks for them. */
  showContainers: boolean
  onShowContainers: () => void
  containers: string[]
  containersLoading?: boolean
  containersError?: string | null
  volumeContainers: VolumeContainerInfo[]
  volumeContainersLoading?: boolean
  volumeContainersError?: string | null
  volumeName: string
}

/** "Stop containers during the backup" form section (path + docker volume). */
export function StopContainersSection({
  sourceType,
  stopContainers,
  stopVolumeContainers,
  onStopContainersChange,
  onStopVolumeContainersChange,
  showContainers,
  onShowContainers,
  containers,
  containersLoading,
  containersError,
  volumeContainers,
  volumeContainersLoading,
  volumeContainersError,
  volumeName,
}: StopContainersSectionProps) {
  if (sourceType === "docker_volume") {
    const names = volumeContainers.map((container) => container.name)
    const hints = volumeContainers
      .filter((container) => container.databaseEngine)
      .map((container) =>
        databaseVolumeHint(container.name, container.databaseEngine!)
      )
    return (
      <div className="space-y-4 border-t pt-6" id="stop-containers">
        <h3 className="text-base font-semibold">Stop containers during the backup</h3>
        <div className="flex items-start">
          <input
            id="stopVolumeContainers"
            type="checkbox"
            className={checkClass}
            checked={stopVolumeContainers}
            onChange={(e) => onStopVolumeContainersChange(e.target.checked)}
          />
          <label
            htmlFor="stopVolumeContainers"
            className="ml-2.5 block min-w-0 text-sm font-medium"
          >
            Stop the containers that use this volume
            <span className="block mt-0.5 text-xs font-normal text-muted-foreground">
              The app is offline while the volume is copied, and starts again when
              the copy finishes, even if the backup fails or is cancelled.
            </span>
          </label>
        </div>
        <p className="text-xs text-muted-foreground">
          {volumeContainersLoading ? (
            "Looking for containers using this volume…"
          ) : volumeContainersError ? (
            <span className="break-words">
              Could not list containers using this volume: {volumeContainersError}
            </span>
          ) : names.length > 0 ? (
            <>
              Current containers using <code>{volumeName}</code>: {names.join(", ")}
            </>
          ) : (
            <>
              No running containers use <code>{volumeName || "this volume"}</code> right now.
            </>
          )}
        </p>
        {hints.length > 0 && (
          <Alert variant="warning">
            <AlertDescription>
              {hints.map((hint, index) => (
                <p key={index}>{hint}</p>
              ))}
            </AlertDescription>
          </Alert>
        )}
      </div>
    )
  }

  const options = Array.from(new Set([...containers, ...stopContainers]))
  const toggle = (name: string, checked: boolean) => {
    onStopContainersChange(
      checked
        ? Array.from(new Set([...stopContainers, name]))
        : stopContainers.filter((value) => value !== name)
    )
  }

  return (
    <div className="space-y-4 border-t pt-6" id="stop-containers">
      <div>
        <h3 className="text-base font-semibold">Stop containers during the backup</h3>
        <p className="mt-0.5 text-sm text-muted-foreground">
          The app is offline while its folder is copied, and starts again when the
          copy finishes, even if the backup fails or is cancelled.
        </p>
      </div>
      {!showContainers ? (
        <Button type="button" variant="outline" size="sm" onClick={onShowContainers}>
          Choose containers
        </Button>
      ) : containersLoading ? (
        <p className="text-xs text-muted-foreground">Looking for running containers…</p>
      ) : containersError ? (
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">
            Could not list running containers. You can skip this if you do not use Docker here.
          </summary>
          <p className="mt-1 break-words">{containersError}</p>
        </details>
      ) : options.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          No running containers found on this host.
        </p>
      ) : null}
      {options.length > 0 && (
        <div className="max-h-64 space-y-2 overflow-y-auto">
          {options.map((name) => (
            <div key={name} className="flex items-start">
              <input
                id={`stop-container-${name}`}
                type="checkbox"
                className={checkClass}
                checked={stopContainers.includes(name)}
                onChange={(e) => toggle(name, e.target.checked)}
              />
              <label
                htmlFor={`stop-container-${name}`}
                className="ml-2.5 block min-w-0 break-all text-sm font-medium"
              >
                <code>{name}</code>
                {!containers.includes(name) && (
                  <span className="ml-2 text-xs font-normal text-muted-foreground">
                    not running now
                  </span>
                )}
              </label>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
