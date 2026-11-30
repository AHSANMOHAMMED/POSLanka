'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useParams, useRouter } from 'next/navigation'
import { Wrench, Plus, Search, PackagePlus, CheckCircle2, ArrowRight } from 'lucide-react'
import { useCompany } from '@/components/providers/CompanyContextProvider'

type RepairStatus =
  | 'RECEIVED'
  | 'DIAGNOSING'
  | 'WAITING_FOR_PARTS'
  | 'REPAIRING'
  | 'READY_FOR_PICKUP'
  | 'DELIVERED'

const STATUS_TABS: Array<{ key: RepairStatus | 'ALL'; label: string; badge: string }> = [
  { key: 'ALL', label: 'All Jobs', badge: 'bg-gray-100 text-gray-700' },
  { key: 'RECEIVED', label: 'Received', badge: 'bg-slate-100 text-slate-700' },
  { key: 'DIAGNOSING', label: 'Diagnosing', badge: 'bg-blue-100 text-blue-700' },
  { key: 'WAITING_FOR_PARTS', label: 'Waiting for Parts', badge: 'bg-amber-100 text-amber-700' },
  { key: 'REPAIRING', label: 'Repairing', badge: 'bg-indigo-100 text-indigo-700' },
  { key: 'READY_FOR_PICKUP', label: 'Ready for Pickup', badge: 'bg-emerald-100 text-emerald-700' },
  { key: 'DELIVERED', label: 'Delivered', badge: 'bg-teal-100 text-teal-700' },
]

interface RepairJob {
  id: string
  branchId: string
  branchName: string | null
  jobNumber: string
  customerId: string | null
  customerName: string | null
  customerPhone: string | null
  productId: string | null
  productName: string | null
  serialNumber: string | null
  vehicleDescription: string
  issueReported: string
  technicianId: string | null
  technicianName: string | null
  estimatedCost: string
  finalCost: string | null
  status: RepairStatus
  notes: string | null
  saleId: string | null
  createdAt: string
}

interface SparePartItem {
  id: string
  name: string
  sellingPrice: string
  specs?: { isSparePart?: boolean } | null
}

interface AssignedPart {
  id: string
  partName: string | null
  quantity: string
  unitPrice: string
}

