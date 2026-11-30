import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import bcrypt from 'bcryptjs'
import { randomBytes, randomInt } from 'crypto'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { db, withTenant } from '@/lib/db'
import { accounts, accountTenants, pricingTiers, staffInvites, subscriptions, tenants, tenantUsage, users } from '@/lib/db/schema'
import { adminAuthError, adminAudit, logAdminAction, requireAdminPermission, validateAdminSession, withRateLimit, STRICT_LIMIT, type AdminPermission } from '@/lib/admin'
import { validateBody, validateParams } from '@/lib/validation'
import { idParamSchema } from '@/lib/validation/schemas/common'
import { logError } from '@/lib/ai/error-logger'
import { getNextPeriodDates } from '@/lib/billing/proration'
import { tierNameToPlan } from '@/lib/billing/activate-company'
import {
  NEVER_EXPIRES,
  isFreeTier,
  neverExpires,
  resumedSubscriptionStatus,
  syncTenantPlanExpiry,
} from '@/lib/billing/subscription-state'
import { revokeAllSessions } from '@/lib/auth/session-manager'
import { sendStaffInviteEmail } from '@/lib/email/system-email'
import { sendBillingStatementEmail } from '@/lib/email/billing-email'
import { createOwnerResetLink, sendOwnerResetEmail, sendOwnerWelcomeEmail, type OwnerMailTarget } from '@/lib/admin/vendor-emails'
import { invalidatePermissionCache } from '@/lib/auth/permission-cache'
import { isPlaceholderLogin } from '@/lib/users/generated-login'
import {
  withLockMessage,
  withLockDetails,
  withDueNotice,
  readDueNoticeFromSettings,
  PAUSE_SCENARIO_DEFAULTS,
  type PauseScenario,
} from '@/lib/tenant/lock-message'

/**
 * POST /api/sys-control/vendors/[id]/actions — vendor lifecycle actions for the super admin.
 * Every action needs the admin session, is rate limited and written to the admin audit log.
 *
 *   suspend           { reason, scenario?, ... }         sign-in blocked (web + app), data kept
 *   set_due_notice    { scenario, title?, reason, ... }  shows soft payment-due banner without locking
 *   clear_due_notice  {}                                 clears the soft payment-due banner
 *   reactivate        { reason?, extendDays? }           lifts a suspension, archive or billing lock
 *   extend            { days, reason }                   adds days to the trial or the paid period
 *   change_plan       { tierId, billingCycle?, reason }  moves the subscription to another tier (no charge)
 *   reset_password    { mode: 'email' | 'temporary' }    reset link to the owner, or a one-time password shown once
 *   resend_welcome    {}                                  owner invite (not yet accepted) or sign-in details
 *   archive           { reason, confirm }                 soft-archive: sign-in blocked, nothing deleted
 */
const reason = z.string().trim().min(3, 'Give a short reason (3+ characters)').max(1000)
const scenarioSchema = z.enum([
  'server_monthly_due',
  'subscription_overdue',
  'payment_verification',
  'policy_hold',
  'maintenance',
  'custom',
])
const dueFields = {
  scenario: scenarioSchema.optional(),
  customTitle: z.string().trim().max(140).optional(),
  dueAmount: z.coerce.number().positive().max(10_000_000).optional(),
  dueCurrency: z.string().trim().min(2).max(10).optional(),
  dueDate: z.string().trim().max(40).optional(),
  dueTime: z.string().trim().max(10).optional(),
  billingPeriod: z.string().trim().max(120).optional(),
  contactNote: z.string().trim().max(300).optional(),
  bannerTone: z.enum(['auto', 'green', 'amber', 'red']).optional(),
}

const actionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('suspend'), reason, ...dueFields }),
  z.object({ action: z.literal('set_due_notice'), reason, showToCashier: z.boolean().optional(), sendEmail: z.boolean().optional(), ...dueFields }),
  z.object({
    action: z.literal('mark_payment_received'),
    amount: z.coerce.number().positive().max(10_000_000).optional(),
    currency: z.string().trim().min(2).max(10).optional(),
    method: z.string().trim().max(60).optional(),
    reference: z.string().trim().max(120).optional(),
    note: z.string().trim().max(300).optional(),
    showToCashier: z.boolean().optional(),
    sendEmail: z.boolean().optional(),
  }),
  z.object({ action: z.literal('clear_due_notice') }),
  z.object({ action: z.literal('reactivate'), reason: z.string().trim().max(500).optional(), extendDays: z.number().int().min(1).max(366).optional() }),
  z.object({ action: z.literal('extend'), days: z.number().int().min(1).max(366), reason }),
  // alias kept for clarity in API clients
  z.object({ action: z.literal('extend_trial'), days: z.number().int().min(1).max(366), reason }),
  z.object({
    action: z.literal('set_expiry'),
    expiresAt: z.string().trim().max(40).nullable(),
    reason,
  }),
  z.object({
    action: z.literal('change_plan'),
    tierId: z.string().uuid(),
    billingCycle: z.enum(['monthly', 'yearly', 'lifetime']).optional(),
    planExpiresAt: z.string().trim().max(40).optional(),
    reason,
  }),
  z.object({ action: z.literal('reset_password'), mode: z.enum(['email', 'temporary']) }),
  z.object({ action: z.literal('resend_welcome') }),
  z.object({ action: z.literal('archive'), reason, confirm: z.string().trim() }),
])

type Action = z.infer<typeof actionSchema>

class ActionError extends Error {
  constructor(message: string, public status = 400) {
    super(message)
  }
}

/**
 * Permission per action: lifecycle actions are vendor management (owner); extensions and plan
 * changes are billing (billing role or owner). Reactivating with extra days needs both.
 */
function actionPermissions(input: Action): AdminPermission[] {
  switch (input.action) {
    case 'extend':
    case 'extend_trial':
    case 'set_expiry':
    case 'change_plan':
      return ['billing']
    case 'reactivate':
      return input.extendDays ? ['vendors.manage', 'billing'] : ['vendors.manage']
    default:
      return ['vendors.manage']
  }
}

function addDays(d: Date, days: number) {
  return new Date(d.getTime() + days * 86_400_000)
}

