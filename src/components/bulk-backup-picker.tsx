"use client"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { inputClassName } from "@/components/ui/input"
import type { BulkDerivedTarget } from "@/lib/backup/bulk"
import { useMemo, useState } from "react"

type BulkItemChecklistProps = {
  items: string[]
  selected: string[]
  onChange: (next: string[]) => void
  coveredBy?: (item: string) => string | null
  noteFor?: (item: string) => string | null
  idPrefix: string
  loading?: boolean
  emptyMessage?: string
}

/** Checkbox list with filter, select-all and "without a backup" helpers. */
export function BulkItemChecklist({
  items,
  selected,
  onChange,
  coveredBy,
  noteFor,
  idPrefix,
  loading = false,
  emptyMessage = "No items found",
}: BulkItemChecklistProps) {
  const [filter, setFilter] = useState("")
  const query = filter.trim().toLowerCase()
  const visible = useMemo(
    () =>
      query
        ? items.filter((item) => item.toLowerCase().includes(query))
        : items,
    [items, query]
  )
  const selectedSet = useMemo(() => new Set(selected), [selected])

  function toggle(item: string, checked: boolean) {
    if (checked) {
      if (!selectedSet.has(item)) onChange([...selected, item])
    } else {
      onChange(selected.filter((value) => value !== item))
    }
  }

  function selectAllVisible() {
    const next = [...selected]
    for (const item of visible) {
      if (!next.includes(item)) next.push(item)
    }
    onChange(next)
  }

  function selectWithoutBackup() {
    if (!coveredBy) return
    const next = [...selected]
    for (const item of visible) {
      if (!coveredBy(item) && !next.includes(item)) next.push(item)
    }
    onChange(next)
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="search"
          className={`${inputClassName} h-8 max-w-xs text-sm`}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          placeholder="Filter"
          aria-label="Filter list"
          disabled={loading || items.length === 0}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 px-2 text-xs"
          disabled={loading || visible.length === 0}
          onClick={selectAllVisible}
        >
          Select all
        </Button>
        {coveredBy ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2 text-xs"
            disabled={loading || visible.length === 0}
            onClick={selectWithoutBackup}
          >
            Select the ones without a backup
          </Button>
        ) : null}
        {selected.length > 0 ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => onChange([])}
          >
            Clear
          </Button>
        ) : null}
        <span className="ml-auto text-xs text-muted-foreground">
          {selected.length} selected
        </span>
      </div>
      {loading ? (
        <p className="text-xs text-muted-foreground">Loading…</p>
      ) : items.length === 0 ? (
        <p className="text-xs text-muted-foreground">{emptyMessage}</p>
      ) : visible.length === 0 ? (
        <p className="text-xs text-muted-foreground">No matches</p>
      ) : (
        <ul className="max-h-64 space-y-1 overflow-y-auto rounded-md border p-2">
          {visible.map((item) => {
            const cover = coveredBy?.(item) ?? null
            const note = noteFor?.(item) ?? null
            const id = `${idPrefix}-${item}`
            return (
              <li key={item} className="flex flex-wrap items-center gap-2">
                <label
                  htmlFor={id}
                  className="flex min-w-0 flex-1 items-center gap-2 text-sm"
                >
                  <input
                    id={id}
                    type="checkbox"
                    className="size-4 shrink-0 accent-primary"
                    checked={selectedSet.has(item)}
                    onChange={(event) => toggle(item, event.target.checked)}
                  />
                  <span className="break-all">{item}</span>
                  {note ? (
                    <span className="text-xs text-muted-foreground">({note})</span>
                  ) : null}
                </label>
                {cover ? (
                  <Badge variant="muted" className="shrink-0">
                    Backed up by {cover}
                  </Badge>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

/** Preview of the names and destinations a bulk save will create. */
export function BulkTargetPreview({
  targets,
  destinationMissing = false,
}: {
  targets: BulkDerivedTarget[]
  destinationMissing?: boolean
}) {
  if (targets.length === 0) return null
  return (
    <div className="rounded-md border bg-muted/20 p-2.5 text-sm">
      <p className="font-medium">
        Will create {targets.length} backup{targets.length === 1 ? "" : "s"}
      </p>
      {destinationMissing ? (
        <p className="mt-1 text-xs text-muted-foreground">
          Enter a destination path to see where each backup goes.
        </p>
      ) : (
        <ul className="mt-1 max-h-40 space-y-1 overflow-y-auto">
          {targets.map((target) => (
            <li
              key={`${target.itemName}-${target.destinationPath}`}
              className="flex flex-wrap items-baseline gap-x-2"
            >
              <span className="break-all">{target.name}</span>
              <code className="break-all text-xs text-muted-foreground">
                {target.destinationPath}
              </code>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
