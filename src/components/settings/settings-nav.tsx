"use client"

import { Badge, type BadgeProps } from "@/components/ui/badge"
import { useAppVersion } from "@/lib/hooks/useAppVersion"
import { useAuth } from "@/lib/hooks/useAuth"
import { cn } from "@/lib/utils"
import {
  BellIcon,
  BotIcon,
  ChevronRightIcon,
  DatabaseIcon,
  InfoIcon,
  KeyIcon,
  LockIcon,
  SettingsIcon,
  ShieldIcon,
  UsersIcon,
  type LucideIcon,
} from "lucide-react"
import Link from "next/link"

export const SETTINGS_SECTION_IDS = [
  "general",
  "notifications",
  "maintenance",
  "security",
  "encryption",
  "ssh-keys",
  "api",
  "bro",
  "about",
] as const

export type SettingsSectionId = (typeof SETTINGS_SECTION_IDS)[number]

export type SettingsGroupId = "instance" | "security" | "integrations" | "about"

export type SettingsSectionMeta = {
  id: SettingsSectionId
  label: string
  /** One-line summary used in the mobile index and the section header. */
  description: string
  group: SettingsGroupId
  icon: LucideIcon
}

export const SETTINGS_SECTIONS: readonly SettingsSectionMeta[] = [
  {
    id: "general",
    label: "General",
    description: "Timezone, run queue, and startup catch-up.",
    group: "instance",
    icon: SettingsIcon,
  },
  {
    id: "notifications",
    label: "Notifications",
    description: "Webhooks, email channels and success pings.",
    group: "instance",
    icon: BellIcon,
  },
  {
    id: "maintenance",
    label: "Data & maintenance",
    description: "History cleanup and configuration export.",
    group: "instance",
    icon: DatabaseIcon,
  },
  {
    id: "security",
    label: "Sign-in & access",
    description: "App password, passkeys, and audit log.",
    group: "security",
    icon: LockIcon,
  },
  {
    id: "encryption",
    label: "Encryption",
    description: "Age vault, encryption keys, and recovery recipients.",
    group: "security",
    icon: ShieldIcon,
  },
  {
    id: "ssh-keys",
    label: "SSH keys",
    description: "Stored keys, host keys, and SSH defaults.",
    group: "security",
    icon: KeyIcon,
  },
  {
    id: "api",
    label: "API & MCP",
    description: "API tokens and MCP access for agents.",
    group: "integrations",
    icon: BotIcon,
  },
  {
    id: "bro",
    label: "Bro Space",
    description: "Peer storage, invites, and connection.",
    group: "integrations",
    icon: UsersIcon,
  },
  {
    id: "about",
    label: "About & updates",
    description: "Version, updates, advisories, and project links.",
    group: "about",
    icon: InfoIcon,
  },
]

export const SETTINGS_SECTION_MAP = Object.fromEntries(
  SETTINGS_SECTIONS.map((section) => [section.id, section])
) as Record<SettingsSectionId, SettingsSectionMeta>

export const SETTINGS_GROUPS: ReadonlyArray<{
  id: SettingsGroupId
  label: string
  sections: readonly SettingsSectionId[]
}> = [
  {
    id: "instance",
    label: "Instance",
    sections: ["general", "notifications", "maintenance"],
  },
  {
    id: "security",
    label: "Security",
    sections: ["security", "encryption", "ssh-keys"],
  },
  {
    id: "integrations",
    label: "Integrations",
    sections: ["api", "bro"],
  },
  {
    id: "about",
    label: "About",
    sections: ["about"],
  },
]

/** Pre-rework tab aliases kept so old links keep working. */
export const LEGACY_SETTINGS_TABS: Record<string, SettingsSectionId> = {
  mcp: "api",
}

/** Anchors from the old single-column General tab and the section that owns them. */
export const SETTINGS_HASH_SECTIONS: Record<string, SettingsSectionId> = {
  "app-password": "security",
  passkeys: "security",
  "failure-webhook": "notifications",
  "success-ping": "notifications",
  "more-channels": "notifications",
  "alert-links": "notifications",
  maintenance: "maintenance",
  "config-export": "maintenance",
}

export function isSettingsSectionId(
  value: string | null | undefined
): value is SettingsSectionId {
  return (
    typeof value === "string" &&
    (SETTINGS_SECTION_IDS as readonly string[]).includes(value)
  )
}

