'use client'

import { useCallback, useEffect, useState } from 'react'
import { ShieldCheck, Search } from 'lucide-react'

interface WarrantyRow {
  id: string
  warrantyCode: string
  warrantyPeriodMonths: number
  warrantyType: 'SERVICE_ONLY' | 'MOTOR_AND_BATTERY' | 'FULL_REPLACEMENT'
  startDate: string
  endDate: string
  status: 'ACTIVE' | 'EXPIRED' | 'VOID'
  invoiceNo: string | null
  customerName: string | null
  customerPhone: string | null
  serialNumber: string | null
  productName: string | null
}

export default function WarrantiesPage() {
  const [rows, setRows] = useState<WarrantyRow[]>([])
  const [loading, setLoading] = useState(true)
  const [q, setQ] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const qs = new URLSearchParams()
      if (q.trim()) qs.set('q', q.trim())
      const res = await fetch(`/api/ride-on/warranties?${qs.toString()}`)
      const json = await res.json()
      if (res.ok) setRows(json.data || [])
    } finally {
      setLoading(false)
    }
  }, [q])

  useEffect(() => {
    const t = setTimeout(() => { void load() }, 250)
    return () => clearTimeout(t)
  }, [load])

  async function setStatus(id: string, status: WarrantyRow['status']) {
    const res = await fetch('/api/ride-on/warranties', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, status }),
    })
    if (res.ok) void load()
  }

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-2">
          <ShieldCheck className="text-violet-600" size={24} />
          Digital Warranty Lookup
        </h1>
        <p className="text-sm text-gray-500 dark:text-gray-400">
          Search warranties by customer phone number, invoice number, chassis/motor serial number, or warranty code.
        </p>
      </div>

      <div className="relative max-w-md">
        <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-400" />
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Phone, invoice #, serial #, or WRN- code..."
          className="w-full pl-10 pr-4 py-2.5 text-sm rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800"
        />
      </div>

      <div className="rounded-2xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 overflow-x-auto">
        <table className="w-full text-sm text-left">
          <thead className="bg-gray-50 dark:bg-gray-900/50 text-xs uppercase text-gray-500">
            <tr>
              <th className="px-4 py-3">Warranty Code</th>
              <th className="px-4 py-3">Product &amp; Serial</th>
              <th className="px-4 py-3">Customer</th>
              <th className="px-4 py-3">Invoice</th>
              <th className="px-4 py-3">Coverage</th>
              <th className="px-4 py-3">Valid Until</th>
              <th className="px-4 py-3">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
            {loading ? (
              <tr><td colSpan={7} className="px-4 py-8 text-center text-gray-500">Searching warranties...</td></tr>
            ) : rows.length === 0 ? (
              <tr><td colSpan={7} className="px-4 py-8 text-center text-gray-500">No matching warranties found.</td></tr>
            ) : (
              rows.map((w) => (
                <tr key={w.id}>
                  <td className="px-4 py-3 font-mono font-bold text-violet-600">{w.warrantyCode}</td>
                  <td className="px-4 py-3">
                    <div className="font-medium">{w.productName || 'Product'}</div>
                    {w.serialNumber && <div className="text-xs font-mono text-gray-500">SN: {w.serialNumber}</div>}
                  </td>
                  <td className="px-4 py-3">
                    <div>{w.customerName || 'Walk-in'}</div>
                    {w.customerPhone && <div className="text-xs text-gray-500">{w.customerPhone}</div>}
                  </td>
                  <td className="px-4 py-3 font-mono text-xs">{w.invoiceNo || '—'}</td>
                  <td className="px-4 py-3 text-xs">
                    {w.warrantyPeriodMonths}m · {w.warrantyType.replace(/_/g, ' ')}
                  </td>
                  <td className="px-4 py-3 font-mono text-xs">{w.endDate}</td>
                  <td className="px-4 py-3">
                    <select
                      value={w.status}
                      onChange={(e) => void setStatus(w.id, e.target.value as WarrantyRow['status'])}
                      className="px-2 py-1 text-xs rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 font-semibold"
                    >
                      <option value="ACTIVE">ACTIVE</option>
                      <option value="EXPIRED">EXPIRED</option>
                      <option value="VOID">VOID</option>
                    </select>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}
