import { NextRequest, NextResponse } from 'next/server'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { authWithCompany } from '@/lib/auth'
import { withTenant } from '@/lib/db'
import { items, repairJobParts, repairJobs } from '@/lib/db/schema'
import { validateBody } from '@/lib/validation/helpers'
import { applyStockChange } from '@/lib/inventory/apply-stock-change'

const updateJobSchema = z.object({
  status: z.enum(['RECEIVED', 'DIAGNOSING', 'WAITING_FOR_PARTS', 'REPAIRING', 'READY_FOR_PICKUP', 'DELIVERED']).optional(),
  technicianId: z.string().uuid().nullable().optional(),
  estimatedCost: z.coerce.number().min(0).optional(),
  finalCost: z.coerce.number().min(0).nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
  serialNumber: z.string().trim().max(255).nullable().optional(),
})

const addPartSchema = z.object({
  sparePartProductId: z.string().uuid(),
  quantity: z.coerce.number().positive(),
  unitPrice: z.coerce.number().min(0).optional(),
})

export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await authWithCompany()
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    const { id } = await params

    return await withTenant(session.user.tenantId, async (db) => {
      const job = await db.query.repairJobs.findFirst({
        where: and(eq(repairJobs.id, id), eq(repairJobs.tenantId, session.user.tenantId)),
      })
      if (!job) return NextResponse.json({ error: 'Repair job not found' }, { status: 404 })

      const parts = await db
        .select({
          id: repairJobParts.id,
          sparePartProductId: repairJobParts.sparePartProductId,
          partName: items.name,
          quantity: repairJobParts.quantity,
          unitPrice: repairJobParts.unitPrice,
          createdAt: repairJobParts.createdAt,
        })
        .from(repairJobParts)
        .leftJoin(items, eq(repairJobParts.sparePartProductId, items.id))
        .where(and(eq(repairJobParts.repairJobId, id), eq(repairJobParts.tenantId, session.user.tenantId)))

      return NextResponse.json({ data: { ...job, parts } })
    })
  } catch (error) {
    console.error('[GET /api/ride-on/repair-jobs/[id]]', error)
    return NextResponse.json({ error: 'Failed to load repair job' }, { status: 500 })
  }
}

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await authWithCompany()
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    const { id } = await params

    const parsed = await validateBody(request, updateJobSchema)
    if (!parsed.success) return parsed.response

    return await withTenant(session.user.tenantId, async (db) => {
      const patch: Partial<typeof repairJobs.$inferInsert> = {}
      if (parsed.data.status !== undefined) {
        patch.status = parsed.data.status
        if (parsed.data.status === 'READY_FOR_PICKUP' || parsed.data.status === 'DELIVERED') {
          patch.completedAt = new Date()
        }
      }
      if (parsed.data.technicianId !== undefined) patch.technicianId = parsed.data.technicianId
      if (parsed.data.estimatedCost !== undefined) patch.estimatedCost = String(parsed.data.estimatedCost)
      if (parsed.data.finalCost !== undefined) patch.finalCost = parsed.data.finalCost === null ? null : String(parsed.data.finalCost)
      if (parsed.data.notes !== undefined) patch.notes = parsed.data.notes
      if (parsed.data.serialNumber !== undefined) patch.serialNumber = parsed.data.serialNumber

      const [updated] = await db
        .update(repairJobs)
        .set(patch)
        .where(and(eq(repairJobs.id, id), eq(repairJobs.tenantId, session.user.tenantId)))
        .returning()

      if (!updated) return NextResponse.json({ error: 'Repair job not found' }, { status: 404 })
      return NextResponse.json({ data: updated })
    })
  } catch (error) {
    console.error('[PATCH /api/ride-on/repair-jobs/[id]]', error)
    return NextResponse.json({ error: 'Failed to update repair job' }, { status: 500 })
  }
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await authWithCompany()
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    const { id } = await params

    const parsed = await validateBody(request, addPartSchema)
    if (!parsed.success) return parsed.response

    return await withTenant(session.user.tenantId, async (db) => {
      const job = await db.query.repairJobs.findFirst({
        where: and(eq(repairJobs.id, id), eq(repairJobs.tenantId, session.user.tenantId)),
      })
      if (!job) return NextResponse.json({ error: 'Repair job not found' }, { status: 404 })

      const part = await db.query.items.findFirst({
        where: and(eq(items.id, parsed.data.sparePartProductId), eq(items.tenantId, session.user.tenantId)),
        columns: { id: true, name: true, sellingPrice: true },
      })
      if (!part) return NextResponse.json({ error: 'Spare part not found' }, { status: 404 })

      const unitPrice = parsed.data.unitPrice ?? Number(part.sellingPrice ?? 0)

      const inserted = await db.transaction(async (tx) => {
        const [partRow] = await tx
          .insert(repairJobParts)
          .values({
            tenantId: session.user.tenantId,
            repairJobId: job.id,
            sparePartProductId: part.id,
            quantity: String(parsed.data.quantity),
            unitPrice: String(unitPrice),
          })
          .returning()

        // Deduct spare part from branch warehouse stock via applyStockChange
        await applyStockChange(tx, {
          tenantId: session.user.tenantId,
          warehouseId: job.branchId,
          itemId: part.id,
          mode: 'delta',
          qty: -parsed.data.quantity,
          type: 'out',
          referenceType: 'repair_job',
          referenceId: job.id,
          notes: `Spare part assigned to ${job.jobNumber}`,
          userId: session.user.id,
          source: 'repair_job',
          idempotencyKey: `repair_job_part:${partRow.id}`,
        })

        return partRow
      })

      return NextResponse.json({ data: { ...inserted, partName: part.name } }, { status: 201 })
    })
  } catch (error) {
    console.error('[POST /api/ride-on/repair-jobs/[id]]', error)
    return NextResponse.json({ error: 'Failed to assign spare part' }, { status: 500 })
  }
}
