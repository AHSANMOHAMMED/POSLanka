import { NextRequest, NextResponse } from 'next/server'
import { authWithCompany } from '@/lib/auth'
import { requirePermission, requireModule } from '@/lib/auth/roles'
import { canViewCostPrices, redactItemCost } from '@/lib/auth/field-access'
import { withTenant, withTenantTransaction } from '@/lib/db'
import { items, warehouseStock, warehouses, itemCostHistory, users } from '@/lib/db/schema'
import { eq, and, sql, ne, inArray } from 'drizzle-orm'
import { logAndBroadcast } from '@/lib/websocket/broadcast'
import { checkPriceChangeAnomalies } from '@/lib/ai/anomaly-detector'
import { logError } from '@/lib/ai/error-logger'
import { validateBody, validateParams } from '@/lib/validation/helpers'
import { updateItemSchema } from '@/lib/validation/schemas/items'
import { idParamSchema } from '@/lib/validation/schemas/common'
import { DuplicateError, toApiError } from '@/lib/db/errors'
import { recordItemChange } from '@/lib/inventory/item-audit'
import { bumpItemCodeSequence } from '@/lib/inventory/item-codes'
import { moveToRecycleBin } from '@/lib/recycle-bin'
import { getTenantFeatureFlags } from '@/lib/features/check'
import { isFeatureEnabled } from '@/lib/features/flags'

class StaleItemError extends Error {
  constructor(public readonly currentVersion: number) {
    super('STALE_ITEM')
  }
}

// GET single item
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await authWithCompany()
    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    // Module Access: refused when the owner switched this module off for the caller's role
    const moduleError = requireModule(session, ['stock', 'selling'])
    if (moduleError) return moduleError

    const paramsParsed = validateParams(await params, idParamSchema)
    if (!paramsParsed.success) return paramsParsed.response
    const { id } = paramsParsed.data

    // Execute with RLS tenant context
    return await withTenant(session.user.tenantId, async (db) => {
      const item = await db.query.items.findFirst({
        where: eq(items.id, id),
        with: {
          category: true,
          supplier: true,
        },
      })

      if (!item) {
        return NextResponse.json({ error: 'Item not found' }, { status: 404 })
      }

      // Get aggregated stock from all warehouses (RLS scopes the query)
      const [stockData] = await db
        .select({
          totalStock: sql<string>`COALESCE(SUM(CAST(${warehouseStock.currentStock} AS DECIMAL)), 0)`,
          maxMinStock: sql<string>`COALESCE(MAX(CAST(${warehouseStock.minStock} AS DECIMAL)), 0)`,
        })
        .from(warehouseStock)
        .where(eq(warehouseStock.itemId, id))

      const userIds = [item.createdBy, item.updatedBy].filter((v): v is string => !!v)
      const userRows = userIds.length > 0
        ? await db.select({ id: users.id, name: users.fullName }).from(users).where(inArray(users.id, userIds))
        : []
      const userById = new Map(userRows.map((u) => [u.id, u]))

      const body = {
        ...item,
        createdBy: item.createdBy ? (userById.get(item.createdBy) ?? { id: item.createdBy, name: null }) : null,
        updatedBy: item.updatedBy ? (userById.get(item.updatedBy) ?? { id: item.updatedBy, name: null }) : null,
        currentStock: stockData?.totalStock || '0',
        minStock: stockData?.maxMinStock || '0',
      }
      // H4: no cost prices / supplier details for POS-only roles
      if (!canViewCostPrices(session)) {
        return NextResponse.json({
          ...redactItemCost(body),
          supplier: item.supplier ? { id: item.supplier.id, name: item.supplier.name } : null,
        })
      }
      return NextResponse.json(body)
    })
  } catch (error) {
    logError('api/items/[id]', error)
    return NextResponse.json({ error: 'Failed to fetch item' }, { status: 500 })
  }
}

