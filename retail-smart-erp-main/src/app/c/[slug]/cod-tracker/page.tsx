'use client'

import { useCallback, useEffect, useState } from 'react'
import { Truck, Search, CheckCircle2 } from 'lucide-react'
import { useCompany } from '@/components/providers/CompanyContextProvider'

type DispatchStatus = 'PENDING_DISPATCH' | 'IN_TRANSIT' | 'DELIVERED' | 'RETURNED_RTO'

interface DispatchRow {
  id: string
  saleId: string
  invoiceNo: string | null
  saleTotal: string | null
  customerName: string | null
  customerPhone: string | null
  courierName: string | null
  waybillNumber: string | null
  codAmount: string
  deliveryStatus: DispatchStatus
  codSettled: boolean
  updatedAt: string
}

export default function CodTrackerPage() {
  const company = useCompany()
  const currency = company?.currency || 'LKR'
  const [rows, setRows] = useState<DispatchRow[]>([])
  const [loading, setLoading] = useState(true)
  const [statusFilter, setStatusFilter] = useState<'ALL' | DispatchStatus>('ALL')
  const [settledFilter, setSettledFilter] = useState<'all' | 'false' | 'true'>('all')
  const [search, setSearch] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState({ courierName: '', waybillNumber: '', deliveryStatus: 'PENDING_DISPATCH' as DispatchStatus })

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const qs = new URLSearchParams()
      if (statusFilter !== 'ALL') qs.set('deliveryStatus', statusFilter)
      if (settledFilter !== 'all') qs.set('codSettled', settledFilter)
      if (search.trim()) qs.set('q', search.trim())
      const res = await fetch(`/api/ride-on/dispatches?${qs.toString()}`)
      const json = await res.json()
      if (res.ok) setRows(json.data || [])
    } finally {
      setLoading(false)
    }
  }, [statusFilter, settledFilter, search])

  useEffect(() => {
    void load()
  }, [load])

  async function saveRow(id: string) {
    const res = await fetch(`/api/ride-on/dispatches/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(draft),
    })
    if (res.ok) {
      setEditingId(null)
      void load()
    }
  }

  async function toggleSettled(row: DispatchRow) {
    const res = await fetch(`/api/ride-on/dispatches/${row.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ codSettled: !row.codSettled }),
    })
    if (res.ok) void load()
  }

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-2">
          <Truck className="text-violet-600" size={24} />
          COD &amp; Courier Dispatch Tracker
        </h1>
        <p className="text-sm text-gray-500 dark:text-gray-400">
          Assign courier waybills, track delivery status, and reconcile collected Cash-on-Delivery payouts.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as 'ALL' | DispatchStatus)}
          className="px-3 py-2 text-sm rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800"
        >
          <option value="ALL">All Statuses</option>
          <option value="PENDING_DISPATCH">Pending Dispatch</option>
          <option value="IN_TRANSIT">In Transit</option>
          <option value="DELIVERED">Delivered</option>
          <option value="RETURNED_RTO">Returned (RTO)</option>
        </select>

        <select
          value={settledFilter}
          onChange={(e) => setSettledFilter(e.target.value as 'all' | 'false' | 'true')}
          className="px-3 py-2 text-sm rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800"
        >
          <option value="all">All COD Settlements</option>
          <option value="false">Unsettled COD</option>
          <option value="true">Settled COD</option>
        </select>

        <div className="relative flex-1 min-w-[220px] max-w-sm">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search invoice, waybill, customer..."
            className="w-full pl-9 pr-3 py-2 text-sm rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800"
          />
        </div>
      </div>

      <div className="rounded-2xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 overflow-x-auto">
        <table className="w-full text-sm text-left">
          <thead className="bg-gray-50 dark:bg-gray-900/50 text-xs uppercase text-gray-500">
            <tr>
              <th className="px-4 py-3">Invoice</th>
              <th className="px-4 py-3">Customer</th>
              <th className="px-4 py-3">Courier &amp; Waybill</th>
              <th className="px-4 py-3 text-right">COD Amount</th>
              <th className="px-4 py-3">Delivery Status</th>
              <th className="px-4 py-3">Settlement</th>
              <th className="px-4 py-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
            {loading ? (
              <tr><td colSpan={7} className="px-4 py-8 text-center text-gray-500">Loading dispatches...</td></tr>
            ) : rows.length === 0 ? (
              <tr><td colSpan={7} className="px-4 py-8 text-center text-gray-500">No COD dispatches found.</td></tr>
            ) : (
              rows.map((r) => {
                const isEditing = editingId === r.id
                return (
                  <tr key={r.id}>
                    <td className="px-4 py-3 font-mono font-semibold text-blue-600">{r.invoiceNo || '—'}</td>
                    <td className="px-4 py-3">
                      <div className="font-medium">{r.customerName || 'Walk-in'}</div>
                      {r.customerPhone && <div className="text-xs text-gray-500">{r.customerPhone}</div>}
                    </td>
                    <td className="px-4 py-3">
                      {isEditing ? (
                        <div className="flex flex-col gap-1">
                          <input
                            value={draft.courierName}
                            onChange={(e) => setDraft({ ...draft, courierName: e.target.value })}
                            placeholder="Courier name"
                            className="px-2 py-1 text-xs rounded border border-gray-300 dark:border-gray-600 bg-transparent"
                          />
                          <input
                            value={draft.waybillNumber}
                            onChange={(e) => setDraft({ ...draft, waybillNumber: e.target.value })}
                            placeholder="Waybill #"
                            className="px-2 py-1 text-xs rounded border border-gray-300 dark:border-gray-600 bg-transparent font-mono"
                          />
                        </div>
                      ) : (
                        <div>
                          <div>{r.courierName || 'Unassigned'}</div>
                          <div className="text-xs font-mono text-gray-500">{r.waybillNumber || 'No waybill'}</div>
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right font-mono font-semibold">
                      {currency} {Number(r.codAmount || 0).toFixed(2)}
                    </td>
                    <td className="px-4 py-3">
                      {isEditing ? (
                        <select
                          value={draft.deliveryStatus}
                          onChange={(e) => setDraft({ ...draft, deliveryStatus: e.target.value as DispatchStatus })}
                          className="px-2 py-1 text-xs rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900"
                        >
                          <option value="PENDING_DISPATCH">PENDING DISPATCH</option>
                          <option value="IN_TRANSIT">IN TRANSIT</option>
                          <option value="DELIVERED">DELIVERED</option>
                          <option value="RETURNED_RTO">RETURNED RTO</option>
                        </select>
                      ) : (
                        <span className="px-2 py-0.5 rounded-full text-xs font-semibold bg-gray-100 dark:bg-gray-700">
                          {r.deliveryStatus.replace(/_/g, ' ')}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <button
                        onClick={() => void toggleSettled(r)}
                        className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold ${
                          r.codSettled
                            ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
                            : 'bg-amber-100 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300'
                        }`}
                      >
                        <CheckCircle2 size={12} />
                        {r.codSettled ? 'Settled' : 'Pending'}
                      </button>
                    </td>
                    <td className="px-4 py-3 text-right">
                      {isEditing ? (
                        <div className="flex justify-end gap-1.5">
                          <button onClick={() => setEditingId(null)} className="px-2.5 py-1 text-xs rounded-lg border border-gray-200 dark:border-gray-700">Cancel</button>
                          <button onClick={() => void saveRow(r.id)} className="px-2.5 py-1 text-xs rounded-lg bg-violet-600 text-white font-semibold">Save</button>
                        </div>
                      ) : (
                        <button
                          onClick={() => {
                            setEditingId(r.id)
                            setDraft({
                              courierName: r.courierName || '',
                              waybillNumber: r.waybillNumber || '',
                              deliveryStatus: r.deliveryStatus,
                            })
                          }}
                          className="px-3 py-1 text-xs rounded-lg border border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-700"
                        >
                          Edit
                        </button>
                      )}
                    </td>
                  </tr>
                )
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}