export default function GaragePage() {
  const params = useParams<{ slug: string }>()
  const router = useRouter()
  const company = useCompany()
  const currency = company?.currency || 'LKR'
  const [jobs, setJobs] = useState<RepairJob[]>([])
  const [loading, setLoading] = useState(true)
  const [activeStatus, setActiveStatus] = useState<RepairStatus | 'ALL'>('ALL')
  const [search, setSearch] = useState('')
  const [showCreate, setShowCreate] = useState(false)
  const [selectedJob, setSelectedJob] = useState<(RepairJob & { parts?: AssignedPart[] }) | null>(null)
  const [spareParts, setSpareParts] = useState<SparePartItem[]>([])
  const [partId, setPartId] = useState('')
  const [partQty, setPartQty] = useState('1')
  const [creating, setCreating] = useState(false)
  const [form, setForm] = useState({
    vehicleDescription: '',
    serialNumber: '',
    issueReported: '',
    estimatedCost: '0',
    notes: '',
  })

  const fetchJobs = useCallback(async () => {
    setLoading(true)
    try {
      const qs = new URLSearchParams()
      if (activeStatus !== 'ALL') qs.set('status', activeStatus)
      if (search.trim()) qs.set('q', search.trim())
      const res = await fetch(`/api/ride-on/repair-jobs?${qs.toString()}`)
      const json = await res.json()
      if (res.ok) setJobs(json.data || [])
    } finally {
      setLoading(false)
    }
  }, [activeStatus, search])

  useEffect(() => {
    void fetchJobs()
  }, [fetchJobs])

  useEffect(() => {
    fetch('/api/items?pageSize=200')
      .then((r) => r.json())
      .then((d) => {
        const list = (d.data || []) as SparePartItem[]
        setSpareParts(list.filter((i) => i.specs?.isSparePart) || list)
      })
      .catch(() => {})
  }, [])

  async function openJobDetail(job: RepairJob) {
    const res = await fetch(`/api/ride-on/repair-jobs/${job.id}`)
    const json = await res.json()
    if (res.ok && json.data) {
      setSelectedJob({ ...job, parts: json.data.parts || [] })
    } else {
      setSelectedJob({ ...job, parts: [] })
    }
  }

  async function createJob(e: React.FormEvent) {
    e.preventDefault()
    if (!form.vehicleDescription.trim() || !form.issueReported.trim()) return
    setCreating(true)
    try {
      const res = await fetch('/api/ride-on/repair-jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          vehicleDescription: form.vehicleDescription,
          serialNumber: form.serialNumber || null,
          issueReported: form.issueReported,
          estimatedCost: Number(form.estimatedCost || 0),
          notes: form.notes || null,
        }),
      })
      if (res.ok) {
        setShowCreate(false)
        setForm({ vehicleDescription: '', serialNumber: '', issueReported: '', estimatedCost: '0', notes: '' })
        void fetchJobs()
      }
    } finally {
      setCreating(false)
    }
  }

  async function updateJobStatus(jobId: string, status: RepairStatus) {
    const res = await fetch(`/api/ride-on/repair-jobs/${jobId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    })
    if (res.ok) {
      void fetchJobs()
      if (selectedJob?.id === jobId) {
        setSelectedJob((prev) => (prev ? { ...prev, status } : null))
      }
    }
  }

  async function assignPart(e: React.FormEvent) {
    e.preventDefault()
    if (!selectedJob || !partId) return
    const res = await fetch(`/api/ride-on/repair-jobs/${selectedJob.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sparePartProductId: partId,
        quantity: Number(partQty || 1),
      }),
    })
    if (res.ok) {
      const json = await res.json()
      setSelectedJob((prev) =>
        prev ? { ...prev, parts: [...(prev.parts || []), json.data] } : null
      )
      setPartId('')
      setPartQty('1')
    }
  }

  const counts = useMemo(() => {
    const map: Record<string, number> = { ALL: jobs.length }
    for (const j of jobs) map[j.status] = (map[j.status] || 0) + 1
    return map
  }, [jobs])

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-2">
            <Wrench className="text-violet-600" size={24} />
            Repair &amp; Garage Service Board
          </h1>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            Track kids ride-on cars, e-bikes &amp; drone repairs, assign spare parts, and send ready jobs to POS checkout.
          </p>
        </div>
        <button
          onClick={() => setShowCreate(true)}
          className="px-4 py-2.5 bg-violet-600 hover:bg-violet-700 text-white rounded-xl font-semibold text-sm flex items-center gap-2"
        >
          <Plus size={16} /> New Repair Job
        </button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          {STATUS_TABS.map((t) => (
            <button
              key={t.key}
              onClick={() => setActiveStatus(t.key)}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                activeStatus === t.key
                  ? 'bg-violet-600 text-white'
                  : 'bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300 hover:bg-gray-200'
              }`}
            >
              {t.label} {activeStatus === 'ALL' && counts[t.key] ? `(${counts[t.key]})` : ''}
            </button>
          ))}
        </div>
        <div className="relative w-full sm:w-64">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search job #, serial, vehicle..."
            className="w-full pl-9 pr-3 py-2 text-sm rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800"
          />
        </div>
      </div>

      {loading ? (
        <div className="py-12 text-center text-sm text-gray-500">Loading repair jobs...</div>
      ) : jobs.length === 0 ? (
        <div className="py-16 text-center rounded-2xl border border-dashed border-gray-300 dark:border-gray-700">
          <p className="text-sm text-gray-500">No repair jobs found.</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {jobs.map((job) => (
            <div
              key={job.id}
              onClick={() => void openJobDetail(job)}
              className="cursor-pointer rounded-2xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-4 space-y-3 hover:border-violet-400 transition-colors"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-xs font-bold text-violet-600 dark:text-violet-400">{job.jobNumber}</span>
                <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200">
                  {job.status.replace(/_/g, ' ')}
                </span>
              </div>
              <div>
                <h3 className="font-semibold text-gray-900 dark:text-white text-sm">{job.vehicleDescription}</h3>
                {job.serialNumber && <p className="text-xs font-mono text-gray-500">SN: {job.serialNumber}</p>}
              </div>
              <p className="text-xs text-gray-600 dark:text-gray-300 line-clamp-2">{job.issueReported}</p>
              <div className="flex items-center justify-between pt-2 border-t border-gray-100 dark:border-gray-700 text-xs">
                <span className="text-gray-500">{job.customerName || 'Walk-in'}</span>
                <span className="font-mono font-semibold text-gray-900 dark:text-white">
                  Est. {currency} {Number(job.estimatedCost || 0).toFixed(2)}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}

      {showCreate && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <form onSubmit={createJob} className="bg-white dark:bg-gray-800 rounded-2xl max-w-md w-full p-6 space-y-4">
            <h2 className="text-lg font-bold">New Repair Job Card</h2>
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-semibold mb-1">Vehicle / Device Description *</label>
                <input
                  required
                  value={form.vehicleDescription}
                  onChange={(e) => setForm({ ...form, vehicleDescription: e.target.value })}
                  placeholder="e.g. 24V Kids Ride-On Jeep / 200W E-Bike"
                  className="w-full px-3 py-2 text-sm rounded-xl border border-gray-200 dark:border-gray-700 bg-transparent"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Chassis / Motor Serial Number</label>
                <input
                  value={form.serialNumber}
                  onChange={(e) => setForm({ ...form, serialNumber: e.target.value })}
                  placeholder="Optional serial number"
                  className="w-full px-3 py-2 text-sm rounded-xl border border-gray-200 dark:border-gray-700 bg-transparent font-mono"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Issue Reported *</label>
                <textarea
                  required
                  rows={3}
                  value={form.issueReported}
                  onChange={(e) => setForm({ ...form, issueReported: e.target.value })}
                  placeholder="Motor not spinning, battery charger fault..."
                  className="w-full px-3 py-2 text-sm rounded-xl border border-gray-200 dark:border-gray-700 bg-transparent"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Estimated Cost ({currency})</label>
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  value={form.estimatedCost}
                  onChange={(e) => setForm({ ...form, estimatedCost: e.target.value })}
                  className="w-full px-3 py-2 text-sm rounded-xl border border-gray-200 dark:border-gray-700 bg-transparent"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowCreate(false)} className="px-4 py-2 text-sm rounded-xl border border-gray-200 dark:border-gray-700">
                Cancel
              </button>
              <button type="submit" disabled={creating} className="px-4 py-2 text-sm rounded-xl bg-violet-600 text-white font-semibold">
                {creating ? 'Creating...' : 'Create Job'}
              </button>
            </div>
          </form>
        </div>
      )}

      {selectedJob && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-gray-800 rounded-2xl max-w-lg w-full p-6 space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-start justify-between gap-2">
              <div>
                <span className="font-mono text-xs font-bold text-violet-600">{selectedJob.jobNumber}</span>
                <h2 className="text-lg font-bold">{selectedJob.vehicleDescription}</h2>
                {selectedJob.serialNumber && <p className="text-xs font-mono text-gray-500">SN: {selectedJob.serialNumber}</p>}
              </div>
              <button onClick={() => setSelectedJob(null)} className="text-sm text-gray-500 hover:text-gray-800">Close</button>
            </div>

            <div className="space-y-1">
              <label className="text-xs font-semibold text-gray-500">Workflow Status</label>
              <div className="flex flex-wrap gap-1.5">
                {STATUS_TABS.filter((t) => t.key !== 'ALL').map((t) => (
                  <button
                    key={t.key}
                    onClick={() => void updateJobStatus(selectedJob.id, t.key as RepairStatus)}
                    className={`px-2.5 py-1 rounded-lg text-xs font-semibold ${
                      selectedJob.status === t.key
                        ? 'bg-violet-600 text-white'
                        : 'bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200'
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="p-3 rounded-xl bg-gray-50 dark:bg-gray-900/50 text-sm">
              <p className="text-xs font-semibold text-gray-500 mb-1">Issue Reported</p>
              <p>{selectedJob.issueReported}</p>
            </div>

            <div className="space-y-2">
              <h3 className="text-xs font-bold uppercase tracking-wider text-gray-500 flex items-center gap-1.5">
                <PackagePlus size={14} /> Spare Parts Used (Deducted from Branch Stock)
              </h3>
              {(selectedJob.parts || []).length > 0 ? (
                <div className="space-y-1">
                  {(selectedJob.parts || []).map((p) => (
                    <div key={p.id} className="flex justify-between text-xs bg-gray-50 dark:bg-gray-700/40 px-3 py-2 rounded-lg">
                      <span>{p.partName || 'Part'} × {p.quantity}</span>
                      <span className="font-mono">{currency} {(Number(p.quantity) * Number(p.unitPrice)).toFixed(2)}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-gray-400">No spare parts assigned yet.</p>
              )}

              <form onSubmit={assignPart} className="flex gap-2 pt-1">
                <select
                  value={partId}
                  onChange={(e) => setPartId(e.target.value)}
                  className="flex-1 px-2.5 py-1.5 text-xs rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900"
                >
                  <option value="">Select spare part...</option>
                  {spareParts.map((sp) => (
                    <option key={sp.id} value={sp.id}>
                      {sp.name} ({currency} {Number(sp.sellingPrice).toFixed(2)})
                    </option>
                  ))}
                </select>
                <input
                  type="number"
                  min={1}
                  step="1"
                  value={partQty}
                  onChange={(e) => setPartQty(e.target.value)}
                  className="w-16 px-2 py-1.5 text-xs rounded-lg border border-gray-200 dark:border-gray-700 bg-transparent"
                />
                <button type="submit" disabled={!partId} className="px-3 py-1.5 text-xs rounded-lg bg-gray-900 dark:bg-violet-600 text-white font-semibold disabled:opacity-50">
                  Add
                </button>
              </form>
            </div>

            {selectedJob.status === 'READY_FOR_PICKUP' && (
              <button
                onClick={() => router.push(`/c/${params.slug}/pos?repairJobId=${selectedJob.id}`)}
                className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-sm flex items-center justify-center gap-2"
              >
                <CheckCircle2 size={16} />
                Send to POS Checkout
                <ArrowRight size={15} />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
