import { NextRequest, NextResponse } from 'next/server'
import { and, desc, eq, ilike, or, type SQL } from 'drizzle-orm'
import { authWithCompany } from '@/lib/auth'
import { withTenant } from '@/lib/db'
import { customers, orderDispatches, sales } from '@/lib/db/schema'

export async function GET(request: NextRequest) {
  try {
    const session = await authWithCompany()
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const { searchParams } = new URL(request.url)
    const deliveryStatus = searchParams.get('deliveryStatus')?.trim()
    const codSettled = searchParams.get('codSettled')?.trim()
    const q = searchParams.get('q')?.trim()

    return await withTenant(session.user.tenantId, async (db) => {
      const conditions: SQL[] = [eq(orderDispatches.tenantId, session.user.tenantId)]
      if (deliveryStatus && deliveryStatus !== 'ALL') {
        conditions.push(eq(orderDispatches.deliveryStatus, deliveryStatus as typeof orderDispatches.$inferSelect.deliveryStatus))
      }
      if (codSettled === 'true') conditions.push(eq(orderDispatches.codSettled, true))
      if (codSettled === 'false') conditions.push(eq(orderDispatches.codSettled, false))
      if (q) {
        const p = `%${q}%`
        conditions.push(
          or(
            ilike(orderDispatches.waybillNumber, p),
            ilike(orderDispatches.courierName, p),
            ilike(sales.invoiceNo, p),
            ilike(customers.name, p),
            ilike(customers.phone, p)
          )!
        )
      }

      const rows = await db
        .select({
          id: orderDispatches.id,
          saleId: orderDispatches.saleId,
          invoiceNo: sales.invoiceNo,
          saleTotal: sales.total,
          orderType: sales.orderType,
          customerName: customers.name,
          customerPhone: customers.phone,
          courierName: orderDispatches.courierName,
          waybillNumber: orderDispatches.waybillNumber,
          codAmount: orderDispatches.codAmount,
          deliveryStatus: orderDispatches.deliveryStatus,
          codSettled: orderDispatches.codSettled,
          updatedAt: orderDispatches.updatedAt,
        })
        .from(orderDispatches)
        .leftJoin(sales, eq(orderDispatches.saleId, sales.id))
        .leftJoin(customers, eq(sales.customerId, customers.id))
        .where(and(...conditions))
        .orderBy(desc(orderDispatches.updatedAt))
        .limit(200)

      return NextResponse.json({ data: rows })
    })
  } catch (error) {
    console.error('[GET /api/ride-on/dispatches]', error)
    return NextResponse.json({ error: 'Failed to load COD dispatches' }, { status: 500 })
  }
}
