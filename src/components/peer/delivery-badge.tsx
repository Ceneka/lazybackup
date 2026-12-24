"use client"

import { Badge } from "@/components/ui/badge"
import {
  deliveryBadgeCopy,
  type DeliveryState,
} from "@/lib/backup/delivery-state"
import { cn } from "@/lib/utils"

const TONE_VARIANT = {
  success: "success",
  warning: "warning",
  error: "destructive",
} as const

/**
 * Composite delivery badge for Bro Space runs. Waiting is amber (saved here,
 * not yet off-site), stored is green, failed is red with the friend's reason.
 */
export function DeliveryBadge({
  state,
  friendName,
  error,
  className,
}: {
  state: DeliveryState
  friendName: string
  error?: string | null
  className?: string
}) {
  const copy = deliveryBadgeCopy({ state, friendName, error })
  if (!copy) return null

  return (
    <Badge
      variant={TONE_VARIANT[copy.tone]}
      className={cn("max-w-full cursor-help", className)}
      title={copy.title}
    >
      {copy.label}
    </Badge>
  )
}
