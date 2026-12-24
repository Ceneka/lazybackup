"use client"

import { Button } from "@/components/ui/button"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet"
import { useAuth } from "@/lib/hooks/useAuth"
import { cn } from "@/lib/utils"
import { Logo } from "@/components/logo"
import { ModeToggle } from "@/components/mode-toggle"
import {
  NavigationPendingSpinner,
  NavigationProgressBar,
} from "@/components/navigation-pending"
import {
  CableIcon,
  FolderIcon,
  HistoryIcon,
  HomeIcon,
  Loader2Icon,
  LogOutIcon,
  MenuIcon,
  SettingsIcon,
  ShieldIcon,
} from "lucide-react"
import Link, { useLinkStatus } from "next/link"
import { usePathname } from "next/navigation"
import { useEffect, useState } from "react"

const navItems: Array<{
  name: string
  href: string
  icon: typeof HomeIcon
  matchPrefixes?: string[]
}> = [
  {
    name: "Dashboard",
    href: "/",
    icon: HomeIcon,
  },
  {
    name: "Connections",
    href: "/connections",
    icon: CableIcon,
    matchPrefixes: ["/connections", "/servers", "/s3-profiles", "/git-repos"],
  },
  {
    name: "Backups",
    href: "/backups",
    icon: FolderIcon,
  },
  {
    name: "History",
    href: "/history",
    icon: HistoryIcon,
  },
  {
    name: "Status",
    href: "/status",
    icon: ShieldIcon,
  },
  {
    name: "Settings",
    href: "/settings",
    icon: SettingsIcon,
  },
]

function isActivePath(pathname: string, href: string, matchPrefixes?: string[]) {
  if (matchPrefixes?.length) {
    return matchPrefixes.some(
      (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
    )
  }
  if (href === "/") return pathname === "/"
  return pathname === href || pathname.startsWith(`${href}/`)
}

function MobileNavPendingIcon() {
  const { pending } = useLinkStatus()
  if (!pending) return null
  return <Loader2Icon className="ml-auto h-4 w-4 shrink-0 animate-spin" aria-hidden />
}

export function Navbar() {
  const pathname = usePathname()
  const [open, setOpen] = useState(false)
  const auth = useAuth()
  const showLogout = Boolean(auth.data?.authEnabled)

  useEffect(() => {
    setOpen(false)
  }, [pathname])

  return (
    <header className="sticky top-0 z-[100] w-full border-b bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60">
      <NavigationProgressBar />
      <div className="container mx-auto flex h-14 items-center justify-between px-4">
        <div className="flex items-center">
          <Link href="/" className="flex items-center">
            <Logo withWordmark className="gap-2" />
          </Link>
        </div>

        {/* Desktop Navigation */}
        <div className="hidden items-center gap-2 md:flex">
          <nav aria-label="Main" className="flex items-center gap-3 lg:gap-6">
            {navItems.map((item) => {
              const active = isActivePath(pathname, item.href, item.matchPrefixes)
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  aria-label={item.name}
                  aria-current={active ? "page" : undefined}
                  // Labels only fit from lg; the tooltip keeps icon-only
                  // tablet links understandable (and hover-discoverable).
                  title={item.name}
                  className={cn(
                    "relative flex h-14 items-center gap-2 rounded-sm text-sm font-medium transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                    active ? "text-foreground" : "text-foreground/60"
                  )}
                >
                  <item.icon className="h-4 w-4" aria-hidden />
                  <span className="hidden lg:inline">{item.name}</span>
                  <span
                    aria-hidden
                    className={cn(
                      "absolute inset-x-0 bottom-0 h-0.5 rounded-full bg-primary transition-opacity",
                      active ? "opacity-100" : "opacity-0"
                    )}
                  />
                </Link>
              )
            })}
          </nav>
          <ModeToggle />
          {showLogout && (
            <Button
              variant="ghost"
              size="sm"
              className="text-foreground/60 hover:text-foreground"
              aria-label="Logout"
              onClick={() => auth.logout.mutate()}
              disabled={auth.logout.isPending}
            >
              <LogOutIcon className="h-4 w-4" />
              <span className="hidden lg:inline">Logout</span>
            </Button>
          )}
        </div>

        {/* Mobile Navigation */}
        <div className="flex items-center gap-2 md:hidden">
          <NavigationPendingSpinner />
          <ModeToggle />
          {/* modal={false}: avoid Radix body pointer-events lock (cleanup can stick and freeze the whole app) */}
          <Sheet modal={false} open={open} onOpenChange={setOpen}>
            <SheetTrigger asChild>
              <Button variant="outline" size="icon" className="h-9 w-9">
                <MenuIcon className="h-4 w-4" />
                <span className="sr-only">Toggle menu</span>
              </Button>
            </SheetTrigger>
            <SheetContent
              side="right"
              showOverlay={false}
              // Radix skips links and would focus Logout first.
              onOpenAutoFocus={(event) => {
                event.preventDefault()
                if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus()
              }}
              className="flex outline-none w-[min(100vw-2rem,20rem)] flex-col gap-0 border-l p-0 sm:max-w-sm"
            >
              <SheetHeader className="h-14 justify-center gap-0 border-b px-5 py-0 text-left">
                <SheetTitle className="text-base">
                  <Logo withWordmark className="gap-2 [&_svg]:h-6 [&_svg]:w-6" />
                </SheetTitle>
                <SheetDescription className="sr-only">
                  Main navigation
                </SheetDescription>
              </SheetHeader>

              <nav className="flex flex-1 flex-col gap-1 overflow-y-auto px-3 py-4">
                {navItems.map((item) => {
                  const active = isActivePath(pathname, item.href, item.matchPrefixes)
                  return (
                    <Link
                      key={item.href}
                      href={item.href}
                      onClick={() => {
                        if (active) setOpen(false)
                      }}
                      className={cn(
                        "flex items-center gap-3 rounded-md px-3 py-2.5 text-sm font-medium transition-colors",
                        active
                          ? "bg-accent text-accent-foreground"
                          : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                      )}
                      aria-current={active ? "page" : undefined}
                    >
                      <item.icon className="h-4 w-4 shrink-0" />
                      {item.name}
                      <MobileNavPendingIcon />
                    </Link>
                  )
                })}
              </nav>

              {showLogout && (
                <div className="border-t px-3 py-3">
                  <button
                    type="button"
                    className="flex w-full items-center gap-3 rounded-md px-3 py-2.5 text-left text-sm font-medium text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
                    onClick={() => {
                      setOpen(false)
                      auth.logout.mutate()
                    }}
                    disabled={auth.logout.isPending}
                  >
                    <LogOutIcon className="h-4 w-4 shrink-0" />
                    Logout
                  </button>
                </div>
              )}
            </SheetContent>
          </Sheet>
        </div>
      </div>
    </header>
  )
}
