import { NextRequest, NextResponse } from 'next/server'
import { and, desc, eq, ilike, or, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { authWithCompany } from '@/lib/auth'
import { withTenant } from '@/lib/db'
import { customers, items, productSerials, sales, warranties } from '@/lib/db/schema'
import { validateBody } from '@/lib/validation/helpers'

const updateWarrantySchema = z.object({
  id: z.string().uuid(),
  status: z.enum(['ACTIVE', 'EXPIRED', 'VOID']),
})

export async function GET(request: NextRequest) {
  try {
    const session = await authWithCompany()
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const { searchParams } = new URL(request.url)
    const q = searchParams.get('q')?.trim()
    const status = searchParams.get('status')?.trim()

    return await withTenant(session.user.tenantId, async (db) => {
      const conditions: SQL[] = [eq(warranties.tenantId, session.user.tenantId)]
      if (status) {
        conditions.push(eq(warranties.status, status as typeof warranties.$inferSelect.status))
      }
      if (q) {
        const pattern = `%${q}%`
        conditions.push(
          or(
            ilike(warranties.warrantyCode, pattern),
            ilike(customers.phone, pattern),
            ilike(customers.name, pattern),
            ilike(sales.invoiceNo, pattern),
            ilike(productSerials.serialNumber, pattern)
          )!
        )
      }

      const rows = await db
        .select({
          id: warranties.id,
          warrantyCode: warranties.warrantyCode,
          warrantyPeriodMonths: warranties.warrantyPeriodMonths,
          warrantyType: warranties.warrantyType,
          startDate: warranties.startDate,
          endDate: warranties.endDate,
          status: warranties.status,
          createdAt: warranties.createdAt,
          saleId: warranties.saleId,
          invoiceNo: sales.invoiceNo,
          customerId: warranties.customerId,
          customerName: customers.name,
          customerPhone: customers.phone,
          serialNumber: productSerials.serialNumber,
          productName: items.name,
        })
        .from(warranties)
        .leftJoin(sales, eq(warranties.saleId, sales.id))
        .leftJoin(customers, eq(warranties.customerId, customers.id))
        .leftJoin(productSerials, eq(warranties.productSerialId, productSerials.id))
        .leftJoin(items, eq(productSerials.productId, items.id))
        .where(and(...conditions))
        .orderBy(desc(warranties.createdAt))
        .limit(100)

      return NextResponse.json({ data: rows })
    })
  } catch (error) {
    console.error('[GET /api/ride-on/warranties]', error)
    return NextResponse.json({ error: 'Failed to search warranties' }, { status: 500 })
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const session = await authWithCompany()
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const parsed = await validateBody(request, updateWarrantySchema)
    if (!parsed.success) return parsed.response

    return await withTenant(session.user.tenantId, async (db) => {
      const [updated] = await db
        .update(warranties)
        .set({ status: parsed.data.status })
        .where(and(eq(warranties.id, parsed.data.id), eq(warranties.tenantId, session.user.tenantId)))
        .returning()

      if (!updated) return NextResponse.json({ error: 'Warranty not found' }, { status: 404 })
      return NextResponse.json({ data: updated })
    })
  } catch (error) {
    console.error('[PATCH /api/ride-on/warranties]', error)
    return NextResponse.json({ error: 'Failed to update warranty' }, { status: 500 })
  }
}
