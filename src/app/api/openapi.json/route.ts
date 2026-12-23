import { buildOpenApiDocument } from '@/lib/api/openapi/build'
import { NextResponse } from 'next/server'

const document = buildOpenApiDocument()

/** GET /api/openapi.json — OpenAPI 3.1 document (session or API token). */
export async function GET() {
  return NextResponse.json(document)
}
