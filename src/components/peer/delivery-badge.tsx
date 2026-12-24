"use client"

import { Badge } from "@/components/ui/badge"
import {
  deliveryBadgeCopy,
  type DeliveryState,
} from "@/lib/backup/delivery-state"
import { cn } from "@/lib/utils"
import { CheckCircle2Icon, ClockIcon, XCircleIcon } from "lucide-react"

const TONE_VARIANT = {
  success: "success",
  warning: "warning",
  error: "destructive",
} as const

const TONE_ICON = {
  success: CheckCircle2Icon,
  warning: ClockIcon,
  error: XCircleIcon,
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
  const Icon = TONE_ICON[copy.tone]

  return (
    <Badge
      variant={TONE_VARIANT[copy.tone]}
      className={cn("max-w-full cursor-help gap-1", className)}
      title={copy.title}
    >
      <Icon className="h-3 w-3" aria-hidden />
      <span className="min-w-0 truncate">{copy.label}</span>
    </Badge>
  )
}
