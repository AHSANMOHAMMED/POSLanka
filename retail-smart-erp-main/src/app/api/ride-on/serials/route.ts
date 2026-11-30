import { NextRequest, NextResponse } from 'next/server'
import { and, desc, eq, ilike, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { authWithCompany } from '@/lib/auth'
import { withTenant } from '@/lib/db'
import { items, productSerials, warehouses } from '@/lib/db/schema'
import { validateBody } from '@/lib/validation/helpers'

const createSerialsSchema = z.object({
  productId: z.string().uuid(),
  branchId: z.string().uuid(),
  variantId: z.string().uuid().optional().nullable(),
  serialNumbers: z.array(z.string().trim().min(1).max(255)).min(1).max(500),
})

export async function GET(request: NextRequest) {
  try {
    const session = await authWithCompany()
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const { searchParams } = new URL(request.url)
    const productId = searchParams.get('productId')
    const branchId = searchParams.get('branchId')
    const status = searchParams.get('status')
    const q = searchParams.get('q')?.trim()

    return await withTenant(session.user.tenantId, async (db) => {
      const conditions: SQL[] = [eq(productSerials.tenantId, session.user.tenantId)]
      if (productId) conditions.push(eq(productSerials.productId, productId))
      if (branchId) conditions.push(eq(productSerials.branchId, branchId))
      if (status) conditions.push(eq(productSerials.status, status as typeof productSerials.$inferSelect.status))
      if (q) conditions.push(ilike(productSerials.serialNumber, `%${q}%`))

      const rows = await db
        .select({
          id: productSerials.id,
          productId: productSerials.productId,
          productName: items.name,
          branchId: productSerials.branchId,
          branchName: warehouses.name,
          variantId: productSerials.variantId,
          serialNumber: productSerials.serialNumber,
          status: productSerials.status,
          saleItemId: productSerials.saleItemId,
          warrantyExpiresAt: productSerials.warrantyExpiresAt,
          createdAt: productSerials.createdAt,
        })
        .from(productSerials)
        .leftJoin(items, eq(productSerials.productId, items.id))
        .leftJoin(warehouses, eq(productSerials.branchId, warehouses.id))
        .where(and(...conditions))
        .orderBy(desc(productSerials.createdAt))
        .limit(200)

      return NextResponse.json({ data: rows })
    })
  } catch (error) {
    console.error('[GET /api/ride-on/serials]', error)
    return NextResponse.json({ error: 'Failed to load serial numbers' }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await authWithCompany()
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const parsed = await validateBody(request, createSerialsSchema)
    if (!parsed.success) return parsed.response

    const uniqueSerials = Array.from(new Set(parsed.data.serialNumbers.map((s) => s.trim()).filter(Boolean)))
    if (uniqueSerials.length === 0) {
      return NextResponse.json({ error: 'Provide at least one serial number' }, { status: 400 })
    }

    return await withTenant(session.user.tenantId, async (db) => {
      const inserted = await db
        .insert(productSerials)
        .values(
          uniqueSerials.map((serialNumber) => ({
            tenantId: session.user.tenantId,
            productId: parsed.data.productId,
            branchId: parsed.data.branchId,
            variantId: parsed.data.variantId ?? null,
            serialNumber,
            status: 'IN_STOCK' as const,
          }))
        )
        .onConflictDoNothing()
        .returning()

      return NextResponse.json({
        createdCount: inserted.length,
        data: inserted,
      }, { status: 201 })
    })
  } catch (error) {
    console.error('[POST /api/ride-on/serials]', error)
    return NextResponse.json({ error: 'Failed to add serial numbers' }, { status: 500 })
  }
}
