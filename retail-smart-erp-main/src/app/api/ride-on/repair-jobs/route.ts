import { NextRequest, NextResponse } from 'next/server'
import { and, desc, eq, ilike, or, sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { authWithCompany } from '@/lib/auth'
import { withTenant } from '@/lib/db'
import { customers, items, repairJobs, users, warehouses } from '@/lib/db/schema'
import { validateBody } from '@/lib/validation/helpers'

const createRepairJobSchema = z.object({
  branchId: z.string().uuid().optional(),
  customerId: z.string().uuid().optional().nullable(),
  productId: z.string().uuid().optional().nullable(),
  serialNumber: z.string().trim().max(255).optional().nullable(),
  vehicleDescription: z.string().trim().min(2).max(255),
  issueReported: z.string().trim().min(2).max(2000),
  technicianId: z.string().uuid().optional().nullable(),
  estimatedCost: z.coerce.number().min(0).default(0),
  notes: z.string().trim().max(2000).optional().nullable(),
})

export async function GET(request: NextRequest) {
  try {
    const session = await authWithCompany()
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const { searchParams } = new URL(request.url)
    const status = searchParams.get('status')?.trim()
    const q = searchParams.get('q')?.trim()

    return await withTenant(session.user.tenantId, async (db) => {
      const conditions: SQL[] = [eq(repairJobs.tenantId, session.user.tenantId)]
      if (status && status !== 'ALL') {
        conditions.push(eq(repairJobs.status, status as typeof repairJobs.$inferSelect.status))
      }
      if (q) {
        const p = `%${q}%`
        conditions.push(
          or(
            ilike(repairJobs.jobNumber, p),
            ilike(repairJobs.vehicleDescription, p),
            ilike(repairJobs.serialNumber, p),
            ilike(customers.name, p),
            ilike(customers.phone, p)
          )!
        )
      }

      const rows = await db
        .select({
          id: repairJobs.id,
          branchId: repairJobs.branchId,
          branchName: warehouses.name,
          jobNumber: repairJobs.jobNumber,
          customerId: repairJobs.customerId,
          customerName: customers.name,
          customerPhone: customers.phone,
          productId: repairJobs.productId,
          productName: items.name,
          serialNumber: repairJobs.serialNumber,
          vehicleDescription: repairJobs.vehicleDescription,
          issueReported: repairJobs.issueReported,
          technicianId: repairJobs.technicianId,
          technicianName: users.fullName,
          estimatedCost: repairJobs.estimatedCost,
          finalCost: repairJobs.finalCost,
          status: repairJobs.status,
          notes: repairJobs.notes,
          saleId: repairJobs.saleId,
          createdAt: repairJobs.createdAt,
          completedAt: repairJobs.completedAt,
        })
        .from(repairJobs)
        .leftJoin(warehouses, eq(repairJobs.branchId, warehouses.id))
        .leftJoin(customers, eq(repairJobs.customerId, customers.id))
        .leftJoin(items, eq(repairJobs.productId, items.id))
        .leftJoin(users, eq(repairJobs.technicianId, users.id))
        .where(and(...conditions))
        .orderBy(desc(repairJobs.createdAt))
        .limit(200)

      return NextResponse.json({ data: rows })
    })
  } catch (error) {
    console.error('[GET /api/ride-on/repair-jobs]', error)
    return NextResponse.json({ error: 'Failed to load repair jobs' }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await authWithCompany()
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const parsed = await validateBody(request, createRepairJobSchema)
    if (!parsed.success) return parsed.response

    return await withTenant(session.user.tenantId, async (db) => {
      let branchId = parsed.data.branchId
      if (!branchId) {
        const defaultWh = await db.query.warehouses.findFirst({
          where: eq(warehouses.tenantId, session.user.tenantId),
          columns: { id: true },
        })
        if (!defaultWh) return NextResponse.json({ error: 'No branch/warehouse configured' }, { status: 400 })
        branchId = defaultWh.id
      }

      const [{ count }] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(repairJobs)
        .where(eq(repairJobs.tenantId, session.user.tenantId))
      const jobNumber = `RJ-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${String((count ?? 0) + 1).padStart(4, '0')}`

      const [created] = await db
        .insert(repairJobs)
        .values({
          tenantId: session.user.tenantId,
          branchId,
          jobNumber,
          customerId: parsed.data.customerId ?? null,
          productId: parsed.data.productId ?? null,
          serialNumber: parsed.data.serialNumber ?? null,
          vehicleDescription: parsed.data.vehicleDescription,
          issueReported: parsed.data.issueReported,
          technicianId: parsed.data.technicianId ?? null,
          estimatedCost: String(parsed.data.estimatedCost ?? 0),
          status: 'RECEIVED',
          notes: parsed.data.notes ?? null,
        })
        .returning()

      return NextResponse.json({ data: created }, { status: 201 })
    })
  } catch (error) {
    console.error('[POST /api/ride-on/repair-jobs]', error)
    return NextResponse.json({ error: 'Failed to create repair job' }, { status: 500 })
  }
}