/** Normalize `?tab=` including legacy aliases; null when absent/invalid. */
export function normalizeSettingsTab(
  value: string | null | undefined
): SettingsSectionId | null {
  if (!value) return null
  if (isSettingsSectionId(value)) return value
  return LEGACY_SETTINGS_TABS[value] ?? null
}

export function settingsSectionForHash(
  hash: string | null | undefined
): SettingsSectionId | null {
  if (!hash) return null
  return SETTINGS_HASH_SECTIONS[hash.replace(/^#/, "")] ?? null
}

export type SettingsSectionBadge = {
  label: string
  variant: NonNullable<BadgeProps["variant"]>
}

export function useSettingsBadges(): Partial<
  Record<SettingsSectionId, SettingsSectionBadge>
> {
  const auth = useAuth()
  const version = useAppVersion()
  const badges: Partial<Record<SettingsSectionId, SettingsSectionBadge>> = {}

  if (auth.data && !auth.data.authEnabled) {
    badges.security = { label: "Open", variant: "warning" }
  }
  const advisories = version.data?.advisories ?? []
  if (advisories.length > 0) {
    badges.about = { label: "Security", variant: "destructive" }
  } else if (version.data?.updateAvailable && version.data.status === "ok") {
    badges.about = { label: "Update", variant: "info" }
  }

  return badges
}

type NavProps = {
  active: SettingsSectionId
  badges: Partial<Record<SettingsSectionId, SettingsSectionBadge>>
}

/** Desktop sticky sidebar grouped by area. Hidden below md. */
export function SettingsNav({ active, badges }: NavProps) {
  return (
    <aside className="hidden md:block">
      <nav aria-label="Settings sections" className="sticky top-20 space-y-5">
        {SETTINGS_GROUPS.map((group) => (
          <div key={group.id} className="space-y-1">
            <p className="px-3 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              {group.label}
            </p>
            <ul className="space-y-0.5">
              {group.sections.map((id) => {
                const section = SETTINGS_SECTION_MAP[id]
                const Icon = section.icon
                const isActive = id === active
                const badge = badges[id]
                return (
                  <li key={id}>
                    <Link
                      href={`/settings?tab=${id}`}
                      scroll={false}
                      aria-current={isActive ? "page" : undefined}
                      className={cn(
                        "flex items-center gap-2.5 rounded-md px-3 py-2 text-sm transition-colors",
                        isActive
                          ? "bg-accent font-medium text-accent-foreground"
                          : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                      )}
                    >
                      <Icon className="h-4 w-4 shrink-0" aria-hidden />
                      <span className="min-w-0 flex-1 truncate">
                        {section.label}
                      </span>
                      {badge ? (
                        <Badge
                          variant={badge.variant}
                          className="shrink-0 px-1.5 py-0 text-[10px]"
                        >
                          {badge.label}
                        </Badge>
                      ) : null}
                    </Link>
                  </li>
                )
              })}
            </ul>
          </div>
        ))}
      </nav>
    </aside>
  )
}

/** Mobile index shown at /settings without ?tab. Hidden on md+ (which defaults to General). */
export function SettingsIndex({
  badges,
}: {
  badges: Partial<Record<SettingsSectionId, SettingsSectionBadge>>
}) {
  return (
    <div className="space-y-6 md:hidden">
      {SETTINGS_GROUPS.map((group) => (
        <div key={group.id} className="space-y-2">
          <p className="px-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {group.label}
          </p>
          <div className="divide-y overflow-hidden rounded-lg border bg-card shadow-xs">
            {group.sections.map((id) => {
              const section = SETTINGS_SECTION_MAP[id]
              const Icon = section.icon
              const badge = badges[id]
              return (
                <Link
                  key={id}
                  href={`/settings?tab=${id}`}
                  className="flex min-h-16 items-center gap-3 px-3 py-3 transition-colors hover:bg-accent/50 active:bg-accent"
                >
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                    <Icon className="h-5 w-5" aria-hidden />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">
                        {section.label}
                      </span>
                      {badge ? (
                        <Badge
                          variant={badge.variant}
                          className="shrink-0 px-1.5 py-0 text-[10px]"
                        >
                          {badge.label}
                        </Badge>
                      ) : null}
                    </span>
                    <span className="mt-0.5 block text-xs text-muted-foreground">
                      {section.description}
                    </span>
                  </span>
                  <ChevronRightIcon
                    className="h-4 w-4 shrink-0 text-muted-foreground"
                    aria-hidden
                  />
                </Link>
              )
            })}
          </div>
        </div>
      ))}
    </div>
  )
}
