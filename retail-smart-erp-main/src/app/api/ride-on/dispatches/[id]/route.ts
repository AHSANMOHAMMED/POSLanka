import { NextRequest, NextResponse } from 'next/server'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { authWithCompany } from '@/lib/auth'
import { withTenant } from '@/lib/db'
import { orderDispatches } from '@/lib/db/schema'
import { validateBody } from '@/lib/validation/helpers'

const updateDispatchSchema = z.object({
  courierName: z.string().trim().max(120).nullable().optional(),
  waybillNumber: z.string().trim().max(120).nullable().optional(),
  deliveryStatus: z.enum(['PENDING_DISPATCH', 'IN_TRANSIT', 'DELIVERED', 'RETURNED_RTO']).optional(),
  codSettled: z.boolean().optional(),
})

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await authWithCompany()
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    const { id } = await params

    const parsed = await validateBody(request, updateDispatchSchema)
    if (!parsed.success) return parsed.response

    return await withTenant(session.user.tenantId, async (db) => {
      const patch: Partial<typeof orderDispatches.$inferInsert> = { updatedAt: new Date() }
      if (parsed.data.courierName !== undefined) patch.courierName = parsed.data.courierName
      if (parsed.data.waybillNumber !== undefined) patch.waybillNumber = parsed.data.waybillNumber
      if (parsed.data.deliveryStatus !== undefined) patch.deliveryStatus = parsed.data.deliveryStatus
      if (parsed.data.codSettled !== undefined) patch.codSettled = parsed.data.codSettled

      const [updated] = await db
        .update(orderDispatches)
        .set(patch)
        .where(and(eq(orderDispatches.id, id), eq(orderDispatches.tenantId, session.user.tenantId)))
        .returning()

      if (!updated) return NextResponse.json({ error: 'Dispatch record not found' }, { status: 404 })
      return NextResponse.json({ data: updated })
    })
  } catch (error) {
    console.error('[PATCH /api/ride-on/dispatches/[id]]', error)
    return NextResponse.json({ error: 'Failed to update dispatch' }, { status: 500 })
  }
}
