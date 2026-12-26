import { getStartupState } from "@/lib/startup/state"
import { NextResponse } from "next/server"

export const revalidate = 0

function unhealthy(error: string) {
    return NextResponse.json(
        { status: "unhealthy", error, timestamp: new Date().toISOString() },
        { status: 503 }
    )
}

/**
 * GET /api/health
 * Public health check for Docker / compose. No backup inventory, and no error
 * details either: those are in the server log.
 */
export async function GET() {
    // Pages still load after a failed startup, but no backup runs.
    if (getStartupState().status === "failed") {
        return unhealthy("LazyBackup failed to start. See the server log.")
    }
    try {
        const [{ db }, { sql }] = await Promise.all([
            import("@/lib/db"),
            import("drizzle-orm"),
        ])
        await db.run(sql`SELECT 1`)

        return NextResponse.json({
            status: "healthy",
            timestamp: new Date().toISOString(),
        })
    } catch (error) {
        console.error("Health check failed:", error)
        return unhealthy("The database is not readable. See the server log.")
    }
}