function parseExpiryDate(raw: string): Date {
  const s = raw.trim()
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T23:59:59.999Z`) : new Date(s)
  if (Number.isNaN(parsed.getTime())) throw new ActionError('Invalid expiry date.')
  return parsed
}

/** Readable one-time password: 4 groups, no look-alike characters. */
function temporaryPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
  const group = () => Array.from({ length: 4 }, () => alphabet[randomInt(alphabet.length)]).join('')
  return `${group()}-${group()}-${group()}`
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const rateLimited = await withRateLimit('/api/sys-control/vendors/actions', STRICT_LIMIT)
    if (rateLimited) return rateLimited

    // Signed in at all here; the action's own permission is checked once the body is parsed
    const session = await validateAdminSession('read')
    if (!session) return adminAuthError()

    const p = validateParams(await params, idParamSchema)
    if (!p.success) return p.response
    const tenantId = p.data.id

    const parsed = await validateBody(request, actionSchema)
    if (!parsed.success) return parsed.response
    const input: Action = parsed.data
    const denied = requireAdminPermission(session, ...actionPermissions(input))
    if (denied) return denied

    const tenant = await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) })
    if (!tenant) return NextResponse.json({ error: 'Vendor not found' }, { status: 404 })
    const sub = await db.query.subscriptions.findFirst({ where: eq(subscriptions.tenantId, tenantId) })

    const now = new Date()
    const { publicAppOrigin } = await import('@/lib/http/public-url')
    const baseUrl = publicAppOrigin(request.nextUrl.origin)
    const audit = (action: 'update' | 'extend' | 'delete', details: Record<string, unknown>) =>
      logAdminAction({
        accountId: session.superAdminId,
        action,
        resource: 'tenant',
        resourceId: tenantId,
        details: { op: input.action, tenantName: tenant.name, businessId: tenant.businessId, ...details },
      })

    switch (input.action) {
      /* ---------------------------------------------------------------- suspend */
      case 'suspend': {
        if (tenant.status === 'suspended') throw new ActionError('This vendor is already suspended.')
        if (tenant.status === 'cancelled') throw new ActionError('This vendor is archived. Reactivate it first.')
        const scenario: PauseScenario = input.scenario ?? 'custom'
        const withMsg = withLockMessage(tenant.settings, input.reason)
        const nextSettings = withLockDetails(withMsg, {
          scenario,
          title: input.customTitle?.trim() || PAUSE_SCENARIO_DEFAULTS[scenario].title,
          message: input.reason,
          dueAmount: input.dueAmount ?? null,
          dueCurrency: input.dueCurrency ? input.dueCurrency.toUpperCase() : null,
          dueDate: input.dueDate || null,
          billingPeriod: input.billingPeriod || null,
          contactNote: input.contactNote || null,
          updatedAt: now.toISOString(),
        })
        await db.update(tenants)
          .set({
            status: 'suspended',
            lockedAt: now,
            lockedReason: 'admin_suspended',
            deletionScheduledAt: null,
            settings: nextSettings,
            updatedAt: now,
          })
          .where(eq(tenants.id, tenantId))
        await audit('update', {
          reason: input.reason,
          scenario,
          dueAmount: input.dueAmount ?? null,
          dueCurrency: input.dueCurrency ?? null,
          dueDate: input.dueDate ?? null,
          before: { status: tenant.status },
          after: { status: 'suspended' },
        })
        invalidatePermissionCache(tenantId) // staff sessions re-check (and fail) on their next request
        return NextResponse.json({ success: true, status: 'suspended', message: `${tenant.name} is paused. Staff cannot sell or sign in; all data is safely preserved.` })
      }

      /* ---------------------------------------------------------------- due notice (soft banner) */
      case 'set_due_notice': {
        const scenario: PauseScenario = input.scenario ?? 'server_monthly_due'
        const noticeObj = {
          enabled: true,
          status: 'due' as const,
          scenario,
          title: input.customTitle?.trim() || PAUSE_SCENARIO_DEFAULTS[scenario].title,
          message: input.reason,
          dueAmount: input.dueAmount ?? null,
          dueCurrency: input.dueCurrency ? input.dueCurrency.toUpperCase() : null,
          dueDate: input.dueDate || null,
          dueTime: input.dueTime || null,
          billingPeriod: input.billingPeriod || null,
          contactNote: input.contactNote || null,
          showToCashier: input.showToCashier ?? false,
          bannerTone: input.bannerTone || ('auto' as const),
          paidDetails: null,
          updatedAt: now.toISOString(),
        }
        const nextSettings = withDueNotice(tenant.settings, noticeObj)
        await db.update(tenants)
          .set({ settings: nextSettings, updatedAt: now })
          .where(eq(tenants.id, tenantId))
        await audit('update', {
          op: 'set_due_notice',
          scenario,
          dueAmount: input.dueAmount ?? null,
          dueCurrency: input.dueCurrency ?? null,
          dueDate: input.dueDate ?? null,
          dueTime: input.dueTime ?? null,
          reason: input.reason,
        })
        invalidatePermissionCache(tenantId)

        let emailWarning: string | undefined
        if (input.sendEmail) {
          try {
            const sub = await db.query.subscriptions.findFirst({ where: eq(subscriptions.tenantId, tenantId) })
            const ownerId = sub?.billingAccountId || tenant.primaryOwnerId
            const ownerAcc = ownerId
              ? await db.query.accounts.findFirst({ where: eq(accounts.id, ownerId), columns: { email: true, fullName: true } })
              : null
            const toEmail = ownerAcc?.email || tenant.email
            if (toEmail) {
              const tier = sub ? await db.query.pricingTiers.findFirst({ where: eq(pricingTiers.id, sub.tierId) }) : null
              const usage = await db.query.tenantUsage.findFirst({ where: eq(tenantUsage.tenantId, tenantId) })
              const appUrl = process.env.NEXT_PUBLIC_APP_URL || ''
              await sendBillingStatementEmail({
                to: toEmail,
                ownerName: ownerAcc?.fullName || tenant.name,
                companyName: tenant.name,
                statementNo: `STMT-${tenant.slug.toUpperCase().slice(0, 8)}-${now.toISOString().slice(0, 7).replace('-', '')}`,
                billingPeriod: noticeObj.billingPeriod || now.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }),
                tierName: tier?.displayName || 'Platform',
                amountDue: noticeObj.dueAmount || 0,
                currency: noticeObj.dueCurrency || tenant.currency || 'LKR',
                dueDate: noticeObj.dueDate,
                dueTime: noticeObj.dueTime,
                usage: usage ? {
                  databaseBytes: usage.storageBytes || 0,
                  fileStorageBytes: usage.fileStorageBytes || 0,
                  usersCount: usage.usersCount || 0,
                  salesCount: usage.salesCount || 0,
                  itemsCount: usage.itemsCount || 0,
                  customersCount: usage.customersCount || 0,
                } : null,
                dueNotice: noticeObj,
                billingUrl: appUrl ? `${appUrl}/c/${tenant.slug}/billing` : undefined,
              })
            } else {
              emailWarning = 'Owner email not found; notice saved without email.'
            }
          } catch (mailErr) {
            emailWarning = mailErr instanceof Error ? `Email failed: ${mailErr.message}` : 'Email send failed.'
          }
        }
        return NextResponse.json({
          success: true,
          message: `Payment due notice is now shown on ${tenant.name}'s dashboard.`,
          warning: emailWarning,
        })
      }

      case 'mark_payment_received': {
        const prev = readDueNoticeFromSettings(tenant.settings)
        const paidAmount = input.amount ?? prev?.dueAmount ?? null
        const paidCurrency = (input.currency || prev?.dueCurrency || tenant.currency || 'LKR').toUpperCase()
        const paidNotice = {
          enabled: true,
          status: 'paid' as const,
          scenario: prev?.scenario ?? ('server_monthly_due' as const),
          title: 'Payment Received — Thank You',
          message: input.note?.trim() || 'Your server & platform subscription payment has been received and verified. All services remain active.',
          dueAmount: paidAmount,
          dueCurrency: paidCurrency,
          dueDate: prev?.dueDate || null,
          dueTime: prev?.dueTime || null,
          billingPeriod: prev?.billingPeriod || null,
          contactNote: prev?.contactNote || null,
          showToCashier: input.showToCashier ?? prev?.showToCashier ?? true,
          bannerTone: 'green' as const,
          paidDetails: {
            amount: paidAmount,
            currency: paidCurrency,
            method: input.method?.trim() || 'Bank Transfer',
            reference: input.reference?.trim() || null,
            paidAt: now.toISOString(),
            note: input.note?.trim() || null,
          },
          updatedAt: now.toISOString(),
        }
        const nextSettings = withDueNotice(tenant.settings, paidNotice)
        await db.update(tenants)
          .set({ settings: nextSettings, updatedAt: now })
          .where(eq(tenants.id, tenantId))
        await audit('update', {
          op: 'mark_payment_received',
          amount: paidAmount,
          currency: paidCurrency,
          method: paidNotice.paidDetails.method,
          reference: paidNotice.paidDetails.reference,
        })
        invalidatePermissionCache(tenantId)

        let emailWarning: string | undefined
        if (input.sendEmail) {
          try {
            const sub = await db.query.subscriptions.findFirst({ where: eq(subscriptions.tenantId, tenantId) })
            const ownerId = sub?.billingAccountId || tenant.primaryOwnerId
            const ownerAcc = ownerId
              ? await db.query.accounts.findFirst({ where: eq(accounts.id, ownerId), columns: { email: true, fullName: true } })
              : null
            const toEmail = ownerAcc?.email || tenant.email
            if (toEmail) {
              const tier = sub ? await db.query.pricingTiers.findFirst({ where: eq(pricingTiers.id, sub.tierId) }) : null
              const appUrl = process.env.NEXT_PUBLIC_APP_URL || ''
              await sendBillingStatementEmail({
                to: toEmail,
                ownerName: ownerAcc?.fullName || tenant.name,
                companyName: tenant.name,
                statementNo: `RCPT-${tenant.slug.toUpperCase().slice(0, 8)}-${now.toISOString().slice(0, 7).replace('-', '')}`,
                billingPeriod: paidNotice.billingPeriod || now.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }),
                tierName: tier?.displayName || 'Platform',
                amountDue: paidAmount || 0,
                currency: paidCurrency,
                dueNotice: paidNotice,
                billingUrl: appUrl ? `${appUrl}/c/${tenant.slug}/billing` : undefined,
              })
            } else {
              emailWarning = 'Owner email not found; receipt saved without email.'
            }
          } catch (mailErr) {
            emailWarning = mailErr instanceof Error ? `Receipt email failed: ${mailErr.message}` : 'Receipt email failed.'
          }
        }
        return NextResponse.json({
          success: true,
          message: `Payment received confirmation is now visible to ${tenant.name}.`,
          warning: emailWarning,
        })
      }

      case 'clear_due_notice': {
        const nextSettings = withDueNotice(tenant.settings, null)
        await db.update(tenants)
          .set({ settings: nextSettings, updatedAt: now })
          .where(eq(tenants.id, tenantId))
        await audit('update', { op: 'clear_due_notice' })
        invalidatePermissionCache(tenantId)
        return NextResponse.json({ success: true, message: `Due notice cleared for ${tenant.name}.` })
      }

      /* ---------------------------------------------------------------- reactivate */
      case 'reactivate': {
        if (tenant.status === 'active') throw new ActionError('This vendor is already active.')
        let warning: string | undefined
        const clearedSettings = withDueNotice(withLockDetails(withLockMessage(tenant.settings, null), null), null)
        await db.transaction(async (tx) => {
          await tx.update(tenants)
            .set({
              status: 'active',
              lockedAt: null,
              lockedReason: null,
              deletionScheduledAt: null,
              settings: clearedSettings,
              updatedAt: now,
            })
            .where(eq(tenants.id, tenantId))
          if (sub) {
            const set: Partial<typeof subscriptions.$inferInsert> = { updatedAt: now }
            if (input.extendDays) {
              if (sub.trialEndsAt) set.trialEndsAt = addDays(new Date(Math.max(sub.trialEndsAt.getTime(), now.getTime())), input.extendDays)
              if (!neverExpires(sub)) {
                const base = sub.currentPeriodEnd && sub.currentPeriodEnd > now ? sub.currentPeriodEnd : now
                set.currentPeriodEnd = addDays(base, input.extendDays)
              }
            }
            if (sub.status === 'locked' || sub.status === 'cancelled' || input.extendDays) {
              set.status = resumedSubscriptionStatus({
                trialEndsAt: (set.trialEndsAt as Date | undefined) ?? sub.trialEndsAt,
                currentPeriodEnd: (set.currentPeriodEnd as Date | undefined) ?? sub.currentPeriodEnd,
              }, now)
              if (set.status === 'past_due') {
                warning = 'The subscription period has ended — the vendor will be locked again at the next billing check unless the period is extended or paid.'
              }
            }
            await tx.update(subscriptions).set(set).where(eq(subscriptions.id, sub.id))
          }
          await syncTenantPlanExpiry(tenantId, tx)
        })
        await audit('update', {
          reason: input.reason ?? null,
          extendDays: input.extendDays ?? null,
          before: { status: tenant.status, lockedReason: tenant.lockedReason, subscriptionStatus: sub?.status ?? null },
          after: { status: 'active' },
        })
        return NextResponse.json({ success: true, status: 'active', warning, message: `${tenant.name} is active again.` })
      }

      /* ---------------------------------------------------------------- extend */
      case 'extend':
      case 'extend_trial': {
        if (!sub) throw new ActionError('This vendor has no subscription.')
        if (neverExpires(sub)) throw new ActionError('This vendor is on the free plan, which does not expire.')
        if (tenant.status === 'suspended' || tenant.status === 'cancelled') {
          throw new ActionError('Reactivate the vendor before extending its subscription.')
        }
        const set: Partial<typeof subscriptions.$inferInsert> = { updatedAt: now }
        let before: Date | null
        let after: Date
        let kind: 'trial' | 'period'
        if (sub.trialEndsAt && (sub.status === 'trial' || tenant.lockedReason === 'trial_expired')) {
          kind = 'trial'
          before = sub.trialEndsAt
          after = addDays(new Date(Math.max(sub.trialEndsAt.getTime(), now.getTime())), input.days)
          set.trialEndsAt = after
          set.status = 'trial'
          if (!sub.currentPeriodEnd || sub.currentPeriodEnd < after) set.currentPeriodEnd = after
        } else {
          if (input.action === 'extend_trial') throw new ActionError('This vendor is not on a trial. Use “extend” to add days to the paid period.')
          kind = 'period'
          before = sub.currentPeriodEnd
          const base = sub.currentPeriodEnd && sub.currentPeriodEnd > now ? sub.currentPeriodEnd : now
          after = addDays(base, input.days)
          set.currentPeriodEnd = after
          if (sub.status === 'past_due' || sub.status === 'locked') set.status = 'active'
        }
        await db.transaction(async (tx) => {
          await tx.update(subscriptions).set(set).where(eq(subscriptions.id, sub.id))
          // A billing lock (trial or period ran out) is lifted by the extension
          await tx.update(tenants)
            .set({ status: 'active', lockedAt: null, lockedReason: null, deletionScheduledAt: null, updatedAt: now })
            .where(and(eq(tenants.id, tenantId), eq(tenants.status, 'locked')))
          await syncTenantPlanExpiry(tenantId, tx)
        })
        await logAdminAction({
          accountId: session.superAdminId,
          action: 'extend',
          resource: 'subscription',
          resourceId: sub.id,
          details: { op: input.action, tenantId, tenantName: tenant.name, kind, days: input.days, reason: input.reason, before, after },
        })
        return NextResponse.json({
          success: true,
          kind,
          endsAt: after.toISOString(),
          message: `${kind === 'trial' ? 'Trial' : 'Subscription'} now ends ${after.toISOString().slice(0, 10)}.`,
        })
      }

      /* ---------------------------------------------------------------- set exact expiry date */
      case 'set_expiry': {
        if (!sub) throw new ActionError('This vendor has no subscription.')
        if (tenant.status === 'suspended' || tenant.status === 'cancelled') {
          throw new ActionError('Reactivate the vendor before changing its expiry date.')
        }
        const raw = input.expiresAt?.trim() ?? ''
        const nextDate = raw ? parseExpiryDate(raw) : NEVER_EXPIRES
        const set: Partial<typeof subscriptions.$inferInsert> = { updatedAt: now }
        const before = sub.trialEndsAt ?? sub.currentPeriodEnd
        if (raw && sub.trialEndsAt && (sub.status === 'trial' || tenant.lockedReason === 'trial_expired')) {
          set.trialEndsAt = nextDate
          set.status = 'trial'
          if (!sub.currentPeriodEnd || sub.currentPeriodEnd < nextDate) set.currentPeriodEnd = nextDate
        } else {
          set.trialEndsAt = null
          set.currentPeriodEnd = nextDate
          if (nextDate.getTime() > now.getTime() && (sub.status === 'past_due' || sub.status === 'locked' || sub.status === 'trial')) {
            set.status = 'active'
          }
        }
        await db.transaction(async (tx) => {
          await tx.update(subscriptions).set(set).where(eq(subscriptions.id, sub.id))
          if (nextDate.getTime() > now.getTime()) {
            await tx.update(tenants)
              .set({ status: 'active', lockedAt: null, lockedReason: null, deletionScheduledAt: null, updatedAt: now })
              .where(and(eq(tenants.id, tenantId), eq(tenants.status, 'locked')))
          }
          await syncTenantPlanExpiry(tenantId, tx)
        })
        await logAdminAction({
          accountId: session.superAdminId,
          action: 'extend',
          resource: 'subscription',
          resourceId: sub.id,
          details: { op: 'set_expiry', tenantId, tenantName: tenant.name, reason: input.reason, before, after: nextDate },
        })
        return NextResponse.json({
          success: true,
          endsAt: nextDate.toISOString(),
          message: raw ? `Plan expiry updated to ${nextDate.toISOString().slice(0, 10)}.` : 'Plan expiry set to never expire.',
        })
      }

      /* ---------------------------------------------------------------- change plan */
      case 'change_plan': {
        if (!sub) throw new ActionError('This vendor has no subscription.')
        const tier = await db.query.pricingTiers.findFirst({ where: eq(pricingTiers.id, input.tierId) })
        if (!tier) throw new ActionError('Plan not found.', 404)
        if (!tier.isActive) throw new ActionError('That plan is no longer offered.')
        const cycle = input.billingCycle ?? ((sub.billingCycle as 'monthly' | 'yearly' | 'lifetime' | null) || 'monthly')
        const rawExpiry = input.planExpiresAt?.trim()
        if (tier.id === sub.tierId && cycle === (sub.billingCycle || 'monthly') && !rawExpiry) {
          throw new ActionError('The vendor is already on this plan.')
        }

        const free = isFreeTier(tier)
        const set: Partial<typeof subscriptions.$inferInsert> = {
          tierId: tier.id,
          billingCycle: cycle,
          // The vendor pays the new tier's current price from here on
          subscribedPriceMonthly: tier.priceMonthly,
          subscribedPriceYearly: tier.priceYearly,
          priceLockedAt: now,
          updatedAt: now,
        }
        if (free) {
          set.status = 'trial'
          set.trialEndsAt = null
          set.currentPeriodEnd = NEVER_EXPIRES
        } else if (rawExpiry) {
          const customEnd = parseExpiryDate(rawExpiry)
          set.status = 'active'
          set.trialEndsAt = null
          set.currentPeriodStart = sub.currentPeriodStart ?? now
          set.currentPeriodEnd = customEnd
        } else if (cycle === 'lifetime') {
          set.status = 'active'
          set.trialEndsAt = null
          set.currentPeriodStart = sub.currentPeriodStart ?? now
          set.currentPeriodEnd = NEVER_EXPIRES
        } else if (sub.status === 'trial' || neverExpires(sub)) {
          // Free/trial → paid: the admin grants one complimentary period; billing renews after it
          const { periodStart, periodEnd } = getNextPeriodDates(now, cycle)
          set.status = 'active'
          set.trialEndsAt = null
          set.currentPeriodStart = periodStart
          set.currentPeriodEnd = periodEnd
        }
        // paid → paid without explicit planExpiresAt: the current period is kept as it is

        let seatWarning: string | undefined
        if (tier.maxUsers != null) {
          const [c] = await db.select({ n: sql<number>`count(*)::int` }).from(users)
            .where(and(eq(users.tenantId, tenantId), eq(users.isActive, true)))
          if ((c?.n ?? 0) > tier.maxUsers) {
            seatWarning = `The vendor has ${c.n} active users but ${tier.displayName} allows ${tier.maxUsers}. Existing users keep working; new users are blocked until some are deactivated.`
          }
        }

        await db.transaction(async (tx) => {
          await tx.update(subscriptions).set(set).where(eq(subscriptions.id, sub.id))
          await tx.update(tenants).set({ plan: tierNameToPlan(tier.name), updatedAt: now }).where(eq(tenants.id, tenantId))
          if (set.status) {
            await tx.update(tenants)
              .set({ status: 'active', lockedAt: null, lockedReason: null, deletionScheduledAt: null })
              .where(and(eq(tenants.id, tenantId), eq(tenants.status, 'locked')))
          }
          await syncTenantPlanExpiry(tenantId, tx)
        })
        await adminAudit.update(session.superAdminId, 'subscription', sub.id, {
          op: 'change_plan',
          tenantId,
          tenantName: tenant.name,
          reason: input.reason,
          before: { tierId: sub.tierId, billingCycle: sub.billingCycle, status: sub.status, currentPeriodEnd: sub.currentPeriodEnd },
          after: { tierId: tier.id, tier: tier.name, billingCycle: cycle, status: set.status ?? sub.status, currentPeriodEnd: set.currentPeriodEnd ?? sub.currentPeriodEnd },
        })
        return NextResponse.json({ success: true, tier: { id: tier.id, displayName: tier.displayName }, warning: seatWarning, message: `Plan changed to ${tier.displayName}.` })
      }

      /* ---------------------------------------------------------------- owner password */
      case 'reset_password': {
        const owner = await findOwner(tenantId)
        if (!owner) throw new ActionError('This vendor has no active owner user.')
        const target: OwnerMailTarget = {
          userId: owner.id, email: owner.email, fullName: owner.fullName,
          tenantId, tenantSlug: tenant.slug, tenantName: tenant.name, businessId: tenant.businessId,
        }
        if (input.mode === 'email') {
          if (isPlaceholderLogin(owner.email)) throw new ActionError('The owner has no email address (they sign in with a generated login). Set a temporary password instead.')
          const link = await createOwnerResetLink(target, baseUrl)
          try {
            await sendOwnerResetEmail(target, link)
          } catch (err) {
            logError('api/sys-control/vendors/actions reset-email', err)
            throw new ActionError('The reset email could not be sent. Check the email service, or set a temporary password instead.', 502)
          }
          await audit('update', { ownerUserId: owner.id, ownerEmail: owner.email, mode: 'email' })
          return NextResponse.json({ success: true, message: `A password reset link was emailed to ${owner.email}. It expires in 1 hour.` })
        }
        const password = temporaryPassword()
        const passwordHash = await bcrypt.hash(password, 12)
        await withTenant(tenantId, (tdb) =>
          tdb.update(users).set({ passwordHash, passwordChangedAt: now, updatedAt: now }).where(eq(users.id, owner.id))
        )
        // Signed-in sessions of the owner end (their token predates the password change)
        if (owner.accountId) {
          revokeAllSessions(owner.accountId, undefined, 'admin_password_reset').catch(() => undefined)
        }
        await audit('update', { ownerUserId: owner.id, ownerEmail: owner.email, mode: 'temporary' })
        return NextResponse.json({
          success: true,
          temporaryPassword: password,
          email: owner.email,
          message: 'Share this password with the owner securely. It is shown only once; ask them to change it after signing in.',
        })
      }

      /* ---------------------------------------------------------------- welcome / invite */
      case 'resend_welcome': {
        const owner = await findOwner(tenantId)
        if (!owner) throw new ActionError('This vendor has no active owner user.')
        if (isPlaceholderLogin(owner.email)) throw new ActionError('The owner has no email address to send to. Set a temporary password and share it with them instead.')
        const membership = owner.accountId
          ? await db.query.accountTenants.findFirst({
              where: and(eq(accountTenants.tenantId, tenantId), eq(accountTenants.accountId, owner.accountId)),
              columns: { acceptedAt: true },
            })
          : null
        const pendingInvite = !owner.lastLoginAt && membership && !membership.acceptedAt
        try {
          if (pendingInvite) {
            // Replace any unaccepted invite for this owner and business with a fresh 7-day link
            await db.delete(staffInvites).where(and(
              eq(staffInvites.email, owner.email),
              isNull(staffInvites.acceptedAt),
              sql`${staffInvites.tenantAssignments} @> ${JSON.stringify([{ tenantId }])}::jsonb`,
            ))
            const token = randomBytes(32).toString('hex')
            await db.insert(staffInvites).values({
              email: owner.email,
              token,
              tenantAssignments: [{ tenantId, role: 'owner' }],
              invitedBy: null,
              expiresAt: addDays(now, 7),
            })
            await sendStaffInviteEmail({
              email: owner.email,
              inviterName: 'skyERPOS Platform Team',
              companyName: tenant.name,
              role: 'owner',
              inviteUrl: `${baseUrl}/invite/${token}`,
            })
          } else {
            await sendOwnerWelcomeEmail({
              userId: owner.id, email: owner.email, fullName: owner.fullName,
              tenantId, tenantSlug: tenant.slug, tenantName: tenant.name, businessId: tenant.businessId,
            }, baseUrl)
          }
        } catch (err) {
          logError('api/sys-control/vendors/actions welcome-email', err)
          throw new ActionError('The email could not be sent. Check the email service and try again.', 502)
        }
        await audit('update', { ownerEmail: owner.email, kind: pendingInvite ? 'invite' : 'sign_in_details' })
        return NextResponse.json({
          success: true,
          kind: pendingInvite ? 'invite' : 'sign_in_details',
          message: pendingInvite ? `A new invitation was emailed to ${owner.email}.` : `Sign-in details were emailed to ${owner.email}.`,
        })
      }

      /* ---------------------------------------------------------------- archive */
      case 'archive': {
        if (tenant.status === 'cancelled') throw new ActionError('This vendor is already archived.')
        const norm = (v: string) => v.toLowerCase().replace(/[\s-]/g, '')
        if (![tenant.slug, tenant.businessId].map(norm).includes(norm(input.confirm))) {
          throw new ActionError('Type the Business ID or web address exactly to confirm.')
        }
        // Soft archive: sign-in blocked, all business and billing records kept; the
        // automatic deletion of billing-locked companies never applies to archived ones.
        await db.update(tenants)
          .set({
            status: 'cancelled',
            lockedAt: now,
            lockedReason: 'admin_archived',
            deletionScheduledAt: null,
            settings: withLockMessage(tenant.settings, input.reason),
            updatedAt: now,
          })
          .where(eq(tenants.id, tenantId))
        invalidatePermissionCache(tenantId)
        await audit('delete', { reason: input.reason, soft: true, before: { status: tenant.status }, after: { status: 'cancelled' } })
        return NextResponse.json({ success: true, status: 'cancelled', message: `${tenant.name} is archived. Nothing was deleted; reactivate it at any time.` })
      }
    }
  } catch (error) {
    if (error instanceof ActionError) {
      return NextResponse.json({ error: error.message }, { status: error.status })
    }
    logError('api/sys-control/vendors/[id]/actions', error)
    return NextResponse.json({ error: 'The action failed. Nothing was changed.' }, { status: 500 })
  }
}

async function findOwner(tenantId: string) {
  return db.query.users.findFirst({
    where: and(eq(users.tenantId, tenantId), eq(users.role, 'owner'), eq(users.isActive, true)),
    columns: { id: true, email: true, fullName: true, accountId: true, lastLoginAt: true },
    orderBy: (u, { asc }) => [asc(u.createdAt)],
  })
}
