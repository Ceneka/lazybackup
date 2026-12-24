"use client"

import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { Suspense, useEffect, useState, type ComponentType } from "react"
import { ArrowLeftIcon } from "lucide-react"
import { BroSpaceSettingsPanel } from "@/components/bro-space-settings-panel"
import { EncryptionSettingsPanel } from "@/components/encryption-settings-panel"
import { McpSettingsPanel } from "@/components/mcp-settings-panel"
import { PageHeader, PageLayout } from "@/components/page-layout"
import { SecretRevealProvider } from "@/components/settings/secret-reveal"
import {
  SETTINGS_SECTION_MAP,
  SettingsIndex,
  SettingsNav,
  normalizeSettingsTab,
  settingsSectionForHash,
  useSettingsBadges,
  type SettingsSectionId,
} from "@/components/settings/settings-nav"
import { AboutSection } from "@/components/settings/sections/about-section"
import { GeneralSection } from "@/components/settings/sections/general-section"
import { MaintenanceSection } from "@/components/settings/sections/maintenance-section"
import { NotificationsSection } from "@/components/settings/sections/notifications-section"
import { SecuritySection } from "@/components/settings/sections/security-section"
import { SshKeysSection } from "@/components/settings/sections/ssh-keys-section"
import { cn } from "@/lib/utils"

const SECTION_COMPONENTS: Record<SettingsSectionId, ComponentType> = {
  general: GeneralSection,
  notifications: NotificationsSection,
  maintenance: MaintenanceSection,
  security: SecuritySection,
  encryption: EncryptionSettingsPanel,
  "ssh-keys": SshKeysSection,
  api: McpSettingsPanel,
  bro: BroSpaceSettingsPanel,
  about: AboutSection,
}

function SettingsPageInner() {
  const searchParams = useSearchParams()
  const router = useRouter()
  const tabParam = searchParams.get("tab")
  const normalizedTab = normalizeSettingsTab(tabParam)
  const [hashTab, setHashTab] = useState<SettingsSectionId | null>(null)

  // Deep-link compatibility: legacy anchors lived in the old General tab.
  // The hash only exists on the client, so resolve it after mount and rewrite
  // the URL to the section that owns the anchor while keeping the hash.
  useEffect(() => {
    const syncFromHash = () => {
      const hash = window.location.hash.replace(/^#/, "")
      const fromHash = settingsSectionForHash(hash)
      setHashTab(fromHash)
      const desired = fromHash ?? normalizedTab
      if (desired && tabParam !== desired) {
        router.replace(`/settings?tab=${desired}${hash ? `#${hash}` : ""}`, {
          scroll: false,
        })
      }
    }
    syncFromHash()
    window.addEventListener("hashchange", syncFromHash)
    return () => window.removeEventListener("hashchange", syncFromHash)
  }, [tabParam, normalizedTab, router])

  const activeSection = hashTab ?? normalizedTab
  const effectiveSection: SettingsSectionId = activeSection ?? "general"
  const showIndex = activeSection === null
  const sectionMeta = SETTINGS_SECTION_MAP[effectiveSection]
  const badges = useSettingsBadges()
  const SectionComponent = SECTION_COMPONENTS[effectiveSection]

  // Scroll to an anchor after the section is rendered.
  useEffect(() => {
    const scrollToHash = () => {
      const hash = window.location.hash.replace(/^#/, "")
      if (!hash) return
      document.getElementById(hash)?.scrollIntoView({
        behavior: "smooth",
        block: "start",
      })
    }
    const timer = window.setTimeout(scrollToHash, 60)
    window.addEventListener("hashchange", scrollToHash)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener("hashchange", scrollToHash)
    }
  }, [effectiveSection])

  return (
    <PageLayout>
      {/* Phones show one title: the section's own once a section is open. */}
      <PageHeader
        title="Settings"
        className={showIndex ? undefined : "max-md:sr-only"}
      />

      <SecretRevealProvider>
        <div className="md:grid md:grid-cols-[220px_minmax(0,1fr)] md:items-start md:gap-8">
          <SettingsNav active={effectiveSection} badges={badges} />

          <div className="min-w-0">
            {showIndex ? <SettingsIndex badges={badges} /> : null}

            <div
              className={cn(
                "min-w-0 max-w-3xl",
                showIndex && "hidden md:block"
              )}
            >
              {!showIndex ? (
                <Link
                  href="/settings"
                  className="-mt-2 mb-2 inline-flex items-center gap-1.5 py-2 text-sm font-medium text-muted-foreground hover:text-foreground md:hidden"
                >
                  <ArrowLeftIcon className="h-4 w-4" aria-hidden />
                  Settings
                </Link>
              ) : null}

              <div className="mb-6 space-y-1">
                <h2 className="text-2xl font-bold tracking-tight md:text-xl md:font-semibold">
                  {sectionMeta.label}
                </h2>
                <p className="text-sm text-muted-foreground">
                  {sectionMeta.description}
                </p>
              </div>

              <SectionComponent />
            </div>
          </div>
        </div>
      </SecretRevealProvider>
    </PageLayout>
  )
}

export default function SettingsPage() {
  return (
    <Suspense
      fallback={
        <PageLayout>
          <PageHeader title="Settings" />
          <div className="flex justify-center py-12 text-muted-foreground">
            Loading…
          </div>
        </PageLayout>
      }
    >
      <SettingsPageInner />
    </Suspense>
  )
}
