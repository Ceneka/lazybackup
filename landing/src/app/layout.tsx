import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { GITHUB_URL, OG_IMAGE, SITE_URL } from "@/components/landing/features-data";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: "LazyBackup — From → To backups for your servers",
    template: "%s · LazyBackup",
  },
  description:
    "Self-hosted From→To backups for local, SSH, and S3: paths, Docker volumes, databases—health at a glance, pause/resume, restore tests, selective restore, safer restores, age vault, Bro Space (offsite at a friend's place), MCP.",
  icons: {
    icon: [
      { url: "/favicon.ico" },
      { url: "/logo.svg", type: "image/svg+xml" },
    ],
    apple: "/apple-touch-icon.png",
  },
  openGraph: {
    title: "LazyBackup — From → To backups for your servers",
    description:
      "From→To backups with health at a glance, pause/resume, restore tests, selective restore, safer restores, age vault, Bro Space, passkeys, and MCP—self-hosted.",
    type: "website",
    url: SITE_URL,
    siteName: "LazyBackup",
    locale: "en_US",
    images: [OG_IMAGE],
  },
  twitter: {
    card: "summary_large_image",
    title: "LazyBackup — From → To backups for your servers",
    description:
      "Self-hosted From→To backups with backup health, pause/resume, restore tests, selective restore, age encryption, and MCP.",
    images: [OG_IMAGE.url],
  },
  keywords: [
    "from to backup",
    "server to server backup",
    "ssh docker volume backup",
    "docker volume restore",
    "backup health dashboard",
    "pause backup schedule",
    "restore test backup",
    "browse backup files",
    "selective restore",
    "safe restore",
    "age encryption backup",
    "s3 backup self hosted",
    "backup failure webhook",
    "validate backup",
    "mcp backup",
    "vps backup",
    "self-hosted backup",
    "rsync ssh backup",
  ],
};

const jsonLd = {
  "@context": "https://schema.org",
  "@type": "SoftwareApplication",
  name: "LazyBackup",
  url: SITE_URL,
  sameAs: GITHUB_URL,
  license: "https://opensource.org/licenses/MIT",
  applicationCategory: ["DeveloperApplication", "UtilitiesApplication"],
  operatingSystem: "Linux",
  offers: {
    "@type": "Offer",
    price: "0",
    priceCurrency: "USD",
  },
} as const;

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased`}
      >
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
        />
        {children}
      </body>
    </html>
  );
}