// PUT update item
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await authWithCompany()
    const permError = requirePermission(session, 'manageItems')
    if (permError) return permError

    const paramsParsed = validateParams(await params, idParamSchema)
    if (!paramsParsed.success) return paramsParsed.response
    const { id } = paramsParsed.data
    const parsed = await validateBody(request, updateItemSchema)
    if (!parsed.success) return parsed.response
    const {
      name, itemCode, sku, barcode, categoryId, costPrice, sellingPrice, unit, isActive, trackStock, trackBatches, trackSerialNumbers, expectedUpdatedAt, expectedVersion,
      // Auto parts fields
      oemPartNumber, alternatePartNumbers, brand, condition, binLocation,
      supplierId, supplierPartNumber, leadTimeDays, weight, dimensions, warrantyMonths, specs, imageUrl, supersededBy,
      // Restaurant fields
      preparationTime, allergens, calories, isVegetarian, isVegan, isGlutenFree, spiceLevel, availableFrom, availableTo,
      // Supermarket fields
      pluCode, shelfLifeDays, storageTemp, expiryDate,
      // Pharmacy fields
      genericName, strength, dosageForm, drugSchedule,
      // Print studio pricing
      pricingMode, areaUnit, minChargeArea,
      // Gift card
      isGiftCard,
      // Tax template
      taxTemplateId,
      // H5 product type
      productType,
    } = parsed.data

    const tenantId = session!.user.tenantId
    const userId = session!.user.id

    // Capture old prices for anomaly detection
    let oldSellingPrice = 0
    let oldCostPrice = 0

    // Single transaction with FOR UPDATE to prevent race conditions
    {
      const result = await withTenantTransaction(tenantId, async (tx) => {
        // Lock and get current item (RLS scopes the query)
        const [currentItem] = await tx
          .select()
          .from(items)
          .where(eq(items.id, id))
          .for('update')

        if (!currentItem) {
          throw new Error('NOT_FOUND')
        }

        // Store old prices for post-update anomaly detection
        oldSellingPrice = parseFloat(currentItem.sellingPrice || '0')
        oldCostPrice = parseFloat(currentItem.costPrice || '0')

        // Optimistic locking (version) - preferred
        if (expectedVersion !== undefined && currentItem.version !== expectedVersion) {
          throw new StaleItemError(currentItem.version)
        }

        // Optimistic locking - check if record was modified since client fetched it
        if (expectedUpdatedAt) {
          const clientUpdatedAt = new Date(expectedUpdatedAt).getTime()
          const serverUpdatedAt = currentItem.updatedAt ? new Date(currentItem.updatedAt).getTime() : 0
          if (serverUpdatedAt > clientUpdatedAt) {
            throw new Error('CONFLICT')
          }
        }

        // Check for duplicate SKU (excluding current item) - RLS scopes
        if (sku) {
          const existingSku = await tx.query.items.findFirst({
            where: and(
              eq(items.sku, sku),
              ne(items.id, id)
            ),
          })
          if (existingSku) {
            throw new DuplicateError('sku', existingSku.id, sku)
          }
        }

        // Check for duplicate barcode (excluding current item) - RLS scopes
        if (barcode) {
          const existingBarcode = await tx.query.items.findFirst({
            where: and(
              eq(items.barcode, barcode),
              ne(items.id, id)
            ),
          })
          if (existingBarcode) {
            throw new DuplicateError('barcode', existingBarcode.id, barcode)
          }
        }

        // Item code: keep unless explicitly changed; user-typed ITM-n codes bump the sequence
        const newItemCode = itemCode && itemCode.trim() ? itemCode.trim().toUpperCase() : currentItem.itemCode
        if (newItemCode !== currentItem.itemCode) {
          await bumpItemCodeSequence(tx, tenantId, newItemCode)
        }

        const flags = await getTenantFeatureFlags(tenantId)
        const allowCostPriceEdit = isFeatureEnabled(flags, 'owner_edit_item_cost_price')
        const effectiveCostPrice = allowCostPriceEdit
          ? (costPrice ? String(costPrice) : '0')
          : (currentItem.costPrice || '0')

        const [updated] = await tx.update(items)
          .set({
            name,
            itemCode: newItemCode,
            sku: sku || null,
            barcode: barcode || null,
            categoryId: categoryId || null,
            costPrice: effectiveCostPrice,
            sellingPrice: String(sellingPrice),
            unit: unit || 'pcs',
            isActive: isActive !== undefined ? isActive : true,
            // H5: product type decides stock tracking; otherwise keep the current flag unless sent
            // (the DB trigger keeps product_type / track_stock consistent either way)
            productType: productType ?? undefined,
            trackStock: productType ? productType === 'stockable' : (trackStock !== undefined ? trackStock : undefined),
            trackBatches: trackBatches !== undefined ? trackBatches : undefined,
            trackSerialNumbers: trackSerialNumbers !== undefined ? trackSerialNumbers : undefined,
            // Auto parts fields
            oemPartNumber: oemPartNumber || null,
            alternatePartNumbers: alternatePartNumbers || null,
            brand: brand || null,
            condition: condition || 'new',
            supplierId: supplierId || null,
            supplierPartNumber: supplierPartNumber || null,
            leadTimeDays: leadTimeDays || null,
            weight: weight ? String(weight) : null,
            dimensions: dimensions || null,
            warrantyMonths: warrantyMonths || null,
            specs: specs !== undefined ? (specs || null) : undefined,
            imageUrl: imageUrl || null,
            supersededBy: supersededBy || null,
            // Restaurant fields
            preparationTime: preparationTime !== undefined ? (preparationTime || null) : undefined,
            allergens: allergens !== undefined ? (allergens || null) : undefined,
            calories: calories !== undefined ? (calories || null) : undefined,
            isVegetarian: isVegetarian !== undefined ? isVegetarian : undefined,
            isVegan: isVegan !== undefined ? isVegan : undefined,
            isGlutenFree: isGlutenFree !== undefined ? isGlutenFree : undefined,
            spiceLevel: spiceLevel !== undefined ? (spiceLevel || null) : undefined,
            availableFrom: availableFrom !== undefined ? (availableFrom || null) : undefined,
            availableTo: availableTo !== undefined ? (availableTo || null) : undefined,
            // Supermarket fields
            pluCode: pluCode !== undefined ? (pluCode || null) : undefined,
            shelfLifeDays: shelfLifeDays !== undefined ? (shelfLifeDays || null) : undefined,
            storageTemp: storageTemp !== undefined ? (storageTemp || null) : undefined,
            expiryDate: expiryDate !== undefined ? (expiryDate || null) : undefined,
            // Pharmacy fields
            genericName: genericName !== undefined ? (genericName || null) : undefined,
            strength: strength !== undefined ? (strength || null) : undefined,
            dosageForm: dosageForm !== undefined ? (dosageForm || null) : undefined,
            drugSchedule: drugSchedule !== undefined ? (drugSchedule || null) : undefined,
            // Print studio pricing (drizzle/0182)
            pricingMode: pricingMode !== undefined ? pricingMode : undefined,
            areaUnit: areaUnit !== undefined ? areaUnit : undefined,
            minChargeArea: minChargeArea !== undefined
              ? (minChargeArea !== null && minChargeArea !== '' && Number(minChargeArea) > 0 ? String(minChargeArea) : null)
              : undefined,
            // Gift card
            isGiftCard: isGiftCard !== undefined ? isGiftCard : undefined,
            // Tax template
            taxTemplateId: taxTemplateId !== undefined ? (taxTemplateId || null) : undefined,
            updatedBy: userId,
            version: sql`${items.version} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(items.id, id))
          .returning()

        await recordItemChange(tx, {
          tenantId,
          itemId: id,
          userId,
          source: 'manual',
          action: currentItem.isActive && updated.isActive === false ? 'deactivate'
            : !currentItem.isActive && updated.isActive ? 'activate' : 'update',
          before: currentItem as unknown as Record<string, unknown>,
          after: updated as unknown as Record<string, unknown>,
        })

        // Log cost change if costPrice was manually adjusted
        const newCostPriceVal = parseFloat(effectiveCostPrice)
        if (oldCostPrice !== newCostPriceVal) {
          // Get total stock across all warehouses for context
          const [stockData] = await tx
            .select({ totalStock: sql<string>`COALESCE(SUM(CAST(${warehouseStock.currentStock} AS DECIMAL)), 0)` })
            .from(warehouseStock)
            .where(eq(warehouseStock.itemId, id))

          const totalStock = parseFloat(stockData?.totalStock || '0')

          await tx.insert(itemCostHistory).values({
            tenantId,
            itemId: id,
            source: 'manual_adjustment',
            previousCostPrice: oldCostPrice.toString(),
            newCostPrice: newCostPriceVal.toString(),
            stockBefore: totalStock.toString(),
            stockAfter: totalStock.toString(),
            notes: 'Manual cost price adjustment',
            createdBy: userId,
          })
        }

        // Update binLocation if provided for default warehouse
        if (binLocation !== undefined) {
          const defaultWarehouse = await tx.query.warehouses.findFirst({
            where: and(eq(warehouses.isDefault, true), eq(warehouses.isActive, true)),
          })
          if (defaultWarehouse) {
            await tx
              .insert(warehouseStock)
              .values({
                tenantId,
                warehouseId: defaultWarehouse.id,
                itemId: id,
                currentStock: '0',
                binLocation: binLocation || null,
              })
              .onConflictDoUpdate({
                target: [warehouseStock.warehouseId, warehouseStock.itemId],
                set: {
                  binLocation: binLocation || null,
                  updatedAt: new Date(),
                },
              })
          }
        }

        return updated
      })

      // Broadcast the change to connected clients
      logAndBroadcast(tenantId, 'item', 'updated', id, { userId, entityName: result.name })

      // AI: Price change anomaly detection (fire-and-forget)
      const newSellingPrice = parseFloat(String(sellingPrice))
      const newCostPrice = parseFloat(String(result.costPrice || '0'))
      if (oldSellingPrice !== newSellingPrice || oldCostPrice !== newCostPrice) {
        checkPriceChangeAnomalies(session!.user.tenantId, {
          itemId: id,
          itemName: name,
          oldSellingPrice,
          newSellingPrice,
          oldCostPrice,
          newCostPrice,
          changedBy: session!.user.name || undefined,
        })
      }

      return NextResponse.json(result)
    }
  } catch (error) {
    if (error instanceof StaleItemError) {
      return NextResponse.json({
        error: 'This item was modified by another user. Please refresh and try again.',
        code: 'STALE_ITEM',
        currentVersion: error.currentVersion,
      }, { status: 409 })
    }
    const mapped = toApiError(error)
    if (mapped) return mapped
    logError('api/items/[id]', error)
    const message = error instanceof Error ? error.message : ''

    if (message === 'NOT_FOUND') {
      return NextResponse.json({ error: 'Item not found' }, { status: 404 })
    }
    if (message === 'CONFLICT') {
      return NextResponse.json({
        error: 'This item was modified by another user. Please refresh and try again.',
        code: 'CONFLICT'
      }, { status: 409 })
    }
    return NextResponse.json({ error: 'Failed to update item' }, { status: 500 })
  }
}

// DELETE item
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await authWithCompany()
    const permError = requirePermission(session, 'manageItems')
    if (permError) return permError

    const paramsParsed = validateParams(await params, idParamSchema)
    if (!paramsParsed.success) return paramsParsed.response
    const { id } = paramsParsed.data
    const tenantId = session!.user.tenantId

    const flags = await getTenantFeatureFlags(tenantId)
    if (!isFeatureEnabled(flags, 'owner_delete_items')) {
      return NextResponse.json(
        { error: 'Deleting items is disabled for this business by the platform administrator.' },
        { status: 403 }
      )
    }

    // Vendors never hard-delete an item: it is archived (hidden from lists and the POS, history kept)
    // and goes to the recycle bin, where only a super admin can restore or purge it.
    return await withTenant(tenantId, async (db) => {
      const item = await db.query.items.findFirst({ where: eq(items.id, id) })
      if (!item) {
        return NextResponse.json({ error: 'Item not found' }, { status: 404 })
      }

      const binned = await moveToRecycleBin(db, {
        tenantId, entityType: 'item', entityId: id, userId: session!.user.id, userName: session!.user.name,
      })
      if (!binned) return NextResponse.json({ error: 'Item not found' }, { status: 404 })

      await recordItemChange(db, {
        tenantId,
        itemId: id,
        userId: session!.user.id,
        source: 'manual',
        action: 'delete',
        before: item as unknown as Record<string, unknown>,
        after: { ...(item as unknown as Record<string, unknown>), isActive: false },
      })

      logAndBroadcast(tenantId, 'item', 'deleted', id, { userId: session!.user.id, entityName: item.name })

      return NextResponse.json({ success: true, archived: true, recycleBinId: binned.binId })
    })
  } catch (error) {
    const mapped = toApiError(error)
    if (mapped) return mapped
    logError('api/items/[id]', error)
    return NextResponse.json({ error: 'Failed to delete item' }, { status: 500 })
  }
}
