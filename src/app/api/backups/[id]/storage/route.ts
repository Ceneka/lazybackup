import { db } from "@/lib/db"
import { backupConfigs } from "@/lib/db/schema"
import { getCachedBackupDestinationSummary } from "@/lib/backup/storage-stats"
import { eq } from "drizzle-orm"
import { NextRequest, NextResponse } from "next/server"

export const revalidate = 0

/**
 * GET /api/backups/:id/storage
 * Summarize files currently stored at this backup's destination. Cached per
 * backup (5 min stale-while-revalidate); `?refresh=1` re-measures once the
 * entry is at least 60 s old.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params

  try {
    if (process.env.NEXT_RUNTIME && process.env.NEXT_RUNTIME !== "nodejs") {
      return NextResponse.json(
        { error: "Storage summary is only available in the Node.js runtime" },
        { status: 503 }
      )
    }

    const config = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, id),
      with: {
        destinationServer: true,
        destinationS3Profile: true,
        destinationPeer: true,
      },
    })

    if (!config) {
      return NextResponse.json(
        { error: "Backup configuration not found" },
        { status: 404 }
      )
    }

    const refresh = request.nextUrl.searchParams.get("refresh") === "1"
    const summary = await getCachedBackupDestinationSummary(
      {
        configId: config.id,
        destinationPath: config.destinationPath,
        destinationKind: config.destinationKind,
        destinationServerId: config.destinationServerId,
        destinationS3ProfileId: config.destinationS3ProfileId,
        destinationPeerId: config.destinationPeerId,
        destinationServer: config.destinationServer,
        destinationS3Profile: config.destinationS3Profile,
        destinationPeer: config.destinationPeer,
        destinationServerName: config.destinationServer?.name ?? null,
        destinationS3ProfileName: config.destinationS3Profile?.name ?? null,
        enableVersioning: config.enableVersioning,
        versionsToKeep: config.versionsToKeep,
        enableDedup: config.enableDedup,
      },
      { refresh }
    )

    return NextResponse.json(summary)
  } catch (error) {
    console.error("Failed to summarize backup destination:", error)
    return NextResponse.json(
      { error: "Failed to summarize backup destination" },
      { status: 500 }
    )
  }
}
