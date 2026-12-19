'use client'
import React, { useState, useRef, useEffect, Suspense } from 'react'
import { createClient } from '@/lib/supabase/client'
import Link from 'next/link'
import { formatCurrency } from '@/lib/finance/formatters'
import { useSearchParams } from 'next/navigation'
import { detectBranch } from '@/lib/invoice-ai-parser'
import { inferCityFromAddress } from '@/lib/branches/branch-inference'
import { matchExistingSupplier, normalizeSupplierName, normalizeSupplierTaxNo, type SupplierMatchMethod } from '@/lib/gelen-fatura-supplier-matching'
import { matchCustomerForImport, type CustomerMatchCandidate } from '@/lib/customer-matching'
import {
  branchSourceLabel,
  computeRowState,
  resolveBranch,
  summarizeIssues,
  type BranchSource,
  type Issue,
  type PreviewImportStatus,
  type PreviewParseStatus,
  type PreviewRowStatus,
} from '@/lib/invoice-import/preview-row-state'
import { debugImport, maskName, maskTaxNo } from '@/lib/invoice-import/debug-log'

// ---- Yardımcı fonksiyonlar ----

function normalizeName(name: string): string {
  return name
    .toLocaleLowerCase('tr-TR')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[ıİ]/g, 'i')
    .replace(/[şŞ]/g, 's')
    .replace(/[ğĞ]/g, 'g')
    .replace(/[üÜ]/g, 'u')
    .replace(/[öÖ]/g, 'o')
    .replace(/[çÇ]/g, 'c')
    .replace(/\b(limited|ltd|sti|stı|sirketi|anonim|as|a s|sanayi|san|ticaret|tic|pazarlama|paz|ithalat|ihracat|insaat|ins|ve|co|corp)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizeLooseName(name: string): string {
  return normalizeName(name).replace(/\b\w\b/g, '').replace(/\s+/g, ' ').trim()
}

function normNo(s: string | null | undefined): string {
  return (s ?? '').replace(/\s/g, '').toUpperCase()
}

function normalizeInvoiceNo(value: string | null | undefined): string {
  return (value ?? '').toLocaleUpperCase('tr-TR').replace(/[^A-Z0-9]/g, '')
}

function normVkn(v: string | null | undefined): string {
  return (v ?? '').replace(/\D/g, '')
}

function amountsClose(a: number | null | undefined, b: number | null | undefined): boolean {
  if (a == null || b == null) return false
  return Math.abs(Number(a) - Number(b)) < 0.01
}

function namesStronglySimilar(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizeSupplierName(a)
  const nb = normalizeSupplierName(b)
  if (!na || !nb) return false
  if (na === nb) return true
  return na.length >= 8 && nb.length >= 8 && (na.includes(nb) || nb.includes(na))
}

function namesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizeName(a ?? '')
  const nb = normalizeName(b ?? '')
  if (!na || !nb) return false
  if (na === nb) return true
  const la = normalizeLooseName(na)
  const lb = normalizeLooseName(nb)
  if (!la || !lb) return false
  if (la === lb) return true
  return la.length >= 8 && lb.length >= 8 && (la.includes(lb) || lb.includes(la))
}

function findByName<T extends { full_name?: string | null; supplier_name?: string | null }>(
  rows: T[],
  name: string | null | undefined
): T | undefined {
  return rows.find(r => namesMatch(r.full_name ?? r.supplier_name, name))
}

type Sube = { id: string; ad: string }

// ════════════════════════════════════════════════════════
//  PDF FATURA IMPORT
// ════════════════════════════════════════════════════════

type PdfInvoiceItem = {
  urun_adi: string
  miktar: number
  birim: string
  birim_fiyat: number
  iskonto_orani: number
  iskonto_tutari: number
  kdv_orani: number
  kdv_tutari: number
  satir_toplam: number
}

type ParsedInvoice = {
  filename: string
  fatura_no: string | null
  fatura_tarihi: string | null
  vade_tarihi: string | null
  senaryo: string | null
  musteri_adi: string | null
  musteri_vkn: string | null
  musteri_adresi: string | null
  musteri_il?: string | null
  musteri_ilce?: string | null
  mal_hizmet_toplami: number | null
  kdv_matrahi: number | null
  kdv_tutari: number | null
  vergiler_dahil_toplam: number | null
  odenecek_tutar: number | null
  kalemler: PdfInvoiceItem[]
  banka_bilgileri: Array<{ iban: string; banka_adi?: string | null }>
  hata?: string | null
  parse_durumu?: 'temiz_parse' | 'manuel_kontrol_gerekli' | 'parse_hatasi'
  parse_uyarilari?: string[]
}

type PdfRowStatus = PreviewRowStatus

type PdfPreviewRow = ParsedInvoice & {
  rowStatus: PdfRowStatus
  parseStatus: PreviewParseStatus
  importStatus: PreviewImportStatus
  /** `computeRowState` çıktısı — gelen tarafla aynı sözleşme. */
  issues: Issue[]
  /** Müşteri eşleşmesi: giden tarafta `suspicious` kullanıcı seçimi bekler. */
  customerMatchStatus: 'existing' | 'new' | 'suspicious'
  duplicate: boolean
  parseFailed: boolean
  editedName: string
  editedVkn: string
  editedFaturaNo: string
  editedTarih: string
  editedVade: string
  editedTutar: string
  sube_id: string | null
  subeSource: BranchSource
  expanded: boolean
  customerMatchMessage?: string
  customerMatchCandidates?: CustomerMatchCandidate[]
  selectedCustomerId?: string | null
  forceNewCustomer?: boolean
}

/**
 * Giden fatura satırının durumunu güncel veriden yeniden hesaplar.
 *
 * Gelen taraftaki `recomputeIncomingRow` ile **aynı** `computeRowState`
 * fonksiyonunu kullanır; iki kopya kural seti kalmadı.
 */
function recomputeOutgoingRow(row: PdfPreviewRow): PdfPreviewRow {
  const state = computeRowState({
    direction: 'giden',
    faturaNo: row.editedFaturaNo || row.fatura_no,
    faturaTarihi: row.editedTarih || row.fatura_tarihi,
    toplamTutar: row.editedTutar !== '' ? Number(row.editedTutar) : row.odenecek_tutar,
    kalemler: row.kalemler,
    kdvMatrahi: row.kdv_matrahi,
    kdvTutari: row.kdv_tutari,
    karsiTarafAdi: row.editedName || row.musteri_adi,
    karsiTarafVkn: row.editedVkn || row.musteri_vkn,
    karsiTarafEslesme: row.customerMatchStatus,
    subeId: row.sube_id,
    duplicate: row.duplicate,
    parseFailed: row.parseFailed,
  })
  return {
    ...row,
    parseStatus: state.parseStatus,
    importStatus: state.importStatus,
    rowStatus: state.rowStatus,
    issues: state.issues,
    hata: state.issues.length > 0 ? summarizeIssues(state.issues) : null,
  }
}

function calcItemsSubtotal(items: PdfInvoiceItem[]): number {
  return Math.round(items.reduce((sum, item) => {
    const line = Number(item.satir_toplam)
    if (Number.isFinite(line) && line > 0) return sum + line
    return sum + (Number(item.miktar) || 0) * (Number(item.birim_fiyat) || 0)
  }, 0) * 100) / 100
}

function makeEmptyItem(idx: number): PdfInvoiceItem {
  return {
    urun_adi: `Kalem ${idx}`,
    miktar: 1,
    birim: 'adet',
    birim_fiyat: 0,
    iskonto_orani: 0,
    iskonto_tutari: 0,
    kdv_orani: 20,
    kdv_tutari: 0,
    satir_toplam: 0,
  }
}

type PdfStep = 'upload' | 'parsing' | 'preview' | 'importing' | 'done'

type PdfImportResult = {
  eklendi: number
  atilandi: number
  yeniMusteri: number
  toplamCihaz: number
  results: Array<{
    filename: string
    fatura_no: string
    musteri_adi: string
    status: 'eklendi' | 'atilandi' | 'hata'
    customer_id?: string
    invoice_id?: string
    cihaz_sayisi?: number
    musteri_yeni: boolean
    error?: string
  }>
}

function fmtAmt(v: number | null | undefined): string {
  if (v === null || v === undefined) return '—'
  return formatCurrency(v)
}

// ── Ürün Autocomplete ───────────────────────────────────────────
type UrunSuggestion = {
  id: string
  ad: string
  kdv_haric_fiyat: number | null
  birim: string | null
}

function UrunAutocomplete({
  value,
  onChange,
  onSelect,
  className = '',
}: {
  value: string
  onChange: (v: string) => void
  onSelect: (u: UrunSuggestion) => void
  className?: string
}) {
  const supabase = createClient()
  const [open, setOpen] = useState(false)
  const [suggestions, setSuggestions] = useState<UrunSuggestion[]>([])
  const [dropStyle, setDropStyle] = useState<React.CSSProperties>({})
  const inputRef = useRef<HTMLInputElement>(null)
  const dropRef = useRef<HTMLDivElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (
        inputRef.current && !inputRef.current.contains(e.target as Node) &&
        dropRef.current && !dropRef.current.contains(e.target as Node)
      ) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  function calcPos() {
    if (!inputRef.current) return
    const r = inputRef.current.getBoundingClientRect()
    const spaceBelow = window.innerHeight - r.bottom
    const up = spaceBelow < 220 && r.top > 220
    setDropStyle(up
      ? { position: 'fixed', bottom: window.innerHeight - r.top + 2, left: r.left, width: r.width, zIndex: 9999 }
      : { position: 'fixed', top: r.bottom + 2, left: r.left, width: r.width, zIndex: 9999 }
    )
  }

  function handleChange(v: string) {
    onChange(v)
    clearTimeout(timer.current)
    if (!v.trim()) { setSuggestions([]); setOpen(false); return }
    timer.current = setTimeout(async () => {
      const { data } = await supabase
        .from('urunler')
        .select('id, ad, kdv_haric_fiyat, birim')
        .eq('aktif', true)
        .ilike('ad', `%${v}%`)
        .limit(8)
      setSuggestions(data ?? [])
      calcPos()
      setOpen(true)
    }, 220)
  }

  return (
    <>
      <input
        ref={inputRef}
        value={value}
        onChange={e => handleChange(e.target.value)}
        onFocus={() => { if (suggestions.length > 0) { calcPos(); setOpen(true) } }}
        className={className}
        autoComplete="off"
      />
      {open && (
        <div
          ref={dropRef}
          style={dropStyle}
          className="bg-white dark:bg-gray-800 border rounded-lg shadow-xl max-h-52 overflow-y-auto"
        >
          {suggestions.length === 0 ? (
            <div className="px-3 py-2 text-xs text-gray-400">Sonuç bulunamadı, manuel giriş yapabilirsiniz</div>
          ) : (
            suggestions.map(u => (
              <button
                key={u.id}
                type="button"
                onMouseDown={e => { e.preventDefault(); onSelect(u); setOpen(false) }}
                className="w-full text-left px-3 py-2 text-xs hover:bg-gray-100 dark:hover:bg-gray-700 flex justify-between gap-2"
              >
                <span className="truncate">{u.ad}</span>
                {u.kdv_haric_fiyat != null && (
                  <span className="text-gray-400 whitespace-nowrap shrink-0">
                    {u.kdv_haric_fiyat.toLocaleString('tr-TR', { minimumFractionDigits: 2 })} ₺
                  </span>
                )}
              </button>
            ))
          )}
        </div>
      )}
    </>
  )
}

// ── Edit Modal ─────────────────────────────────────────────────
function PdfEditModal({
  row,
  rowIdx,
  subeler,
  customers,
  onSave,
  onClose,
}: {
  row: PdfPreviewRow
  rowIdx: number
  subeler: Sube[]
  customers: CustomerMatchCandidate[]
  onSave: (idx: number, updated: Partial<PdfPreviewRow>) => void
  onClose: () => void
}) {
  const [name, setName]       = useState(row.editedName)
  const [vkn, setVkn]         = useState(row.editedVkn)
  const [faturaNo, setFaturaNo] = useState(row.editedFaturaNo)
  const [tarih, setTarih]     = useState(row.editedTarih)
  const [vade, setVade]       = useState(row.editedVade)
  const [tutar, setTutar]     = useState(row.editedTutar)
  const [subeId, setSubeId]   = useState<string | null>(row.sube_id)
  const [adres, setAdres]     = useState(row.musteri_adresi ?? '')
  const [sehir, setSehir]     = useState(row.musteri_il ?? '')
  const [ilce, setIlce]       = useState(row.musteri_ilce ?? '')
  const [items, setItems]     = useState<PdfInvoiceItem[]>(row.kalemler?.length ? row.kalemler : [makeEmptyItem(1)])
  const [custDrop, setCustDrop] = useState(false)
  const custRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const handle = (e: MouseEvent) => {
      if (custRef.current && !custRef.current.contains(e.target as Node)) setCustDrop(false)
    }
    document.addEventListener('mousedown', handle)
    return () => document.removeEventListener('mousedown', handle)
  }, [])

  // Kalem toplamı değişince Ödenecek Tutar'ı otomatik güncelle
  useEffect(() => {
    const total = Math.round(items.reduce((s, k) => s + Number(k.miktar) * Number(k.birim_fiyat), 0) * 100) / 100
    if (!tutar && total > 0) setTutar(String(total))
  }, [items, tutar])

  const filteredCust = name.length >= 1
    ? customers.filter(c => (c.full_name ?? '').toLowerCase().includes(name.toLowerCase())).slice(0, 8)
    : []

  function pickCustomer(c: CustomerMatchCandidate) {
    setName(c.full_name ?? '')
    setVkn(c.tax_number ?? '')
    setAdres(c.address ?? adres)
    setCustDrop(false)
  }

  const cleanItems = items
    .filter(k => k.urun_adi.trim())
    .map(k => ({
      ...k,
      miktar: Number(k.miktar) || 1,
      birim_fiyat: Number(k.birim_fiyat) || 0,
      satir_toplam: Number(k.satir_toplam) || Math.round((Number(k.miktar) || 1) * (Number(k.birim_fiyat) || 0) * 100) / 100,
    }))
  const finalTutar = tutar || (cleanItems.length > 0 ? String(calcItemsSubtotal(cleanItems)) : '')

  // Kalan eksikler kaydetmeden ÖNCE modal içinde gösterilir.
  const liveState = computeRowState({
    direction: 'giden',
    faturaNo,
    faturaTarihi: tarih,
    toplamTutar: finalTutar !== '' ? Number(finalTutar) : null,
    kalemler: cleanItems,
    kdvMatrahi: row.kdv_matrahi,
    kdvTutari: row.kdv_tutari,
    karsiTarafAdi: name,
    karsiTarafVkn: vkn,
    karsiTarafEslesme: row.customerMatchStatus,
    subeId,
    duplicate: row.duplicate,
    parseFailed: false,
  })

  function handleSave() {
    onSave(rowIdx, {
      editedName: name,
      editedVkn: vkn,
      editedFaturaNo: faturaNo,
      editedTarih: tarih,
      editedVade: vade,
      editedTutar: finalTutar,
      musteri_adi: name,
      musteri_vkn: vkn,
      fatura_no: faturaNo,
      fatura_tarihi: tarih,
      vade_tarihi: vade || null,
      odenecek_tutar: finalTutar ? Number(finalTutar) : row.odenecek_tutar,
      kalemler: cleanItems,
      sube_id: subeId,
      subeSource: subeId === row.sube_id ? row.subeSource : 'manual',
      musteri_adresi: adres || null,
      musteri_il: sehir || null,
      musteri_ilce: ilce || null,
    })
    onClose()
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div className="bg-white dark:bg-gray-800 rounded-xl shadow-2xl w-full max-w-4xl mx-4 overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b bg-gray-50 dark:bg-gray-700">
          <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Fatura Düzenle</h3>
          <button onClick={onClose} className="text-gray-400 dark:text-gray-500 hover:text-gray-600 text-lg leading-none">×</button>
        </div>
        <div className="p-5 space-y-4 max-h-[75vh] overflow-y-auto">
          {liveState.issues.length > 0 ? (
            <div className="rounded-lg border border-orange-200 bg-orange-50 px-4 py-3">
              <div className="mb-1 text-xs font-semibold text-orange-900">
                Kalan eksikler ({liveState.issues.filter(i => i.severity === 'blocking').length} engelleyici)
              </div>
              <IssueList issues={liveState.issues} />
            </div>
          ) : (
            <div className="rounded-lg border border-green-200 bg-green-50 px-4 py-2 text-xs font-medium text-green-800">
              Eksik yok — kaydedince satır içe aktarılabilir olacak.
            </div>
          )}

          {/* Müşteri unvanı + autocomplete */}
          <div ref={custRef} className="relative">
            <label className="text-xs font-medium text-gray-600 dark:text-gray-300">Müşteri Unvanı</label>
            <input
              value={name}
              onChange={e => { setName(e.target.value); setCustDrop(true) }}
              onFocus={() => setCustDrop(true)}
              className="mt-1 w-full border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#C8102E]"
            />
            {custDrop && filteredCust.length > 0 && (
              <div className="absolute z-10 w-full bg-white dark:bg-gray-800 border rounded-lg shadow-lg mt-1 max-h-40 overflow-y-auto">
                {filteredCust.map(c => (
                  <button key={c.id} type="button" onMouseDown={() => pickCustomer(c)}
                    className="w-full text-left px-3 py-2 text-sm hover:bg-gray-50 border-b last:border-0">
                    <div className="font-medium text-gray-900 dark:text-gray-100">{c.full_name}</div>
                    {c.tax_number && <div className="text-xs text-gray-400 dark:text-gray-500 font-mono">{c.tax_number}</div>}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* VKN + Fatura No */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-medium text-gray-600 dark:text-gray-300">Müşteri VKN</label>
              <input value={vkn} onChange={e => setVkn(e.target.value)}
                className="mt-1 w-full border rounded-lg px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-[#C8102E]" />
            </div>
            <div>
              <label className="text-xs font-medium text-gray-600 dark:text-gray-300">Fatura No</label>
              <input value={faturaNo} onChange={e => setFaturaNo(e.target.value)}
                className="mt-1 w-full border rounded-lg px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-[#C8102E]" />
            </div>
          </div>

          <div>
            <label className="text-xs font-medium text-gray-600 dark:text-gray-300">Müşteri Adresi</label>
            <textarea
              value={adres}
              onChange={e => setAdres(e.target.value)}
              rows={2}
              className="mt-1 w-full border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#C8102E]"
            />
          </div>

          <div className={'grid grid-cols-2 gap-3'}>
            <label className={'text-xs'}>Şehir<input value={sehir} onChange={e => setSehir(e.target.value)} className={'mt-1 w-full border rounded-lg px-3 py-2 text-sm'} /></label>
            <label className={'text-xs'}>İlçe<input value={ilce} onChange={e => setIlce(e.target.value)} className={'mt-1 w-full border rounded-lg px-3 py-2 text-sm'} /></label>
          </div>

          {/* Tarihler */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-medium text-gray-600 dark:text-gray-300">Fatura Tarihi</label>
              <input type="date" value={tarih} onChange={e => setTarih(e.target.value)}
                className="mt-1 w-full border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#C8102E]" />
            </div>
            <div>
              <label className="text-xs font-medium text-gray-600 dark:text-gray-300">Vade Tarihi</label>
              <input type="date" value={vade} onChange={e => setVade(e.target.value)}
                className="mt-1 w-full border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#C8102E]" />
            </div>
          </div>

          {/* Tutar + Şube */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-medium text-gray-600 dark:text-gray-300">Ödenecek Tutar (₺)</label>
              <input type="number" value={tutar} onChange={e => setTutar(e.target.value)} step="0.01" min="0"
                className="mt-1 w-full border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#C8102E]" />
            </div>
            <div>
              <label className="text-xs font-medium text-gray-600 dark:text-gray-300">Şube</label>
              <select value={subeId ?? ''} onChange={e => setSubeId(e.target.value || null)}
                className="mt-1 w-full border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#C8102E] bg-white dark:bg-gray-800">
                <option value="">— Seçin</option>
                {subeler.map(s => <option key={s.id} value={s.id}>{s.ad}</option>)}
              </select>
            </div>
          </div>

          <div className="border rounded-lg">
            <div className="flex items-center justify-between px-3 py-2 bg-gray-50 dark:bg-gray-700 border-b rounded-t-lg">
              <span className="text-xs font-semibold text-gray-700 dark:text-gray-200">Kalemler</span>
              <button type="button" onClick={() => setItems(prev => [...prev, makeEmptyItem(prev.length + 1)])}
                className="text-xs px-2 py-1 rounded bg-white dark:bg-gray-800 border hover:bg-gray-100">
                Kalem Ekle
              </button>
            </div>
            <div className="divide-y">
              {items.map((item, itemIdx) => (
                <div key={itemIdx} className="grid grid-cols-12 gap-2 p-3 items-end">
                  <div className="col-span-7">
                    <label className="text-[11px] text-gray-500">Açıklama</label>
                    <UrunAutocomplete
                      value={item.urun_adi}
                      onChange={v => setItems(prev => prev.map((k, i) => i === itemIdx ? { ...k, urun_adi: v } : k))}
                      onSelect={u => setItems(prev => prev.map((k, i) => i === itemIdx ? {
                        ...k,
                        urun_adi: u.ad,
                        birim: u.birim ?? 'Adet',
                        birim_fiyat: u.kdv_haric_fiyat ?? k.birim_fiyat,
                        kdv_orani: 20,
                        satir_toplam: Math.round((Number(k.miktar) || 1) * (u.kdv_haric_fiyat ?? 0) * 1.2 * 100) / 100,
                      } : k))}
                      className="mt-1 w-full border rounded px-2 py-1 text-xs"
                    />
                  </div>
                  <div className="col-span-1">
                    <label className="text-[11px] text-gray-500">Miktar</label>
                    <input type="number" step="0.01" value={item.miktar}
                      onChange={e => {
                        const miktar = Number(e.target.value)
                        setItems(prev => prev.map((k, i) => i === itemIdx ? {
                          ...k, miktar,
                          satir_toplam: Math.round(miktar * Number(k.birim_fiyat) * 100) / 100,
                        } : k))
                      }}
                      className="mt-1 w-full border rounded px-2 py-1 text-xs" />
                  </div>
                  <div className="col-span-1">
                    <label className="text-[11px] text-gray-500">Birim</label>
                    <input value={item.birim} onChange={e => setItems(prev => prev.map((k, i) => i === itemIdx ? { ...k, birim: e.target.value } : k))}
                      className="mt-1 w-full border rounded px-2 py-1 text-xs" />
                  </div>
                  <div className="col-span-1">
                    <label className="text-[11px] text-gray-500">Birim Fiyat</label>
                    <input type="number" step="0.01" value={item.birim_fiyat}
                      onChange={e => {
                        const birim_fiyat = Number(e.target.value)
                        setItems(prev => prev.map((k, i) => i === itemIdx ? {
                          ...k, birim_fiyat,
                          satir_toplam: Math.round(Number(k.miktar) * birim_fiyat * 100) / 100,
                        } : k))
                      }}
                      className="mt-1 w-full border rounded px-2 py-1 text-xs" />
                  </div>
                  <div className="col-span-1">
                    <label className="text-[11px] text-gray-500">Tutar</label>
                    <input readOnly value={(Math.round(Number(item.miktar) * Number(item.birim_fiyat) * 100) / 100).toFixed(2)}
                      className="mt-1 w-full border rounded px-2 py-1 text-xs bg-gray-50 dark:bg-gray-700 text-gray-600 dark:text-gray-300 cursor-not-allowed" />
                  </div>
                  <button type="button" onClick={() => setItems(prev => prev.filter((_, i) => i !== itemIdx))}
                    className="col-span-1 text-red-500 text-xs border rounded px-2 py-1 hover:bg-red-50">
                    Sil
                  </button>
                </div>
              ))}
            </div>
          </div>

          {items.length > 0 && (
            <div className="text-xs text-gray-400 dark:text-gray-500 text-right">
              Toplam: <span className="font-medium text-gray-700 dark:text-gray-200">
                {(Math.round(items.reduce((s, k) => s + Number(k.miktar) * Number(k.birim_fiyat), 0) * 100) / 100).toLocaleString('tr-TR', { minimumFractionDigits: 2 })} ₺
              </span> ({items.length} kalem)
            </div>
          )}
        </div>
        <div className="flex gap-3 px-5 py-4 border-t bg-gray-50 dark:bg-gray-700">
          <button onClick={handleSave}
            className="flex-1 bg-[#C8102E] text-white py-2 rounded-lg text-sm font-medium hover:bg-[#a50d26]">
            Kaydet
          </button>
          <button onClick={onClose}
            className="px-5 py-2 border rounded-lg text-sm text-gray-600 dark:text-gray-300 hover:bg-gray-100">
            İptal
          </button>
        </div>
      </div>
    </div>
  )
}

function PdfFaturaImport() {
  const supabase = createClient()
  const fileRef = useRef<HTMLInputElement>(null)
  const [step, setStep] = useState<PdfStep>('upload')
  const [error, setError] = useState('')
  const [previewRows, setPreviewRows] = useState<PdfPreviewRow[]>([])
  const [importResult, setImportResult] = useState<PdfImportResult | null>(null)
  const [subeler, setSubeler] = useState<Sube[]>([])
  const [globalSubeId, setGlobalSubeId] = useState<string | null>(null)
  const [editRowIdx, setEditRowIdx] = useState<number | null>(null)
  const [customers, setCustomers] = useState<CustomerMatchCandidate[]>([])

  // Şubeleri yükle ve Erzincan Merkez'i varsayılan yap
  useEffect(() => {
    supabase.from('subeler').select('id, ad').order('ad').then(({ data }: { data: any; error: any }) => {
      if (data) {
        setSubeler(data as Sube[])
        const erzincan = (data as Sube[]).find(s => s.ad === 'Erzincan Merkez')
        if (erzincan) setGlobalSubeId(erzincan.id)
      }
    })
    supabase.from('customers').select('id, full_name, tax_number, tc_kimlik, address').eq('is_active', true).order('full_name')
      .then(({ data }: { data: any; error: any }) => { if (data) setCustomers(data as any[]) })
  }, [])

  async function handleFile(file: File) {
    const lowerName = file.name.toLowerCase()
    if (!lowerName.endsWith('.zip') && !lowerName.endsWith('.pdf')) {
      setError('Yalnızca PDF veya ZIP dosyası yükleyebilirsiniz.')
      return
    }
    const MAX_FILE_SIZE = 4 * 1024 * 1024
    if (file.size > MAX_FILE_SIZE) {
      setError(`Dosya çok büyük (${(file.size / 1024 / 1024).toFixed(1)}MB). Maksimum 4MB yüklenebilir. Daha küçük ZIP dosyaları deneyin.`)
      return
    }
    setStep('parsing')
    setError('')

    try {
      // ── Dosyayı API'ye gönder, parse et ────────────────────────
      const fd = new FormData()
      fd.append('file', file)
      fd.append('mode', 'satis')
      fd.append('batch', 'true')
      const res = await fetch('/api/v1/invoices/parse', { method: 'POST', body: fd })
      if (!res.ok) {
        let errorMessage = 'Fatura parse edilemedi'
        try {
          const errorText = await res.text()
          try { errorMessage = JSON.parse(errorText).error || errorMessage } catch { errorMessage = errorText.substring(0, 200) || `Sunucu hatası: ${res.status}` }
        } catch { errorMessage = `Sunucu hatası: ${res.status}` }
        throw new Error(errorMessage)
      }
      const envelope = await res.json()
      const data = envelope.data

      const invoices: ParsedInvoice[] = data.invoices ?? []
      if (invoices.length === 0) {
        throw new Error('Geçerli fatura bulunamadı.')
      }

      // ── Mevcut fatura no ve müşteri bilgilerini çek ───────────
      const [{ data: invData }, { data: custData }] = await Promise.all([
        supabase.from('invoices').select('invoice_number, invoice_date, total_amount').eq('invoice_type', 'satis'),
        supabase.from('customers').select('id, full_name, tax_number, tc_kimlik, address'),
      ])
      const KOKLU_VKN = '5830028164'

      const existingNos   = new Set((invData ?? []).map((i: any) => normNo(i.invoice_number)))
      const customersForMatch = (custData ?? []) as CustomerMatchCandidate[]

      const preview: PdfPreviewRow[] = invoices.map(inv => {
        const invoiceNo = normNo(inv.fatura_no)
        const itemCount = inv.kalemler?.length ?? 0
        const duplicate = !!invoiceNo && existingNos.has(invoiceNo)

        const name = inv.musteri_adi ?? ''
        const vkn  = normVkn(inv.musteri_vkn)
        // Köklü'nün kendi VKN'si müşteri olarak okunduysa eşleştirme yapılmaz;
        // satır yeni müşteri olarak işaretlenip kullanıcıya bırakılır.
        const customerMatch = vkn === KOKLU_VKN
          ? { status: 'new' as const, candidates: [] as CustomerMatchCandidate[], message: 'Yeni müşteri oluşturulacak' }
          : matchCustomerForImport(customersForMatch, { name, taxNo: vkn, address: inv.musteri_adresi })

        const customerMatchStatus: PdfPreviewRow['customerMatchStatus'] =
          customerMatch.status === 'matched' ? 'existing'
          : customerMatch.status === 'suspicious' ? 'suspicious'
          : 'new'

        const parseFailed = !inv.fatura_no && !inv.fatura_tarihi && !inv.odenecek_tutar && itemCount === 0

        // Giden faturada şube MÜŞTERİ adresinden çözülür; bu doğru kaynaktır
        // (faturayı kesen birim müşterinin bağlı olduğu şubedir).
        const branch = resolveBranch({
          adres: inv.musteri_adresi ?? null,
          il: inv.musteri_il ?? null,
          branches: subeler,
          globalSubeId,
        }, 'giden')
        inv.musteri_il = branch.city ?? inv.musteri_il ?? null

        const base: PdfPreviewRow = {
          ...inv,
          hata: null,
          rowStatus: 'eklenecek',
          parseStatus: 'clean',
          importStatus: 'importable',
          issues: [],
          customerMatchStatus,
          duplicate,
          parseFailed,
          customerMatchMessage: customerMatch.message,
          customerMatchCandidates: customerMatch.candidates,
          selectedCustomerId: customerMatch.status === 'matched' ? customerMatch.customer.id : null,
          forceNewCustomer: customerMatch.status === 'new',
          editedName: inv.musteri_adi ?? '',
          editedVkn: inv.musteri_vkn ?? '',
          editedFaturaNo: inv.fatura_no ?? '',
          editedTarih: inv.fatura_tarihi ?? '',
          editedVade: inv.vade_tarihi ?? '',
          editedTutar: inv.odenecek_tutar != null ? String(inv.odenecek_tutar) : '',
          sube_id: branch.subeId,
          subeSource: branch.source,
          expanded: false,
        }

        const row = recomputeOutgoingRow(base)
        debugImport('[satis row-state]', {
          invoice_no: inv.fatura_no ?? null,
          customer_match_status: customerMatchStatus,
          duplicate,
          row_status: row.rowStatus,
          import_status: row.importStatus,
          issue_codes: row.issues.map(issue => issue.code),
          branch_source: branch.source,
          customer_name_masked: maskName(name),
          customer_tax_masked: maskTaxNo(inv.musteri_vkn),
        })
        return row
      })

      setPreviewRows(preview)
      setStep('preview')
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      setError(msg)
      setStep('upload')
    }
  }

  async function handleImport() {
    setStep('importing')
    setError('')
    try {
      // Yalnız `importStatus === 'importable'` satırlar gönderilir. Şüpheli
      // müşteri eşleşmesi artık satır bazlı blocking bir issue; eskiden tüm
      // import'u tek bir uyarıyla durduruyordu.
      const rowsToSend = previewRows
        .filter(r => r.importStatus === 'importable')
        .map(r => ({
          filename:       r.filename,
          fatura_no:      r.editedFaturaNo.trim() || (r.fatura_no ?? ''),
          fatura_tarihi:  r.editedTarih || r.fatura_tarihi,
          vade_tarihi:    r.editedVade || r.vade_tarihi || null,
          senaryo:        r.senaryo ?? null,
          musteri_adi:    r.editedName.trim() || (r.musteri_adi ?? 'Bilinmiyor'),
          musteri_vkn:    r.editedVkn.trim() || r.musteri_vkn || null,
          musteri_adresi: r.musteri_adresi ?? null,
          musteri_il:     r.musteri_il ?? null,
          musteri_ilce:   r.musteri_ilce ?? null,
          kdv_matrahi:    r.kdv_matrahi ?? null,
          kdv_tutari:     r.kdv_tutari ?? null,
          odenecek_tutar: r.editedTutar ? parseFloat(r.editedTutar) : (r.odenecek_tutar ?? null),
          kalemler:       r.kalemler ?? [],
          banka_bilgileri: r.banka_bilgileri ?? [],
          sube_id:        r.sube_id ?? null,
          customer_id:     r.selectedCustomerId ?? null,
          force_new_customer: r.forceNewCustomer === true,
        }))

      if (rowsToSend.length === 0) {
        setError('İçe aktarılabilir satır yok. Eksikleri giderin.')
        setStep('preview')
        return
      }

      const res = await fetch('/api/pdf-fatura-save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rows: rowsToSend }),
      })
      if (!res.ok) {
        let errorMessage = 'Kayıt hatası'
        try {
          const errorText = await res.text()
          try { errorMessage = JSON.parse(errorText).error || errorMessage } catch { errorMessage = errorText.substring(0, 200) || `Sunucu hatası: ${res.status}` }
        } catch { errorMessage = `Sunucu hatası: ${res.status}` }
        throw new Error(errorMessage)
      }
      const data = await res.json()
      const failedKeys = new Set<string>((data.results ?? [])
        .filter((result: PdfImportResult['results'][number]) => result.status === 'hata')
        .map((result: PdfImportResult['results'][number]) => `${result.filename}\u0000${result.fatura_no}`))
      setPreviewRows(previous => previous.filter(row =>
        failedKeys.has(`${row.filename}\u0000${row.editedFaturaNo.trim() || (row.fatura_no ?? '')}`)
      ))

      const dupCount = previewRows.length - rowsToSend.length
      setImportResult({ ...data, atilandi: (data.atilandi ?? 0) + dupCount })
      setStep('done')
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      setError(msg)
      setStep('preview')
    }
  }

  /**
   * **Tek mutasyon kapısı** (giden taraf). Gelen taraftaki `updateRows` ile
   * aynı sözleşme: değiştir, sonra `computeRowState` ile yeniden hesapla.
   */
  function updateRows(mutate: (row: PdfPreviewRow, index: number) => PdfPreviewRow) {
    setPreviewRows(prev => prev.map((row, index) => recomputeOutgoingRow(mutate(row, index))))
  }

  function toggleExpand(idx: number) {
    setPreviewRows(prev => prev.map((r, i) => i === idx ? { ...r, expanded: !r.expanded } : r))
  }

  function removeRow(idx: number) {
    setPreviewRows(prev => prev.filter((_, i) => i !== idx))
  }

  function resetAll() {
    setStep('upload')
    setPreviewRows([])
    setImportResult(null)
    setError('')
  }

  function applyGlobalSube(subeId: string | null) {
    setGlobalSubeId(subeId)
    // Eskiden yalnız `sube_id` yazılıyor, durum hiç güncellenmiyordu: şube
    // seçilse bile "Şube seçiniz" hatası satırda kalıyordu.
    updateRows(row => row.duplicate
      ? row
      : { ...row, sube_id: subeId, subeSource: subeId ? 'global' : 'none' })
  }

  function setRowSube(idx: number, subeId: string | null) {
    updateRows((row, index) => index === idx
      ? { ...row, sube_id: subeId, subeSource: subeId ? 'manual' : 'none' }
      : row)
  }

  function chooseExistingCustomer(idx: number, customer: CustomerMatchCandidate) {
    updateRows((row, i) => i === idx ? {
      ...row,
      customerMatchStatus: 'existing',
      selectedCustomerId: customer.id,
      forceNewCustomer: false,
      customerMatchMessage: `Mevcut müşteri seçildi: ${customer.full_name ?? 'İsimsiz müşteri'}`,
    } : row)
  }

  function chooseNewCustomer(idx: number) {
    updateRows((row, i) => i === idx ? {
      ...row,
      customerMatchStatus: 'new',
      selectedCustomerId: null,
      forceNewCustomer: true,
      customerMatchMessage: 'Yeni müşteri olarak eklenecek',
    } : row)
  }

  function saveEdit(idx: number, updated: Partial<PdfPreviewRow>) {
    updateRows((r, i) => {
      if (i !== idx) return r
      const merged = { ...r, ...updated, parseFailed: false }
      if (merged.duplicate) return merged
      // Müşteri eşleştirmesini yeni ad/VKN ile tazele; durum hesaplaması
      // `recomputeOutgoingRow` tarafından yapılır.
      const customerMatch = matchCustomerForImport(customers, {
        name: merged.editedName.trim(),
        taxNo: normVkn(merged.editedVkn),
        address: merged.musteri_adresi,
      })
      merged.customerMatchMessage = customerMatch.message
      merged.customerMatchCandidates = customerMatch.candidates
      if (customerMatch.status === 'matched') {
        merged.customerMatchStatus = 'existing'
        merged.selectedCustomerId = customerMatch.customer.id
        merged.forceNewCustomer = false
      } else if (customerMatch.status === 'suspicious') {
        merged.customerMatchStatus = 'suspicious'
        merged.selectedCustomerId = null
        merged.forceNewCustomer = false
      } else {
        merged.customerMatchStatus = 'new'
        merged.selectedCustomerId = null
        merged.forceNewCustomer = true
      }
      return merged
    })
  }

  // ── Adım 1: Upload ────────────────────────────────────────────
  if (step === 'upload') {
    return (
      <div className="p-6 max-w-2xl mx-auto space-y-5">
        <div className="bg-blue-50 border border-blue-200 rounded-xl px-4 py-3 text-sm text-blue-800 space-y-1">
          <div className="font-semibold">e-Fatura PDF dosyaları otomatik parse edilir.</div>
          <div className="text-blue-600 text-xs">
            Çekilecek bilgiler: Fatura No · Tarih · Vade · Müşteri · VKN · Tutarlar · Kalemler · IBAN
          </div>
        </div>
        <div
          onClick={() => fileRef.current?.click()}
          onDrop={e => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) handleFile(f) }}
          onDragOver={e => e.preventDefault()}
          className="border-2 border-dashed border-gray-300 dark:border-gray-600 rounded-xl p-12 text-center cursor-pointer hover:border-[#C8102E] hover:bg-red-50 transition-colors"
        >
          <input ref={fileRef} type="file" accept=".zip,.pdf" className="hidden"
            onChange={e => { const f = e.target.files?.[0]; if (f) handleFile(f); e.target.value = '' }} />
          <div className="space-y-2">
            <div className="w-12 h-12 bg-gray-100 dark:bg-gray-700 rounded-full flex items-center justify-center mx-auto">
              <svg className="w-6 h-6 text-gray-400 dark:text-gray-500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M9 13h6m-3-3v6m5 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
              </svg>
            </div>
            <p className="text-sm font-medium text-gray-700 dark:text-gray-300">ZIP veya PDF dosyası seçin ya da sürükleyin</p>
            <p className="text-xs text-gray-400 dark:text-gray-500">Tek fatura için PDF, çoklu fatura için ZIP</p>
          </div>
        </div>
        {error && <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-4 py-3">{error}</p>}
      </div>
    )
  }

  // ── Parse ediliyor ────────────────────────────────────────────
  if (step === 'parsing') {
    return (
      <div className="p-6 flex items-center justify-center min-h-64">
        <div className="text-center space-y-4">
          <div className="w-14 h-14 border-4 border-[#C8102E] border-t-transparent rounded-full animate-spin mx-auto" />
          <p className="text-gray-700 dark:text-gray-300 font-medium">PDF'ler analiz ediliyor...</p>
          <p className="text-sm text-gray-400 dark:text-gray-500">Fatura okunuyor, lütfen bekleyin.</p>
        </div>
      </div>
    )
  }

  // ── Adım 2: Önizleme ──────────────────────────────────────────
  if (step === 'preview') {
    // Sayaçlar tek kaynaktan (`rowStatus`) türetilir; bir satır iki karta birden sayılmaz.
    const countBy = (status: PdfRowStatus) => previewRows.filter(r => r.rowStatus === status).length
    const eklenecek   = countBy('eklenecek')
    const yeniMusteri = countBy('yeni_musteri')
    const supheli     = countBy('supheli_eslesme')
    const duplicate   = countBy('duplicate')
    const eksikBilgi  = countBy('eksik_bilgi')
    const hatali      = countBy('hata')
    const importableCount = previewRows.filter(r => r.importStatus === 'importable').length
    const toplamTutar = previewRows
      .filter(r => r.importStatus === 'importable')
      .reduce((s, r) => s + (r.editedTutar ? parseFloat(r.editedTutar) : (r.odenecek_tutar ?? 0)), 0)

    const erzincanSube = subeler.find(s => s.ad === 'Erzincan Merkez')
    const istanbulSube = subeler.find(s => s.ad === 'İstanbul Şube')

    return (
      <div className="p-6 space-y-4 max-w-6xl mx-auto overflow-x-hidden">
        {/* Header */}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <button onClick={resetAll} className="text-sm text-gray-500 dark:text-gray-400 hover:text-gray-700">← Geri</button>
            <span className="text-gray-300">/</span>
            <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">Önizleme ve Onay</h2>
            <span className="text-xs text-gray-400 dark:text-gray-500">{previewRows.length} PDF</span>
          </div>
          <button
            onClick={handleImport}
            disabled={importableCount === 0}
            className="bg-[#C8102E] text-white px-5 py-2 rounded-lg text-sm font-semibold hover:bg-[#a50d26] disabled:opacity-40"
          >
            İçe Aktar ({importableCount})
          </button>
        </div>

        {/* Özet */}
        <div className="grid grid-cols-7 gap-3">
          <div className="bg-green-50 border border-green-200 rounded-lg p-3">
            <div className="text-xs text-green-600 font-medium">Müşteri Mevcut</div>
            <div className="text-2xl font-bold text-green-700">{eklenecek}</div>
            <div className="text-xs text-green-600">eklenecek</div>
          </div>
          <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-3">
            <div className="text-xs text-yellow-700 font-medium">Yeni Müşteri</div>
            <div className="text-2xl font-bold text-yellow-700">{yeniMusteri}</div>
            <div className="text-xs text-yellow-600">oluşturulacak</div>
          </div>
          <div className="bg-orange-50 border border-orange-200 rounded-lg p-3">
            <div className="text-xs text-orange-700 font-medium">Şüpheli Eşleşme</div>
            <div className="text-2xl font-bold text-orange-700">{supheli}</div>
            <div className="text-xs text-orange-600">karar bekliyor</div>
          </div>
          <div className="bg-gray-100 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg p-3">
            <div className="text-xs text-gray-500 dark:text-gray-400 font-medium">Duplicate</div>
            <div className="text-2xl font-bold text-gray-500 dark:text-gray-400">{duplicate}</div>
            <div className="text-xs text-gray-400 dark:text-gray-500">atlanacak</div>
          </div>
          <div className="bg-amber-50 border border-amber-200 rounded-lg p-3">
            <div className="text-xs text-amber-700 font-medium">Eksik Bilgi</div>
            <div className="text-2xl font-bold text-amber-700">{eksikBilgi}</div>
            <div className="text-xs text-amber-600">tamamlanmalı</div>
          </div>
          <div className="bg-red-50 border border-red-200 rounded-lg p-3">
            <div className="text-xs text-red-600 font-medium">Parse Hatası</div>
            <div className="text-2xl font-bold text-red-600">{hatali}</div>
            <div className="text-xs text-red-500">okunamadı</div>
          </div>
          <div className="bg-white dark:bg-gray-800 border rounded-lg p-3">
            <div className="text-xs text-gray-500 dark:text-gray-400 font-medium">Eklenecek Tutar</div>
            <div className="text-lg font-bold text-gray-900 dark:text-gray-100">{fmtAmt(toplamTutar)}</div>
          </div>
        </div>

        {/* Global Şube Seçici */}
        <div className="bg-blue-50 border border-blue-200 rounded-xl px-4 py-3 flex flex-wrap items-center gap-3">
          <span className="text-sm font-medium text-blue-800">Tüm Faturalara Şube:</span>
          <select
            value={globalSubeId ?? ''}
            onChange={e => applyGlobalSube(e.target.value || null)}
            className="border border-blue-300 rounded-lg px-3 py-1.5 text-sm bg-white dark:bg-gray-800 focus:outline-none focus:ring-2 focus:ring-[#C8102E]"
          >
            <option value="">— Şube seçin</option>
            {subeler.map(s => <option key={s.id} value={s.id}>{s.ad}</option>)}
          </select>
          <span className="text-blue-400 text-xs">veya hızlı:</span>
          {erzincanSube && (
            <button onClick={() => applyGlobalSube(erzincanSube.id)}
              className="text-xs bg-blue-100 hover:bg-blue-200 text-blue-800 px-3 py-1.5 rounded-lg font-medium transition-colors">
              Tümünü Erzincan'a Ata
            </button>
          )}
          {istanbulSube && (
            <button onClick={() => applyGlobalSube(istanbulSube.id)}
              className="text-xs bg-blue-100 hover:bg-blue-200 text-blue-800 px-3 py-1.5 rounded-lg font-medium transition-colors">
              Tümünü İstanbul'a Ata
            </button>
          )}
        </div>

        {error && <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-4 py-3">{error}</p>}

        {/* Satır listesi */}
        <div className="bg-white dark:bg-gray-800 border rounded-xl overflow-x-auto max-w-full">
          <table className="w-full min-w-[900px] table-fixed text-sm">
            <colgroup>
              <col className="w-24" />
              <col className="w-48" />
              <col className="w-28" />
              <col className="w-24" />
              <col className="w-24" />
              <col className="w-36" />
              <col className="w-20" />
              <col className="w-16" />
              <col className="w-28" />
              <col className="w-14" />
              <col className="w-20" />
              <col className="w-10" />
            </colgroup>
            <thead className="bg-gray-50 dark:bg-gray-700 border-b">
              <tr>
                <th className="text-left px-4 py-3 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase w-28">Durum</th>
                <th className="text-left px-4 py-3 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase">Müşteri Adı</th>
                <th className="text-left px-4 py-3 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase">Fatura No</th>
                <th className="text-left px-4 py-3 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase">Tarih</th>
                <th className="text-left px-4 py-3 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase w-28">Şube</th>
                <th className="text-left px-4 py-3 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase">Şehir</th>
                <th className="text-right px-4 py-3 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase">Kalem</th>
                <th className="text-right px-4 py-3 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase">Tutar</th>
                <th className="px-4 py-3 w-8" />
                <th className="px-4 py-3 w-8" />
                <th className="px-4 py-3 w-8" />
              </tr>
            </thead>
            <tbody>
              {previewRows.map((row, idx) => {
                const isDup  = row.rowStatus === 'duplicate'
                const isYeni = row.rowStatus === 'yeni_musteri'
                const isSupheli = row.issues.some(i => i.code === 'AMBIGUOUS_CUSTOMER_MATCH')
                const isHata = row.rowStatus === 'hata'
                const isEksik = row.rowStatus === 'eksik_bilgi'
                // Duplicate dışındaki her satırda düzeltme kontrolleri açıktır.
                const editable = !isDup

                const rowBg = isDup  ? 'bg-gray-50 dark:bg-gray-700 opacity-60'
                  : isHata ? 'bg-red-50'
                  : isSupheli ? 'bg-orange-50'
                  : isEksik ? 'bg-amber-50'
                  : isYeni ? 'bg-yellow-50'
                  : 'bg-white dark:bg-gray-800'

                const badge = isDup
                  ? <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-medium bg-gray-200 text-gray-600 dark:text-gray-300">Duplicate</span>
                  : isHata
                  ? <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-medium bg-red-100 text-red-700 border border-red-200">Parse Hatası</span>
                  : isSupheli
                  ? <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-medium bg-orange-100 text-orange-800 border border-orange-200">Şüpheli Eşleşme</span>
                  : isEksik
                  ? <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-medium bg-amber-100 text-amber-800 border border-amber-200">Eksik Bilgi</span>
                  : isYeni
                  ? <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-medium bg-yellow-100 text-yellow-800 border border-yellow-200">Yeni Müşteri</span>
                  : <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-medium bg-green-100 text-green-800 border border-green-200">Eklenecek</span>

                const subeAutoLabel = row.sube_id ? branchSourceLabel(row.subeSource) : null

                return (
                  <React.Fragment key={idx}>
                    <tr className={`${rowBg} border-t`}>
                      <td className="px-3 py-2.5 overflow-hidden">{badge}</td>
                      <td className="px-3 py-2.5 overflow-hidden">
                        <span className="text-gray-900 dark:text-gray-100 font-medium">
                          {row.editedName || <span className="text-gray-400 dark:text-gray-500 italic">Bilinmiyor</span>}
                        </span>
                        {(row.editedVkn || row.musteri_vkn) && (
                          <div className="text-xs text-gray-400 dark:text-gray-500 font-mono">{row.editedVkn || row.musteri_vkn}</div>
                        )}
                        {row.customerMatchMessage && !isDup && (
                          <div className={`text-xs mt-0.5 ${isSupheli ? 'text-orange-700' : isYeni ? 'text-yellow-700' : 'text-green-700'}`}>
                            {row.customerMatchMessage}
                          </div>
                        )}
                        {isSupheli && (
                          <div className="mt-2 space-y-1">
                            <button
                              onClick={() => chooseNewCustomer(idx)}
                              className="text-xs bg-[#C8102E] text-white px-2 py-1 rounded-md hover:bg-[#a50d26] mr-2"
                            >
                              Yeni müşteri
                            </button>
                            {(row.customerMatchCandidates ?? []).map(candidate => (
                              <button
                                key={candidate.id}
                                onClick={() => chooseExistingCustomer(idx, candidate)}
                                className="text-xs bg-white border border-orange-300 text-orange-800 px-2 py-1 rounded-md hover:bg-orange-100 mr-2"
                                title={candidate.address ?? undefined}
                              >
                                Bağla: {candidate.full_name}
                              </button>
                            ))}
                          </div>
                        )}
                        {/* Tüm eksikler birlikte listelenir; biri diğerini EZMEZ. */}
                        <IssueList issues={row.issues} compact />
                      </td>
                      <td className="px-4 py-2.5 font-mono text-xs text-gray-700 dark:text-gray-300">
                        {row.editedFaturaNo || row.fatura_no || <span className="text-gray-400 dark:text-gray-500">—</span>}
                      </td>
                      <td className="px-4 py-2.5 text-gray-600 dark:text-gray-300 whitespace-nowrap text-xs">
                        <div>{row.editedTarih || row.fatura_tarihi || '—'}</div>
                        {(row.editedVade || row.vade_tarihi) && (
                          <div className="text-gray-400 dark:text-gray-500">vade: {row.editedVade || row.vade_tarihi}</div>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-xs text-gray-600 dark:text-gray-300">
                        {editable ? (
                          <>
                            <select
                              value={row.sube_id ?? ''}
                              onChange={e => setRowSube(idx, e.target.value || null)}
                              className="w-full min-w-0 text-xs border rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-[#C8102E] bg-white dark:bg-gray-800"
                            >
                              <option value="">— Şube seçin</option>
                              {subeler.map(s => <option key={s.id} value={s.id}>{s.ad}</option>)}
                            </select>
                            {subeAutoLabel && (
                              <div className="mt-1 truncate text-[11px] text-blue-700" title={subeAutoLabel}>{subeAutoLabel}</div>
                            )}
                          </>
                        ) : (
                          <span className="text-gray-300">—</span>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-xs text-gray-600 dark:text-gray-300">{row.musteri_il || '—'}</td>
                      <td className="px-4 py-2.5 text-right text-gray-600 dark:text-gray-300">
                        {row.kalemler?.length ?? 0}
                      </td>
                      <td className={`px-4 py-2.5 text-right font-semibold ${isDup ? 'text-gray-400 dark:text-gray-500' : 'text-gray-900 dark:text-gray-100'}`}>
                        {row.editedTutar ? fmtAmt(parseFloat(row.editedTutar)) : fmtAmt(row.odenecek_tutar)}
                      </td>
                      <td className="px-2 py-2.5 text-center">
                        {(row.kalemler?.length ?? 0) > 0 && (
                          <button
                            onClick={() => toggleExpand(idx)}
                            className="text-gray-400 dark:text-gray-500 hover:text-gray-600 text-xs"
                            title="Kalemleri göster"
                          >
                            {row.expanded ? '▲' : '▼'}
                          </button>
                        )}
                      </td>
                      <td className="px-2 py-2.5 text-center">
                        <button
                          onClick={() => setEditRowIdx(idx)}
                          className="text-gray-400 dark:text-gray-500 hover:text-blue-500 transition-colors"
                          title="Düzenle"
                        >
                          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                              d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                          </svg>
                        </button>
                      </td>
                      <td className="px-2 py-2.5 text-center">
                        <button
                          onClick={() => removeRow(idx)}
                          className="text-gray-300 hover:text-red-500 transition-colors text-base leading-none"
                          title="Listeden kaldır"
                        >
                          ×
                        </button>
                      </td>
                    </tr>
                    {row.expanded && (row.kalemler?.length ?? 0) > 0 && (
                      <tr className={`${rowBg} border-t border-dashed`}>
                      <td colSpan={12} className="px-6 pb-3 pt-1">
                          <div className="w-full overflow-x-auto bg-white dark:bg-gray-800 border rounded-lg">
                            <table className="min-w-full text-xs">
                              <thead className="bg-gray-50 dark:bg-gray-700 border-b">
                                <tr>
                                  <th className="text-left px-3 py-2 text-gray-500 dark:text-gray-400">#</th>
                                  <th className="text-left px-3 py-2 text-gray-500 dark:text-gray-400">Ürün / Hizmet</th>
                                  <th className="text-right px-3 py-2 text-gray-500 dark:text-gray-400">Miktar</th>
                                  <th className="text-left px-3 py-2 text-gray-500 dark:text-gray-400">Birim</th>
                                  <th className="text-right px-3 py-2 text-gray-500 dark:text-gray-400">Birim Fiyat</th>
                                  <th className="text-right px-3 py-2 text-gray-500 dark:text-gray-400">İskonto</th>
                                  <th className="text-right px-3 py-2 text-gray-500 dark:text-gray-400">KDV %</th>
                                  <th className="text-right px-3 py-2 text-gray-500 dark:text-gray-400">KDV Tutarı</th>
                                  <th className="text-right px-3 py-2 text-gray-500 dark:text-gray-400">Satır Toplam</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y">
                                {(row.kalemler ?? []).map((k, ki) => (
                                  <tr key={ki} className="hover:bg-gray-50">
                                    <td className="px-3 py-1.5 text-gray-400 dark:text-gray-500">{ki + 1}</td>
                                    <td className="px-3 py-1.5 max-w-[200px] truncate text-gray-800 dark:text-gray-200" title={k.urun_adi}>{k.urun_adi}</td>
                                    <td className="px-3 py-1.5 text-right text-gray-700 dark:text-gray-300">{k.miktar}</td>
                                    <td className="px-3 py-1.5 text-gray-500 dark:text-gray-400">{k.birim}</td>
                                    <td className="px-3 py-1.5 text-right text-gray-700 dark:text-gray-300">{fmtAmt(k.birim_fiyat)}</td>
                                    <td className="px-3 py-1.5 text-right text-orange-600">
                                      {k.iskonto_tutari > 0
                                        ? `${k.iskonto_orani > 0 ? `%${k.iskonto_orani} ` : ''}${fmtAmt(k.iskonto_tutari)}`
                                        : <span className="text-gray-300">—</span>}
                                    </td>
                                    <td className="px-3 py-1.5 text-right text-gray-600 dark:text-gray-300">%{k.kdv_orani}</td>
                                    <td className="px-3 py-1.5 text-right text-gray-600 dark:text-gray-300">{fmtAmt(k.kdv_tutari)}</td>
                                    <td className="px-3 py-1.5 text-right font-medium text-gray-900 dark:text-gray-100">{fmtAmt(k.satir_toplam)}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                )
              })}
            </tbody>
          </table>
        </div>

        <div className="flex gap-3 pb-4">
          <button
            onClick={handleImport}
            disabled={eklenecek + yeniMusteri === 0}
            className="flex-1 bg-[#C8102E] text-white py-3 rounded-lg font-semibold hover:bg-[#a50d26] disabled:opacity-40"
          >
            İçe Aktar ({eklenecek + yeniMusteri} fatura)
          </button>
          <button onClick={resetAll} className="px-8 py-3 border rounded-lg text-sm text-gray-600 dark:text-gray-300 hover:bg-gray-50">
            İptal
          </button>
        </div>

        {/* Edit Modal */}
        {editRowIdx !== null && (
          <PdfEditModal
            row={previewRows[editRowIdx]}
            rowIdx={editRowIdx}
            subeler={subeler}
            customers={customers}
            onSave={saveEdit}
            onClose={() => setEditRowIdx(null)}
          />
        )}
      </div>
    )
  }

  // ── Kaydediliyor ──────────────────────────────────────────────
  if (step === 'importing') {
    return (
      <div className="p-6 flex items-center justify-center min-h-64">
        <div className="text-center space-y-4">
          <div className="w-14 h-14 border-4 border-[#C8102E] border-t-transparent rounded-full animate-spin mx-auto" />
          <p className="text-gray-700 dark:text-gray-300 font-medium">Faturalar kaydediliyor...</p>
          <p className="text-sm text-gray-400 dark:text-gray-500">Lütfen bekleyin, sayfayı kapatmayın.</p>
        </div>
      </div>
    )
  }

  // ── Adım 3: Sonuç ────────────────────────────────────────────
  if (step === 'done' && importResult) {
    const { eklendi, atilandi, yeniMusteri, toplamCihaz, results } = importResult
    const eklenenler = results.filter(r => r.status === 'eklendi')
    const hatalılar  = results.filter(r => r.status === 'hata')
    return (
      <div className="p-6 max-w-3xl mx-auto space-y-5">
        <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">İçe Aktarma Sonucu</h2>
        <div className="grid grid-cols-5 gap-3">
          <div className="bg-green-50 border border-green-200 rounded-xl p-4 text-center">
            <div className="text-2xl font-bold text-green-700">{eklendi}</div>
            <div className="text-xs text-green-600 mt-1 font-medium">Fatura Eklendi</div>
          </div>
          <div className="bg-orange-50 border border-orange-200 rounded-xl p-4 text-center">
            <div className="text-2xl font-bold text-orange-700">{toplamCihaz ?? 0}</div>
            <div className="text-xs text-orange-600 mt-1 font-medium">Cihaz Eklendi</div>
          </div>
          <div className="bg-blue-50 border border-blue-200 rounded-xl p-4 text-center">
            <div className="text-2xl font-bold text-blue-700">{yeniMusteri}</div>
            <div className="text-xs text-blue-600 mt-1 font-medium">Yeni Müşteri</div>
          </div>
          <div className="bg-gray-100 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-xl p-4 text-center">
            <div className="text-2xl font-bold text-gray-500 dark:text-gray-400">{atilandi}</div>
            <div className="text-xs text-gray-500 dark:text-gray-400 mt-1 font-medium">Atlandı</div>
          </div>
          <div className="bg-red-50 border border-red-200 rounded-xl p-4 text-center">
            <div className="text-2xl font-bold text-red-600">{hatalılar.length}</div>
            <div className="text-xs text-red-500 mt-1 font-medium">Hatalı</div>
          </div>
        </div>

        {eklenenler.length > 0 && (
          <div className="bg-white dark:bg-gray-800 border rounded-xl overflow-hidden">
            <div className="px-4 py-3 bg-gray-50 dark:bg-gray-700 border-b">
              <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Eklenen Faturalar</h3>
            </div>
            <div className="divide-y max-h-64 overflow-y-auto">
              {eklenenler.map((r, i) => (
                <div key={i} className="flex items-center justify-between px-4 py-2.5">
                  <div>
                    <span className="text-sm font-medium text-gray-900 dark:text-gray-100">{r.musteri_adi}</span>
                    {r.musteri_yeni && (
                      <span className="ml-2 text-xs bg-yellow-100 text-yellow-700 px-1.5 py-0.5 rounded-full">Yeni Müşteri</span>
                    )}
                    <div className="text-xs text-gray-400 dark:text-gray-500 font-mono">{r.fatura_no}</div>
                  </div>
                  <div className="flex gap-2">
                    {r.invoice_id && (
                      <Link href={`/cari-hesap/faturalar/${r.invoice_id}`} className="text-xs text-[#C8102E] hover:underline font-medium">
                        Fatura →
                      </Link>
                    )}
                    {r.customer_id && (
                      <Link href={`/customers/${r.customer_id}`} className="text-xs text-gray-400 dark:text-gray-500 hover:text-gray-700">
                        Müşteri →
                      </Link>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {hatalılar.length > 0 && (
          <div className="bg-white dark:bg-gray-800 border border-red-200 rounded-xl overflow-hidden">
            <div className="px-4 py-3 bg-red-50 border-b border-red-200">
              <h3 className="text-sm font-semibold text-red-800">Hatalı Kayıtlar</h3>
            </div>
            <div className="divide-y max-h-40 overflow-y-auto">
              {hatalılar.map((r, i) => (
                <div key={i} className="px-4 py-2.5">
                  <div className="text-sm text-red-700 font-mono">{r.fatura_no || r.filename}</div>
                  <div className="text-xs text-red-500">{r.error}</div>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="flex gap-3">
          {hatalılar.length > 0 && (
            <button onClick={() => { setImportResult(null); setStep('preview') }}
              className="px-8 py-3 border border-red-300 rounded-lg text-sm font-medium text-red-700 hover:bg-red-50">
              Yalnızca Hatalıları Yeniden Dene
            </button>
          )}
          <Link href="/cari-hesap/faturalar"
            className="flex-1 bg-[#C8102E] text-white py-3 rounded-lg font-semibold hover:bg-[#a50d26] text-center">
            Faturalara Git
          </Link>
          <button onClick={resetAll} className="px-8 py-3 border rounded-lg text-sm text-gray-600 dark:text-gray-300 hover:bg-gray-50">
            Yeni Import
          </button>
        </div>
      </div>
    )
  }

  return null
}

// ════════════════════════════════════════════════════════
//  GELEN FATURA PDF IMPORT
// ════════════════════════════════════════════════════════

const GIDER_KATEGORILERI = [
  'Yangın Tüpü Parça & Malzeme',
  'Gaz & Dolum Malzemesi',
  'Hammadde',
  'Market / Gıda',
  'İnternet / İletişim',
  'Elektrik',
  'Doğalgaz',
  'Su',
  'Enerji Gideri',
  'Kira',
  'Yakıt / Akaryakıt',
  'Kargo / Nakliye',
  'Araç Gideri',
  'Vergi / Resmi',
  'Ofis / Kırtasiye',
  'Belgelendirme',
  'Elektronik / Teknik',
  'Reklam / Tanıtım',
  'Muhasebe / Denetim',
  'Genel Gider',
]

const DEFAULT_GIDER_KATEGORI = 'Genel Gider'

function suggestIncomingExpenseCategory(supplierName: string | null | undefined): string | null {
  const name = normalizeName(supplierName ?? '')
  if (!name) return null

  if (name.includes('migros') || /\bbim\b/.test(name) || name.includes('a101') || /\bsok\b/.test(name) || name.includes('carrefour') || name.includes('market') || name.includes('gida')) return 'Market / Gıda'
  if (name.includes('turknet') || name.includes('ttnet') || name.includes('turk telekom') || name.includes('turkcell') || name.includes('vodafone') || name.includes('superonline') || name.includes('internet')) return 'İnternet / İletişim'
  if (name.includes('ck bogazici') || name.includes('bogazici elektrik') || name.includes('enerjisa') || /\bedas\b/.test(name) || /\bepas\b/.test(name) || name.includes('ayedas') || name.includes('baskent elektrik') || name.includes('ckbogazici')) return 'Elektrik'
  if (name.includes('igdas') || name.includes('gazdas') || name.includes('aksa gaz') || name.includes('erzingaz') || name.includes('bursagaz') || name.includes('dogalgaz')) return 'Doğalgaz'
  if (/\biski\b/.test(name) || /\baski\b/.test(name) || /\beski\b/.test(name) || /\bmeski\b/.test(name)) return 'Su'
  if (name.includes('opet') || name.includes('shell') || /\bbp\b/.test(name) || name.includes('total') || name.includes('petrol') || name.includes('akaryakit') || name.includes('lukoil')) return 'Yakıt / Akaryakıt'
  if (name.includes('kargo') || name.includes('nakliye') || name.includes('yurtici') || name.includes('aras') || /\bmng\b/.test(name) || /\bptt\b/.test(name) || name.includes('surat') || /\bups\b/.test(name) || name.includes('fedex') || name.includes('hepsijet') || name.includes('d fast') || name.includes('dfast')) return 'Kargo / Nakliye'
  if (name.includes('yangin') || name.includes('sondurme')) return 'Yangın Tüpü Parça & Malzeme'
  if (name.includes('gaz dolum') || name.includes('azot') || name.includes('semihler') || name.includes('demir celik')) return 'Gaz & Dolum Malzemesi'
  if (name.includes('basinc') || name.includes('delta') || name.includes('celik') || name.includes('metal') || /\bsac\b/.test(name) || name.includes('kaynak')) return 'Hammadde'
  if (name.includes('nemacert') || name.includes('turkak') || name.includes('kalibrasyon') || name.includes('belgelen') || name.includes('sertifika') || /\btse\b/.test(name) || /\biso\b/.test(name)) return 'Belgelendirme'
  if (name.includes('robot') || name.includes('elektronik') || name.includes('sensor') || name.includes('arduino') || name.includes('robotzade')) return 'Elektronik / Teknik'
  if (name.includes('reklam') || name.includes('matbaa') || name.includes('basim') || name.includes('tabela') || name.includes('kartvizit')) return 'Reklam / Tanıtım'
  if (name.includes('muhasebe') || name.includes('mali musavir') || /\bsmmm\b/.test(name) || /\bymm\b/.test(name) || name.includes('denetim')) return 'Muhasebe / Denetim'
  if (name.includes('enerji')) return 'Enerji Gideri'
  if (name.includes('noter') || name.includes('vergi')) return 'Vergi / Resmi'
  if (name.includes('kira') || name.includes('gayrimenkul')) return 'Kira'
  return null
}

type GelenPdfItem = {
  urun_adi: string
  urun_kodu?: string | null
  miktar: number
  birim: string
  birim_fiyat: number
  iskonto_orani: number
  iskonto_tutari: number
  kdv_orani: number
  kdv_tutari: number
  satir_toplam: number
}

type GelenParsedInvoice = {
  filename: string
  fatura_no: string | null
  fatura_tarihi: string | null
  vade_tarihi: string | null
  senaryo: string | null
  satici_adi: string | null
  satici_vkn: string | null
  tedarikci_adres?: string | null
  tedarikci_il?: string | null
  /**
   * Gelen faturada **alıcı Köklü'dür**: bu alanlar bizim adresimizi taşır ve
   * şube çözümlemesinin birincil kaynağıdır. Tedarikçinin ili şube tespitinde
   * kullanılmaz.
   */
  musteri_adi?: string | null
  musteri_vkn?: string | null
  musteri_adresi?: string | null
  musteri_il?: string | null
  kdv_matrahi: number | null
  kdv_tutari: number | null
  odenecek_tutar: number | null
  kalemler: GelenPdfItem[]
  banka_bilgileri: Array<{ iban: string; banka_adi?: string | null }>
  gider_kategorisi: string
  bakiye_notu: string | null
  hata?: string | null
}

type GelenPdfRowStatus = PreviewRowStatus
type GelenSupplierMatchStatus = 'existing' | 'new' | 'suspicious'
type GelenDuplicateStatus = 'duplicate' | 'not_duplicate'
type GelenParseStatus = PreviewParseStatus
type GelenImportStatus = PreviewImportStatus
type GelenPrimaryPreviewStatus = 'duplicate' | 'parse_error' | 'eksik_bilgi' | 'manual_review' | 'existing_supplier' | 'new_supplier'
type GelenPreviewFilter = GelenPrimaryPreviewStatus | null

type GelenSupplierForMatch = {
  id: string | null
  name: string | null
  taxNo: string | number | null
  source: 'invoice' | 'manual'
  table: 'invoices' | 'tedarikciler'
  nameColumn: 'supplier_name' | 'firma_adi'
  taxColumn: 'supplier_tax_no' | 'vergi_no'
}

type GelenSupplierMatchSourceResponse = {
  sources: {
    invoices: {
      table: 'invoices'
      nameColumn: 'supplier_name'
      taxColumn: 'supplier_tax_no'
      query: string
      count: number
    }
    manualSuppliers: {
      table: 'tedarikciler'
      nameColumn: 'firma_adi'
      taxColumn: 'vergi_no'
      query: string
      count: number
      error?: string | null
    }
  }
  suppliers: GelenSupplierForMatch[]
  existingInvoices: ExistingIncomingInvoice[]
}

type GelenPdfPreviewRow = GelenParsedInvoice & {
  rowStatus: GelenPdfRowStatus
  supplierMatchMethod: SupplierMatchMethod
  supplierMatchMessage: string
  supplierMatchStatus: GelenSupplierMatchStatus
  duplicateStatus: GelenDuplicateStatus
  parseStatus: GelenParseStatus
  importStatus: GelenImportStatus
  /** `computeRowState` çıktısı — satırda gösterilen tüm eksiklerin kaynağı. */
  issues: Issue[]
  duplicateMatchedBy: string
  categorySuggestion: string | null
  /** Kategori AI/öneri ile gerçekten belirlendi mi, yoksa varsayılan mı? */
  kategoriKesin: boolean
  /** Parse hattı bu dosyadan kullanılabilir hiçbir alan çıkaramadı. */
  parseFailed: boolean
  editedName: string
  editedVkn: string
  editedFaturaNo: string
  editedTarih: string
  editedVade: string
  editedTutar: string
  editedKategori: string
  sube_id: string | null
  /** Şubenin nasıl atandığı; "otomatik" etiketi bundan türetilir. */
  subeSource: BranchSource
  expanded: boolean
}

/**
 * Satır durumunu **güncel veriden** yeniden hesaplar.
 *
 * Her kullanıcı eylemi (şube, kategori, toplu atama, Düzenle modalı) bu
 * fonksiyondan geçer. "critical_error ise dokunma" türü erken dönüş YOKTUR —
 * eksikler giderildiğinde satır kendiliğinden `importable` olur.
 */
function recomputeIncomingRow(row: GelenPdfPreviewRow): GelenPdfPreviewRow {
  const state = computeRowState({
    direction: 'gelen',
    faturaNo: row.editedFaturaNo || row.fatura_no,
    faturaTarihi: row.editedTarih || row.fatura_tarihi,
    toplamTutar: row.editedTutar !== '' ? Number(row.editedTutar) : row.odenecek_tutar,
    kalemler: row.kalemler,
    kdvMatrahi: row.kdv_matrahi,
    kdvTutari: row.kdv_tutari,
    karsiTarafAdi: row.editedName || row.satici_adi,
    karsiTarafVkn: row.editedVkn || row.satici_vkn,
    karsiTarafEslesme: row.supplierMatchStatus,
    subeId: row.sube_id,
    kategori: row.editedKategori,
    kategoriKesin: row.kategoriKesin,
    duplicate: row.duplicateStatus === 'duplicate',
    parseFailed: row.parseFailed,
  })
  return {
    ...row,
    parseStatus: state.parseStatus,
    importStatus: state.importStatus,
    rowStatus: state.rowStatus,
    issues: state.issues,
    hata: state.issues.length > 0 ? summarizeIssues(state.issues) : null,
  }
}

type GelenPdfStep = 'upload' | 'parsing' | 'preview' | 'importing' | 'done'

type GelenPdfImportResult = {
  eklendi: number
  atilandi: number
  yeniTedarikci: number
  kategoriOzet: Record<string, number>
  results: Array<{
    filename: string
    fatura_no: string
    satici_adi: string
    status: 'eklendi' | 'atilandi' | 'hata'
    invoice_id?: string
    tedarikci_yeni: boolean
    gider_kategorisi: string
    error?: string
  }>
}

type ExistingIncomingInvoice = {
  id: string
  invoice_number: string | null
  supplier_name: string | null
  supplier_tax_no: string | number | null
  invoice_date: string | null
  total_amount: number | null
}

/**
 * Satırın tek rozeti. `rowStatus` zaten `computeRowState`'ten geldiği için burada
 * yalnız gösterim eşlemesi yapılır — ikinci bir durum kaynağı oluşmaz.
 */
function getPrimaryPreviewStatus(row: GelenPdfPreviewRow): GelenPrimaryPreviewStatus {
  switch (row.rowStatus) {
    case 'duplicate':      return 'duplicate'
    case 'hata':           return 'parse_error'
    case 'eksik_bilgi':    return 'eksik_bilgi'
    case 'manuel_kategori': return 'manual_review'
    case 'yeni_tedarikci': return 'new_supplier'
    default:               return 'existing_supplier'
  }
}

/**
 * Kategori atar ve durumu yeniden hesaplar.
 *
 * Eskiden bu fonksiyon `parseStatus === 'critical_error'` ise erken dönüyordu;
 * satırın kalıcı olarak kilitlenmesinin sebebi buydu. Artık erken dönüş yok.
 */
function applyIncomingCategory(row: GelenPdfPreviewRow, category: string): GelenPdfPreviewRow {
  const kategoriKesin = category !== DEFAULT_GIDER_KATEGORI || row.categorySuggestion === category
  return recomputeIncomingRow({ ...row, editedKategori: category, kategoriKesin })
}

/**
 * Satırın eksiklerini listeler.
 *
 * Tek bir mesaj alanı yerine liste kullanılır: şube eksikliği tarih/kalem
 * hatasının üzerine YAZILMAZ, ikisi birlikte görünür.
 */
function IssueList({ issues, compact = false }: { issues: Issue[]; compact?: boolean }) {
  if (issues.length === 0) return null
  const blocking = issues.filter(i => i.severity === 'blocking')
  const warnings = issues.filter(i => i.severity === 'warning')
  const tooltip = issues.map(i => `• ${i.message}`).join('\n')

  if (compact) {
    return (
      <div className="mt-0.5 space-y-0.5" title={tooltip}>
        {blocking.slice(0, 2).map((issue, i) => (
          <div key={`b${i}`} className="break-words text-xs leading-snug text-red-600">{issue.message}</div>
        ))}
        {blocking.length > 2 && (
          <div className="text-xs leading-snug text-red-500">+{blocking.length - 2} eksik daha</div>
        )}
        {blocking.length === 0 && warnings.slice(0, 1).map((issue, i) => (
          <div key={`w${i}`} className="break-words text-xs leading-snug text-orange-600">{issue.message}</div>
        ))}
      </div>
    )
  }

  return (
    <ul className="space-y-1">
      {issues.map((issue, i) => (
        <li
          key={i}
          className={`text-xs leading-snug ${issue.severity === 'blocking' ? 'text-red-700' : 'text-orange-700'}`}
        >
          <span className="font-semibold">{issue.severity === 'blocking' ? 'Eksik' : 'Uyarı'}:</span>{' '}
          {issue.message}
        </li>
      ))}
    </ul>
  )
}

function GelenPdfEditModal({
  row,
  rowIdx,
  subeler,
  onSave,
  onClose,
}: {
  row: GelenPdfPreviewRow
  rowIdx: number
  subeler: Sube[]
  onSave: (idx: number, updated: Partial<GelenPdfPreviewRow>) => void
  onClose: () => void
}) {
  const [name, setName] = useState(row.editedName)
  const [vkn, setVkn] = useState(row.editedVkn)
  const [faturaNo, setFaturaNo] = useState(row.editedFaturaNo)
  const [tarih, setTarih] = useState(row.editedTarih)
  const [vade, setVade] = useState(row.editedVade)
  const [tutar, setTutar] = useState(row.editedTutar)
  const [kategori, setKategori] = useState(row.editedKategori)
  const [subeId, setSubeId] = useState<string | null>(row.sube_id)
  const [adres, setAdres] = useState(row.tedarikci_adres ?? '')
  const [items, setItems] = useState<GelenPdfItem[]>(row.kalemler?.length ? row.kalemler : [makeEmptyItem(1)])

  const cleanItems = items
    .filter(k => k.urun_adi.trim())
    .map(k => ({
      ...k,
      miktar: Number(k.miktar) || 1,
      birim_fiyat: Number(k.birim_fiyat) || 0,
      satir_toplam: Number(k.satir_toplam) || Math.round((Number(k.miktar) || 1) * (Number(k.birim_fiyat) || 0) * 100) / 100,
    }))
  const finalTutar = tutar || (cleanItems.length > 0 ? String(calcItemsSubtotal(cleanItems)) : '')

  // Modal, kaydetmeden ÖNCE kalan eksikleri gösterir; kullanıcı neyi düzelteceğini
  // kapatmadan görür.
  const liveState = computeRowState({
    direction: 'gelen',
    faturaNo,
    faturaTarihi: tarih,
    toplamTutar: finalTutar !== '' ? Number(finalTutar) : null,
    kalemler: cleanItems,
    kdvMatrahi: row.kdv_matrahi,
    kdvTutari: row.kdv_tutari,
    karsiTarafAdi: name,
    karsiTarafVkn: vkn,
    karsiTarafEslesme: row.supplierMatchStatus,
    subeId,
    kategori,
    kategoriKesin: kategori !== DEFAULT_GIDER_KATEGORI || row.categorySuggestion === kategori,
    duplicate: row.duplicateStatus === 'duplicate',
    parseFailed: false,
  })

  function handleSave() {
    onSave(rowIdx, {
      editedName: name,
      editedVkn: vkn,
      editedFaturaNo: faturaNo,
      editedTarih: tarih,
      editedVade: vade,
      editedTutar: finalTutar,
      editedKategori: kategori,
      kategoriKesin: kategori !== DEFAULT_GIDER_KATEGORI || row.categorySuggestion === kategori,
      satici_adi: name,
      satici_vkn: vkn,
      fatura_no: faturaNo,
      fatura_tarihi: tarih,
      vade_tarihi: vade || null,
      odenecek_tutar: finalTutar ? Number(finalTutar) : row.odenecek_tutar,
      kalemler: cleanItems,
      sube_id: subeId,
      subeSource: subeId === row.sube_id ? row.subeSource : 'manual',
      tedarikci_adres: adres || null,
      // Kullanıcı elle düzelttiyse satır artık "okunamadı" değildir.
      parseFailed: false,
    })
    onClose()
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div className="bg-white dark:bg-gray-800 rounded-xl shadow-2xl w-full max-w-4xl mx-4 overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b bg-gray-50 dark:bg-gray-700">
          <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Gelen Fatura Düzenle</h3>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-lg leading-none">×</button>
        </div>
        <div className="p-5 space-y-4 max-h-[75vh] overflow-y-auto">
          {liveState.issues.length > 0 ? (
            <div className="rounded-lg border border-orange-200 bg-orange-50 px-4 py-3">
              <div className="mb-1 text-xs font-semibold text-orange-900">
                Kalan eksikler ({liveState.issues.filter(i => i.severity === 'blocking').length} engelleyici)
              </div>
              <IssueList issues={liveState.issues} />
            </div>
          ) : (
            <div className="rounded-lg border border-green-200 bg-green-50 px-4 py-2 text-xs font-medium text-green-800">
              Eksik yok — kaydedince satır içe aktarılabilir olacak.
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <input value={name} onChange={e => setName(e.target.value)} placeholder="Tedarikçi adı" className="border rounded-lg px-3 py-2 text-sm" />
            <input value={vkn} onChange={e => setVkn(e.target.value)} placeholder="VKN/TCKN" className="border rounded-lg px-3 py-2 text-sm" />
            <input value={faturaNo} onChange={e => setFaturaNo(e.target.value)} placeholder="Fatura no" className="border rounded-lg px-3 py-2 text-sm" />
            <input type="number" step="0.01" value={tutar} onChange={e => setTutar(e.target.value)} placeholder="Toplam tutar" className="border rounded-lg px-3 py-2 text-sm" />
            <input type="date" value={tarih} onChange={e => setTarih(e.target.value)} className="border rounded-lg px-3 py-2 text-sm" />
            <input type="date" value={vade} onChange={e => setVade(e.target.value)} className="border rounded-lg px-3 py-2 text-sm" />
            <select value={kategori} onChange={e => setKategori(e.target.value)} className="border rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-800">
              {GIDER_KATEGORILERI.map(k => <option key={k} value={k}>{k}</option>)}
            </select>
            <select value={subeId ?? ''} onChange={e => setSubeId(e.target.value || null)} className="border rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-800">
              <option value="">Şube seçin</option>
              {subeler.map(s => <option key={s.id} value={s.id}>{s.ad}</option>)}
            </select>
          </div>
          <div>
            <label className="text-xs font-medium text-gray-600 dark:text-gray-300">Tedarikçi Adresi</label>
            <textarea
              value={adres}
              onChange={e => setAdres(e.target.value)}
              rows={2}
              className="mt-1 w-full border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#C8102E]"
            />
          </div>
          <div className="border rounded-lg">
            <div className="flex items-center justify-between px-3 py-2 bg-gray-50 dark:bg-gray-700 border-b rounded-t-lg">
              <span className="text-xs font-semibold">Kalemler</span>
              <button type="button" onClick={() => setItems(prev => [...prev, makeEmptyItem(prev.length + 1)])} className="text-xs px-2 py-1 rounded bg-white dark:bg-gray-800 border">Kalem Ekle</button>
            </div>
            {items.map((item, itemIdx) => (
              <div key={itemIdx} className="grid grid-cols-12 gap-2 p-3 border-t items-end">
                <div className="col-span-7">
                  <UrunAutocomplete
                    value={item.urun_adi}
                    onChange={v => setItems(prev => prev.map((k, i) => i === itemIdx ? { ...k, urun_adi: v } : k))}
                    onSelect={u => setItems(prev => prev.map((k, i) => i === itemIdx ? {
                      ...k,
                      urun_adi: u.ad,
                      birim: u.birim ?? 'Adet',
                      birim_fiyat: u.kdv_haric_fiyat ?? k.birim_fiyat,
                      kdv_orani: 20,
                      satir_toplam: Math.round((Number(k.miktar) || 1) * (u.kdv_haric_fiyat ?? 0) * 1.2 * 100) / 100,
                    } : k))}
                    className="w-full border rounded px-2 py-1 text-xs"
                  />
                </div>
                <input type="number" step="0.01" value={item.miktar} onChange={e => setItems(prev => prev.map((k, i) => i === itemIdx ? { ...k, miktar: Number(e.target.value) } : k))} className="col-span-1 border rounded px-2 py-1 text-xs" />
                <input value={item.birim} onChange={e => setItems(prev => prev.map((k, i) => i === itemIdx ? { ...k, birim: e.target.value } : k))} className="col-span-1 border rounded px-2 py-1 text-xs" />
                <input type="number" step="0.01" value={item.birim_fiyat} onChange={e => setItems(prev => prev.map((k, i) => i === itemIdx ? { ...k, birim_fiyat: Number(e.target.value) } : k))} className="col-span-1 border rounded px-2 py-1 text-xs" />
                <input type="number" step="0.01" value={item.satir_toplam} onChange={e => setItems(prev => prev.map((k, i) => i === itemIdx ? { ...k, satir_toplam: Number(e.target.value) } : k))} className="col-span-1 border rounded px-2 py-1 text-xs" />
                <button type="button" onClick={() => setItems(prev => prev.filter((_, i) => i !== itemIdx))} className="col-span-1 text-red-500 text-xs border rounded px-2 py-1">Sil</button>
              </div>
            ))}
          </div>
        </div>
        <div className="flex gap-3 px-5 py-4 border-t bg-gray-50 dark:bg-gray-700">
          <button onClick={handleSave} className="flex-1 bg-[#C8102E] text-white py-2 rounded-lg text-sm font-medium">Kaydet</button>
          <button onClick={onClose} className="px-5 py-2 border rounded-lg text-sm text-gray-600">İptal</button>
        </div>
      </div>
    </div>
  )
}

function GelenPdfFaturaImport() {
  const supabase = createClient()
  const fileRef = useRef<HTMLInputElement>(null)
  const [step, setStep] = useState<GelenPdfStep>('upload')
  const [error, setError] = useState('')
  const [previewRows, setPreviewRows] = useState<GelenPdfPreviewRow[]>([])
  const [importResult, setImportResult] = useState<GelenPdfImportResult | null>(null)
  const [subeler, setSubeler] = useState<Sube[]>([])
  const [globalSubeId, setGlobalSubeId] = useState<string | null>(null)
  const [editRowIdx, setEditRowIdx] = useState<number | null>(null)
  const [activePreviewFilter, setActivePreviewFilter] = useState<GelenPreviewFilter>(null)
  const [selectedPreviewRows, setSelectedPreviewRows] = useState<Set<number>>(new Set())
  const [bulkCategory, setBulkCategory] = useState(DEFAULT_GIDER_KATEGORI)
  const [parseProgress, setParseProgress] = useState('')
  const [parsedCount, setParsedCount] = useState(0)
  const [totalPdfCount, setTotalPdfCount] = useState(0)
  const [skippedFiles, setSkippedFiles] = useState<Array<{ name: string; reason: string }>>([])

  useEffect(() => {
    async function loadBranches() {
      const { data: { user } } = await supabase.auth.getUser()
      const [{ data: allBranches }, { data: profile }, { data: branchPermissions }] = await Promise.all([
        supabase.from('subeler').select('id, ad').order('ad'),
        user
          ? supabase.from('kullanici_profiller').select('sube_id, roller(ad)').eq('id', user.id).single()
          : Promise.resolve({ data: null }),
        user
          ? supabase.from('kullanici_sube_yetkileri').select('sube_id').eq('kullanici_id', user.id)
          : Promise.resolve({ data: [] }),
      ])

      const roleName = (profile?.roller as { ad?: string } | null)?.ad ?? null
      const isAdmin = roleName === 'Admin' || roleName === 'Super Admin' || roleName === 'Genel Admin'
      const branchPermissionRows = (branchPermissions ?? []) as { sube_id: string | null }[]
      const allowedIds = Array.from(new Set([
        ...(branchPermissionRows.map(row => row.sube_id).filter(Boolean) as string[]),
        ...(profile?.sube_id ? [profile.sube_id as string] : []),
      ]))
      const visible = isAdmin
        ? ((allBranches ?? []) as Sube[])
        : ((allBranches ?? []) as Sube[]).filter(branch => allowedIds.includes(branch.id))

      setSubeler(visible)
      setGlobalSubeId(visible.length === 1 ? visible[0].id : null)
    }

    loadBranches()
  }, [])

  async function handleFile(file: File) {
    const lowerName = file.name.toLowerCase()
    if (!lowerName.endsWith('.zip') && !lowerName.endsWith('.pdf')) {
      setError('Yalnızca PDF veya ZIP dosyası yükleyebilirsiniz.')
      return
    }
    const MAX_SINGLE_PDF_SIZE = 4 * 1024 * 1024
    const MAX_ZIP_SIZE = 50 * 1024 * 1024
    if (lowerName.endsWith('.pdf') && file.size > MAX_SINGLE_PDF_SIZE) {
      setError(`PDF dosyası çok büyük (${(file.size / 1024 / 1024).toFixed(1)}MB). Maksimum 4MB.`)
      return
    }
    if (lowerName.endsWith('.zip') && file.size > MAX_ZIP_SIZE) {
      setError(`ZIP dosyası çok büyük (${(file.size / 1024 / 1024).toFixed(1)}MB). Maksimum 50MB.`)
      return
    }
    setStep('parsing')
    setError('')
    setParseProgress('Dosya hazırlanıyor...')
    setParsedCount(0)
    setTotalPdfCount(0)

    try {
      let allInvoices: GelenParsedInvoice[] = []
      // Parse edilemeyen dosyalar; önizlemede açıkça gösterilir.
      const skippedFiles: Array<{ name: string; reason: string }> = []

      if (lowerName.endsWith('.zip')) {
        // Client-side ZIP extraction — Vercel body limitini aşmaz
        setParseProgress('ZIP açılıyor...')
        const JSZip = (await import('jszip')).default
        const zip = await JSZip.loadAsync(file)
        const pdfEntries: Array<{ name: string; blob: Blob }> = []
        for (const [path, entry] of Object.entries(zip.files)) {
          if (!entry.dir && path.toLowerCase().endsWith('.pdf') && !path.startsWith('__MACOSX')) {
            const blob = await entry.async('blob')
            pdfEntries.push({ name: path.split('/').pop() || path, blob })
          }
        }
        if (pdfEntries.length === 0) throw new Error('ZIP içinde PDF dosyası bulunamadı.')
        setTotalPdfCount(pdfEntries.length)
        setParseProgress(`${pdfEntries.length} PDF bulundu, parse ediliyor...`)

        const BATCH_SIZE = 5
        for (let i = 0; i < pdfEntries.length; i += BATCH_SIZE) {
          const batch = pdfEntries.slice(i, i + BATCH_SIZE)
          const batchResults = await Promise.all(batch.map(async (pdf) => {
            const fd = new FormData()
            fd.append('file', new File([pdf.blob], pdf.name, { type: 'application/pdf' }))
            try {
              const res = await fetch('/api/gelen-pdf-parse', { method: 'POST', body: fd })
              if (!res.ok) {
                return { name: pdf.name, invoices: null, reason: `Sunucu hatası: ${res.status}` }
              }
              const result = await res.json()
              return { name: pdf.name, invoices: result.invoices as GelenParsedInvoice[] | null, reason: null }
            } catch (err) {
              return {
                name: pdf.name,
                invoices: null,
                reason: err instanceof Error ? err.message : 'Bağlantı hatası',
              }
            }
          }))
          for (const result of batchResults) {
            if (result.invoices && result.invoices.length > 0) {
              allInvoices.push(...result.invoices)
            } else {
              // Hiç parse edilemeyen dosya SESSİZCE DÜŞMEZ; kullanıcıya listelenir.
              skippedFiles.push({ name: result.name, reason: result.reason ?? 'Fatura çıkarılamadı' })
            }
          }
          const processed = Math.min(i + BATCH_SIZE, pdfEntries.length)
          setParsedCount(processed)
          setParseProgress(`Parse ediliyor: ${processed}/${pdfEntries.length}`)
          if (i + BATCH_SIZE < pdfEntries.length) await new Promise(r => setTimeout(r, 500))
        }
      } else {
        // Tek PDF — doğrudan API'ye gönder
        setParseProgress('PDF analiz ediliyor...')
        const fd = new FormData()
        fd.append('file', file)
        const res = await fetch('/api/gelen-pdf-parse', { method: 'POST', body: fd })
        if (!res.ok) {
          let errorMessage = 'Fatura parse edilemedi'
          try {
            const errorText = await res.text()
            try { errorMessage = JSON.parse(errorText).error || errorMessage } catch { errorMessage = errorText.substring(0, 200) || `Sunucu hatası: ${res.status}` }
          } catch { errorMessage = `Sunucu hatası: ${res.status}` }
          throw new Error(errorMessage)
        }
        const data = await res.json()
        allInvoices = data.invoices ?? []
      }

      if (allInvoices.length === 0) {
        const detay = skippedFiles.length > 0
          ? ` Okunamayan dosyalar: ${skippedFiles.map(f => `${f.name} (${f.reason})`).join(', ')}`
          : ''
        throw new Error(`Geçerli fatura bulunamadı.${detay}`)
      }

      setParseProgress('Tedarikçi bilgileri eşleştiriliyor...')
      // Mevcut alis fatura no ve tedarikçi bilgileri
      const supplierSourceRes = await fetch('/api/gelen-supplier-match-source')
      if (!supplierSourceRes.ok) {
        let errorMessage = 'Tedarikçi eşleştirme verisi okunamadı'
        try {
          const errorText = await supplierSourceRes.text()
          try { errorMessage = JSON.parse(errorText).error || errorMessage } catch { errorMessage = errorText.substring(0, 200) || `Sunucu hatası: ${supplierSourceRes.status}` }
        } catch { errorMessage = `Sunucu hatası: ${supplierSourceRes.status}` }
        throw new Error(errorMessage)
      }
      const supplierSource: GelenSupplierMatchSourceResponse = await supplierSourceRes.json()

      const existingInvoices = supplierSource.existingInvoices ?? []
      const suppliersForMatch = supplierSource.suppliers

      const preview: GelenPdfPreviewRow[] = allInvoices.map(inv => {
        const invoiceNo = normalizeInvoiceNo(inv.fatura_no)
        const itemCount = inv.kalemler?.length ?? 0
        const name = inv.satici_adi ?? ''
        const taxNo = normalizeSupplierTaxNo(inv.satici_vkn)
        const normalizedName = normalizeSupplierName(name)
        const supplierMatch = matchExistingSupplier(suppliersForMatch, { name, taxNo })
        const matchedBy = supplierMatch.method === 'tax'
          ? 'tax_number'
          : supplierMatch.method === 'normalized_name' || supplierMatch.method === 'similar_name'
            ? 'normalized_name'
            : 'none'
        const matchedSupplier = supplierMatch.supplier
        const matchedSource = matchedSupplier
          ? (matchedSupplier.source === 'manual' ? supplierSource.sources.manualSuppliers : supplierSource.sources.invoices)
          : null
        const existingWithSameInvoiceNo = existingInvoices.filter(existing =>
          !!invoiceNo && normalizeInvoiceNo(existing.invoice_number) === invoiceNo
        )
        const supplierIdMatches = matchedSupplier?.id
          ? existingWithSameInvoiceNo.filter(existing => {
              const existingSupplierMatch = matchExistingSupplier(suppliersForMatch, {
                name: existing.supplier_name,
                taxNo: existing.supplier_tax_no,
              })
              return existingSupplierMatch.supplier?.id === matchedSupplier.id
            })
          : []
        const taxNumberMatches = supplierIdMatches.length === 0 && taxNo.length >= 10
          ? existingWithSameInvoiceNo.filter(existing => normalizeSupplierTaxNo(existing.supplier_tax_no) === taxNo)
          : []
        const normalizedNameMatches = supplierIdMatches.length === 0 && taxNumberMatches.length === 0 && normalizedName
          ? existingWithSameInvoiceNo.filter(existing => normalizeSupplierName(existing.supplier_name) === normalizedName)
          : []
        const duplicateMatches = supplierIdMatches.length > 0
          ? supplierIdMatches
          : taxNumberMatches.length > 0
            ? taxNumberMatches
            : normalizedNameMatches.length > 0
              ? normalizedNameMatches
              : [] // Fatura numarası tek başına farklı tedarikçileri duplicate yapamaz.
        const duplicateMatch = duplicateMatches[0] ?? null
        const duplicateMatchedBy = supplierIdMatches.length > 0
          ? 'supplier_id+invoice_no'
          : taxNumberMatches.length > 0
            ? 'tax_number+invoice_no'
            : normalizedNameMatches.length > 0
              ? 'normalized_supplier_name+invoice_no'
              : 'none'
        const supplierMatchMessage = supplierMatch.method === 'tax'
          ? 'Tedarikçi VKN/TCKN ile eşleşti'
          : supplierMatch.method === 'normalized_name'
            ? 'Tedarikçi normalize unvan ile eşleşti'
            : supplierMatch.method === 'similar_name'
              ? `Tedarikçi benzer unvan ile eşleşti (%${Math.round(supplierMatch.score * 100)})`
              : supplierMatch.vknNameMismatch
                ? `VKN eşleşti ama firma adı uyumsuz — DB kaydı hatalı olabilir (VKN: ${supplierMatch.taxNo})`
                : name ? 'Yeni Tedarikçi' : 'Manuel tedarikçi seçimi gerekli'
        const supplierMatchStatus: GelenSupplierMatchStatus = supplierMatch.method === 'none'
          ? 'new'
          : supplierMatch.method === 'similar_name'
            ? 'suspicious'
            : 'existing'
        const categorySuggestion = suggestIncomingExpenseCategory(matchedSupplier?.name ?? name)
        // AI kategorisi önce gelir, yoksa client-side öneri, yoksa varsayılan.
        const aiCategory = inv.gider_kategorisi ?? null
        const initialCategory = categorySuggestion ?? aiCategory ?? DEFAULT_GIDER_KATEGORI
        const kategoriKesin = !!(aiCategory || categorySuggestion)
        const duplicateStatus: GelenDuplicateStatus = duplicateMatch ? 'duplicate' : 'not_duplicate'

        // Parse hattı hiçbir kullanılabilir alan üretemediyse satır gerçekten
        // "okunamadı"dır. Tek bir eksik alan (ör. tarih) bu anlama GELMEZ.
        const parseFailed = !inv.fatura_no && !inv.fatura_tarihi && !inv.odenecek_tutar && itemCount === 0

        // ── Şube çözümleme ────────────────────────────────────────────────
        // Gelen faturada şube, faturayı ALAN Köklü biriminden gelir. Tedarikçinin
        // ili kullanılmaz: tedarikçi Konya'daysa Erzincan şubesiyle eşleşmemesi
        // normaldir ve bu bir hata değildir.
        const branch = resolveBranch({
          adres: inv.musteri_adresi ?? null,
          il: inv.musteri_il ?? null,
          branches: subeler,
          globalSubeId,
        }, 'gelen')

        inv.tedarikci_il = inv.tedarikci_il ?? inferCityFromAddress(inv.tedarikci_adres) ?? null

        const base: GelenPdfPreviewRow = {
          ...inv,
          hata: null,
          rowStatus: 'eklenecek',
          parseStatus: 'clean',
          importStatus: 'importable',
          issues: [],
          supplierMatchMethod: supplierMatch.method,
          supplierMatchMessage,
          supplierMatchStatus,
          duplicateStatus,
          duplicateMatchedBy,
          categorySuggestion,
          kategoriKesin,
          parseFailed,
          editedName: supplierMatch.supplier?.name ?? name,
          editedVkn: inv.satici_vkn ?? '',
          editedFaturaNo: inv.fatura_no ?? '',
          editedTarih: inv.fatura_tarihi ?? '',
          editedVade: inv.vade_tarihi ?? '',
          editedTutar: inv.odenecek_tutar != null ? String(inv.odenecek_tutar) : '',
          editedKategori: initialCategory,
          sube_id: branch.subeId,
          subeSource: branch.source,
          expanded: false,
        }

        const row = recomputeIncomingRow(base)

        debugImport('[row-state]', {
          invoice_no: inv.fatura_no ?? null,
          supplier_match_status: supplierMatchStatus,
          matched_by: matchedBy,
          supplier_source: matchedSource?.table ?? null,
          duplicate_status: duplicateStatus,
          duplicate_matched_by: duplicateMatchedBy,
          parse_status: row.parseStatus,
          import_status: row.importStatus,
          row_status: row.rowStatus,
          issue_codes: row.issues.map(issue => issue.code),
          branch_source: branch.source,
          branch_city: branch.city,
          supplier_name_masked: maskName(name),
          supplier_tax_masked: maskTaxNo(inv.satici_vkn),
        })

        return row
      })

      setPreviewRows(preview)
      setSkippedFiles(skippedFiles)
      setActivePreviewFilter(null)
      setSelectedPreviewRows(new Set(preview.map((row, index) => row.importStatus === 'importable' ? index : -1).filter(index => index >= 0)))
      setStep('preview')
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      setError(msg)
      setStep('upload')
    }
  }

  async function handleImport() {
    setStep('importing')
    setError('')
    try {
      const rowsToSend = previewRows
        .filter((r, index) => r.importStatus === 'importable' && selectedPreviewRows.has(index))
        .map(r => ({
          filename:        r.filename,
          fatura_no:       r.editedFaturaNo.trim() || (r.fatura_no ?? ''),
          // Tarih fallback'i YOK: tarihsiz satır zaten `MISSING_DATE` ile bloklu.
          // Eskiden buradaki `|| bugün` sessizce yanlış tarih kaydediyordu.
          fatura_tarihi:   r.editedTarih || r.fatura_tarihi || '',
          vade_tarihi:     r.editedVade || r.vade_tarihi || null,
          senaryo:         r.senaryo ?? null,
          satici_adi:      r.editedName.trim() || (r.satici_adi ?? 'Bilinmiyor'),
          satici_vkn:      r.editedVkn.trim() || r.satici_vkn || null,
          kdv_matrahi:     r.kdv_matrahi ?? null,
          kdv_tutari:      r.kdv_tutari ?? null,
          odenecek_tutar:  r.editedTutar ? Number(r.editedTutar) : (r.odenecek_tutar ?? null),
          kalemler:        r.kalemler ?? [],
          banka_bilgileri: r.banka_bilgileri ?? [],
          gider_kategorisi: r.editedKategori,
          bakiye_notu:     r.bakiye_notu ?? null,
          tedarikci_adres: r.tedarikci_adres ?? null,
          tedarikci_il:    r.tedarikci_il ?? null,
          sube_id:         r.sube_id ?? null,
        }))

      const res = await fetch('/api/gelen-pdf-save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rows: rowsToSend }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? 'Kayıt hatası')

      const dupCount = previewRows.length - rowsToSend.length
      setImportResult({ ...data, atilandi: (data.atilandi ?? 0) + dupCount })
      setStep('done')
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      setError(msg)
      setStep('preview')
    }
  }

  /**
   * **Tek mutasyon kapısı.** Satırları değiştirir, hepsini `computeRowState` ile
   * yeniden hesaplar ve seçimi durumla senkronlar.
   *
   * Eskiden beş ayrı handler kendi `rowStatus`/`importStatus` kurallarını
   * uyguluyordu; durumun eski etikete göre "yapışmasının" sebebi buydu.
   * Artık her kullanıcı eylemi buradan geçer.
   */
  function updateRows(mutate: (row: GelenPdfPreviewRow, index: number) => GelenPdfPreviewRow) {
    const next = previewRows.map((row, index) => recomputeIncomingRow(mutate(row, index)))
    setPreviewRows(next)
    // Eksikleri giderilen satır kendiliğinden seçilir, bloklanan satır seçimden düşer.
    setSelectedPreviewRows(prev => {
      const selection = new Set<number>()
      next.forEach((row, index) => {
        if (row.importStatus !== 'importable') return
        const wasBlocked = previewRows[index]?.importStatus !== 'importable'
        if (wasBlocked || prev.has(index)) selection.add(index)
      })
      return selection
    })
  }

  function toggleExpand(idx: number) {
    setPreviewRows(prev => prev.map((r, i) => i === idx ? { ...r, expanded: !r.expanded } : r))
  }

  function removeRow(idx: number) {
    const next = previewRows.filter((_, i) => i !== idx)
    setPreviewRows(next)
    // İndeksler kaydığı için seçim yeniden kurulur; importable satırlar seçili kalır.
    setSelectedPreviewRows(new Set(
      next.map((row, index) => row.importStatus === 'importable' ? index : -1).filter(index => index >= 0)
    ))
  }

  function resetAll() {
    setStep('upload')
    setPreviewRows([])
    setImportResult(null)
    setError('')
    setActivePreviewFilter(null)
    setSelectedPreviewRows(new Set())
    setParseProgress('')
    setParsedCount(0)
    setTotalPdfCount(0)
    setSkippedFiles([])
  }

  /** Toplu şube ataması — duplicate dışındaki her satıra uygulanır. */
  function applyGlobalSube(subeId: string | null) {
    setGlobalSubeId(subeId)
    updateRows(row => row.duplicateStatus === 'duplicate'
      ? row
      : { ...row, sube_id: subeId, subeSource: subeId ? 'global' : 'none' })
  }

  function setRowSube(idx: number, subeId: string | null) {
    updateRows((row, index) => index === idx
      ? { ...row, sube_id: subeId, subeSource: subeId ? 'manual' : 'none' }
      : row)
  }

  function toggleRowSelection(idx: number) {
    setSelectedPreviewRows(prev => {
      const next = new Set(prev)
      if (next.has(idx)) next.delete(idx)
      else next.add(idx)
      return next
    })
  }

  function setVisibleSelection(indexes: number[], checked: boolean) {
    setSelectedPreviewRows(prev => {
      const next = new Set(prev)
      for (const idx of indexes) {
        if (checked) next.add(idx)
        else next.delete(idx)
      }
      return next
    })
  }

  function applyBulkCategory() {
    if (selectedPreviewRows.size === 0) return
    // Seçim KORUNUR: eskiden toplu kategori atamasından sonra seçim sıfırlanıyor,
    // kullanıcı az önce kategorilediği satırları tekrar işaretlemek zorunda kalıyordu.
    updateRows((row, idx) => selectedPreviewRows.has(idx) ? applyIncomingCategory(row, bulkCategory) : row)
  }

  // ── Upload ────────────────────────────────────────────
  if (step === 'upload') {
    return (
      <div className="p-6 max-w-2xl mx-auto space-y-5">
        <div className="bg-blue-50 border border-blue-200 rounded-xl px-4 py-3 text-sm text-blue-800 space-y-1">
          <div className="font-semibold">Tedarikçi PDF faturaları yükleyin.</div>
          <div className="text-blue-600 text-xs">
            Çekilecek bilgiler: Satıcı · VKN · Fatura No · Tarih · Vade · Tutarlar · Kalemler · IBAN · Bakiye Notu
          </div>
          <div className="text-blue-600 text-xs">
            Desteklenen formatlar: Migros, Erkarpaş, Hidropres, Semihler ve diğer e-fatura yazılımları
          </div>
        </div>
        <div
          onClick={() => fileRef.current?.click()}
          onDrop={e => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) handleFile(f) }}
          onDragOver={e => e.preventDefault()}
          className="border-2 border-dashed border-gray-300 dark:border-gray-600 rounded-xl p-12 text-center cursor-pointer hover:border-[#C8102E] hover:bg-red-50 transition-colors"
        >
          <input ref={fileRef} type="file" accept=".zip,.pdf" className="hidden"
            onChange={e => { const f = e.target.files?.[0]; if (f) handleFile(f); e.target.value = '' }} />
          <div className="space-y-2">
            <div className="w-12 h-12 bg-gray-100 dark:bg-gray-700 rounded-full flex items-center justify-center mx-auto">
              <svg className="w-6 h-6 text-gray-400 dark:text-gray-500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M9 13h6m-3-3v6m5 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
              </svg>
            </div>
            <p className="text-sm font-medium text-gray-700 dark:text-gray-300">ZIP veya PDF dosyası seçin ya da sürükleyin</p>
            <p className="text-xs text-gray-400 dark:text-gray-500">Tek fatura için PDF (maks. 4MB), çoklu fatura için ZIP (maks. 50MB)</p>
          </div>
        </div>
        {error && <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-4 py-3">{error}</p>}
      </div>
    )
  }

  // ── Parse ediliyor ────────────────────────────────────
  if (step === 'parsing') {
    const pct = totalPdfCount > 0 ? Math.round((parsedCount / totalPdfCount) * 100) : 0
    return (
      <div className="p-6 flex items-center justify-center min-h-64">
        <div className="text-center space-y-4 w-full max-w-sm">
          <div className="w-14 h-14 border-4 border-[#C8102E] border-t-transparent rounded-full animate-spin mx-auto" />
          <p className="text-gray-700 dark:text-gray-300 font-medium">Gelen fatura PDF'leri analiz ediliyor...</p>
          <p className="text-sm text-[#C8102E] font-medium">{parseProgress}</p>
          {totalPdfCount > 0 && (
            <div className="space-y-1">
              <div className="w-full bg-gray-200 dark:bg-gray-700 rounded-full h-2">
                <div
                  className="bg-[#C8102E] h-2 rounded-full transition-all duration-300"
                  style={{ width: `${pct}%` }}
                />
              </div>
              <p className="text-xs text-gray-400 dark:text-gray-500">{parsedCount} / {totalPdfCount} PDF</p>
            </div>
          )}
        </div>
      </div>
    )
  }

  // ── Önizleme ──────────────────────────────────────────
  if (step === 'preview') {
    // Tüm sayaçlar TEK kaynaktan — `rowStatus` — türetilir. Bir satır aynı anda
    // iki karta birden sayılamaz; kartların toplamı satır sayısına eşittir.
    const rowsWithStatus = previewRows.map((row, index) => ({
      row,
      index,
      primaryStatus: getPrimaryPreviewStatus(row),
    }))
    const countBy = (status: GelenPrimaryPreviewStatus) =>
      rowsWithStatus.filter(entry => entry.primaryStatus === status).length
    const eklenecek = countBy('existing_supplier')
    const yeniTed   = countBy('new_supplier')
    const duplicate = countBy('duplicate')
    const manuelKat = countBy('manual_review')
    const eksikBilgi = countBy('eksik_bilgi')
    const hatali    = countBy('parse_error')
    const importableIndexes = previewRows.map((row, index) => row.importStatus === 'importable' ? index : -1).filter(index => index >= 0)
    const importable = importableIndexes.filter(index => selectedPreviewRows.has(index)).length
    const rowAmount = (r: GelenPdfPreviewRow) => r.editedTutar !== '' ? Number(r.editedTutar) : (r.odenecek_tutar ?? 0)
    const batchTotal = previewRows.filter(r => r.importStatus === 'importable').reduce((s, r) => s + rowAmount(r), 0)
    const selectedTotal = previewRows
      .filter((r, index) => r.importStatus === 'importable' && selectedPreviewRows.has(index))
      .reduce((s, r) => s + rowAmount(r), 0)
    const filterLabels: Record<GelenPrimaryPreviewStatus, string> = {
      existing_supplier: 'Tedarikçi Mevcut',
      new_supplier: 'Yeni Tedarikçi',
      duplicate: 'Duplicate',
      manual_review: 'Manuel Kategori',
      eksik_bilgi: 'Eksik Bilgi',
      parse_error: 'Parse Hatası',
    }
    const visibleRows = rowsWithStatus
      .filter(({ primaryStatus }) => !activePreviewFilter || primaryStatus === activePreviewFilter)
    // Duplicate dışındaki her satır seçilebilir; seçili olsa bile bloklu satır
    // gönderilmez (`importStatus` filtresi handleImport'ta).
    const selectableVisibleIndexes = visibleRows
      .filter(({ row }) => row.importStatus === 'importable')
      .map(({ index }) => index)
    const allVisibleSelected = selectableVisibleIndexes.length > 0 && selectableVisibleIndexes.every(idx => selectedPreviewRows.has(idx))
    const selectedCount = selectedPreviewRows.size
    const setCardFilter = (filter: GelenPrimaryPreviewStatus) => {
      setActivePreviewFilter(current => current === filter ? null : filter)
    }
    const cardClass = (filter: GelenPrimaryPreviewStatus, baseClass: string) =>
      `${baseClass} cursor-pointer text-left transition-colors ${activePreviewFilter === filter ? 'ring-2 ring-[#C8102E] ring-offset-1' : 'hover:border-[#C8102E]'}`

    const erzincanSube = subeler.find(s => s.ad === 'Erzincan Merkez')
    const istanbulSube = subeler.find(s => s.ad === 'İstanbul Şube')

    return (
      <div className="w-full overflow-x-hidden p-6 space-y-4 max-w-6xl mx-auto">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <button onClick={resetAll} className="text-sm text-gray-500 dark:text-gray-400 hover:text-gray-700">← Geri</button>
            <span className="text-gray-300">/</span>
            <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">Önizleme</h2>
            <span className="text-xs text-gray-400 dark:text-gray-500">{previewRows.length} PDF</span>
          </div>
          <button
            onClick={handleImport}
            disabled={importable === 0}
            className="bg-[#C8102E] text-white px-5 py-2 rounded-lg text-sm font-semibold hover:bg-[#a50d26] disabled:opacity-40"
          >
            Seçilenleri İçe Aktar ({importable})
          </button>
        </div>

        <div className="grid grid-cols-7 gap-2">
          <button type="button" onClick={() => setCardFilter('existing_supplier')} className={cardClass('existing_supplier', 'bg-green-50 border border-green-200 rounded-lg p-3')}>
            <div className="text-xs text-green-600 font-medium">Tedarikçi Mevcut</div>
            <div className="text-2xl font-bold text-green-700">{eklenecek}</div>
            <div className="text-xs text-green-600">eklenecek</div>
          </button>
          <button type="button" onClick={() => setCardFilter('new_supplier')} className={cardClass('new_supplier', 'bg-yellow-50 border border-yellow-200 rounded-lg p-3')}>
            <div className="text-xs text-yellow-700 font-medium">Yeni Tedarikçi</div>
            <div className="text-2xl font-bold text-yellow-700">{yeniTed}</div>
            <div className="text-xs text-yellow-600">oluşturulacak</div>
          </button>
          <button type="button" onClick={() => setCardFilter('duplicate')} className={cardClass('duplicate', 'bg-gray-100 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg p-3')}>
            <div className="text-xs text-gray-500 dark:text-gray-400 font-medium">Duplicate</div>
            <div className="text-2xl font-bold text-gray-500 dark:text-gray-400">{duplicate}</div>
            <div className="text-xs text-gray-400 dark:text-gray-500">atlanacak</div>
          </button>
          <button type="button" onClick={() => setCardFilter('manual_review')} className={cardClass('manual_review', 'bg-orange-50 border border-orange-200 rounded-lg p-3')}>
            <div className="text-xs text-orange-600 font-medium">Manuel Kategori</div>
            <div className="text-2xl font-bold text-orange-600">{manuelKat}</div>
            <div className="text-xs text-orange-500">seçim gerekli</div>
          </button>
          <button type="button" onClick={() => setCardFilter('eksik_bilgi')} className={cardClass('eksik_bilgi', 'bg-amber-50 border border-amber-200 rounded-lg p-3')}>
            <div className="text-xs text-amber-700 font-medium">Eksik Bilgi</div>
            <div className="text-2xl font-bold text-amber-700">{eksikBilgi}</div>
            <div className="text-xs text-amber-600">tamamlanmalı</div>
          </button>
          <button type="button" onClick={() => setCardFilter('parse_error')} className={cardClass('parse_error', 'bg-red-50 border border-red-200 rounded-lg p-3')}>
            <div className="text-xs text-red-600 font-medium">Parse Hatası</div>
            <div className="text-2xl font-bold text-red-600">{hatali}</div>
            <div className="text-xs text-red-500">okunamadı</div>
          </button>
          <div className="bg-white dark:bg-gray-800 border rounded-lg p-3">
            <div className="text-xs text-gray-500 dark:text-gray-400 font-medium">Batch / Seçili Toplam</div>
            <div className="text-sm font-bold text-gray-900 dark:text-gray-100">{fmtAmt(batchTotal)} / {fmtAmt(selectedTotal)}</div>
          </div>
        </div>

        {activePreviewFilter && (
          <div className="flex items-center gap-2 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-700 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200">
            <span>Aktif filtre: <span className="font-semibold">{filterLabels[activePreviewFilter]}</span></span>
            <span className="text-gray-400">({visibleRows.length} kayıt)</span>
            <button type="button" onClick={() => setActivePreviewFilter(null)} className="ml-auto text-[#C8102E] hover:underline">
              Tümünü Göster
            </button>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-orange-200 bg-orange-50 px-4 py-3 text-sm">
          <span className="font-medium text-orange-800">{selectedCount} kayıt seçili</span>
          <button
            type="button"
            onClick={() => setVisibleSelection(selectableVisibleIndexes, !allVisibleSelected)}
            disabled={selectableVisibleIndexes.length === 0}
            className="rounded-lg border border-orange-300 bg-white px-3 py-1.5 text-xs font-medium text-orange-800 hover:bg-orange-100 disabled:opacity-40"
          >
            {allVisibleSelected ? 'Görünür Seçimi Kaldır' : 'Görünürleri Seç'}
          </button>
          <button
            type="button"
            onClick={() => setSelectedPreviewRows(new Set())}
            disabled={selectedCount === 0}
            className="rounded-lg border border-orange-300 bg-white px-3 py-1.5 text-xs font-medium text-orange-800 hover:bg-orange-100 disabled:opacity-40"
          >
            Seçimi Temizle
          </button>
          <select
            value={bulkCategory}
            onChange={e => setBulkCategory(e.target.value)}
            className="ml-auto min-w-[190px] rounded-lg border border-orange-300 bg-white px-3 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-[#C8102E]"
          >
            {GIDER_KATEGORILERI.map(k => <option key={k} value={k}>{k}</option>)}
          </select>
          <button
            type="button"
            onClick={applyBulkCategory}
            disabled={selectedCount === 0}
            className="rounded-lg bg-[#C8102E] px-4 py-1.5 text-xs font-semibold text-white hover:bg-[#a50d26] disabled:opacity-40"
          >
            Toplu Kategori Ata
          </button>
        </div>

        {/* Global Şube Seçici */}
        <div className="bg-blue-50 border border-blue-200 rounded-xl px-4 py-3 flex flex-wrap items-center gap-3">
          <span className="text-sm font-medium text-blue-800">Tüm Faturalara Şube:</span>
          <select
            value={globalSubeId ?? ''}
            onChange={e => applyGlobalSube(e.target.value || null)}
            className="border border-blue-300 rounded-lg px-3 py-1.5 text-sm bg-white dark:bg-gray-800 focus:outline-none focus:ring-2 focus:ring-[#C8102E]"
          >
            <option value="">— Şube seçin</option>
            {subeler.map(s => <option key={s.id} value={s.id}>{s.ad}</option>)}
          </select>
          <span className="text-blue-400 text-xs">veya hızlı:</span>
          {erzincanSube && (
            <button onClick={() => applyGlobalSube(erzincanSube.id)}
              className="text-xs bg-blue-100 hover:bg-blue-200 text-blue-800 px-3 py-1.5 rounded-lg font-medium transition-colors">
              Tümünü Erzincan'a Ata
            </button>
          )}
          {istanbulSube && (
            <button onClick={() => applyGlobalSube(istanbulSube.id)}
              className="text-xs bg-blue-100 hover:bg-blue-200 text-blue-800 px-3 py-1.5 rounded-lg font-medium transition-colors">
              Tümünü İstanbul'a Ata
            </button>
          )}
        </div>

        {error && <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-4 py-3">{error}</p>}

        {skippedFiles.length > 0 && (
          <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm">
            <div className="font-semibold text-red-800">
              {skippedFiles.length} dosya hiç okunamadı ve listeye alınamadı
            </div>
            <ul className="mt-1 space-y-0.5">
              {skippedFiles.map(f => (
                <li key={f.name} className="text-xs text-red-700">
                  <span className="font-mono">{f.name}</span> — {f.reason}
                </li>
              ))}
            </ul>
            <div className="mt-1 text-xs text-red-600">
              Bu faturaları tek tek PDF olarak yükleyin veya Gelen Faturalar ekranından elle girin.
            </div>
          </div>
        )}

        {editRowIdx !== null && (
          <GelenPdfEditModal
            row={previewRows[editRowIdx]}
            rowIdx={editRowIdx}
            subeler={subeler}
            onClose={() => setEditRowIdx(null)}
            onSave={(idx, updated) => {
              // Tek kural: birleştir, `updateRows` yeniden hesaplasın.
              // Eskiden burada kendi `hasRequired` kontrolü vardı ve eksik varsa
              // satırı `critical_error` yapıyordu; `applyIncomingCategory` de o
              // durumda erken döndüğü için satır bir daha asla açılmıyordu.
              updateRows((r, i) => {
                if (i !== idx) return r
                const merged = { ...r, ...updated }
                if (merged.supplierMatchMethod === 'tax') {
                  merged.supplierMatchMessage = 'Tedarikçi VKN/TCKN ile eşleşti'
                }
                debugImport('[gelen edit final]', {
                  fatura_no: merged.editedFaturaNo,
                  satici_masked: maskName(merged.editedName),
                  vkn_masked: maskTaxNo(merged.editedVkn),
                  toplam_tutar: merged.editedTutar,
                  kalem_sayisi: merged.kalemler?.length ?? 0,
                  supplier_match_method: merged.supplierMatchMethod,
                })
                return merged
              })
            }}
          />
        )}

        <div className="w-full overflow-x-auto bg-white dark:bg-gray-800 border rounded-xl">
          <table className="w-full min-w-[1120px] table-fixed text-sm">
            <colgroup>
              <col className="w-[42px]" />
              <col className="w-[96px]" />
              <col className="w-[220px]" />
              <col className="w-[118px]" />
              <col className="w-[106px]" />
              <col className="w-[150px]" />
              <col className="w-[126px]" />
              <col className="w-[64px]" />
              <col className="w-[112px]" />
              <col className="w-[42px]" />
              <col className="w-[60px]" />
              <col className="w-[26px]" />
            </colgroup>
            <thead className="bg-gray-50 dark:bg-gray-700 border-b">
              <tr>
                <th className="px-2 py-3">
                  <input
                    type="checkbox"
                    checked={allVisibleSelected}
                    onChange={e => setVisibleSelection(selectableVisibleIndexes, e.target.checked)}
                    disabled={selectableVisibleIndexes.length === 0}
                    className="h-4 w-4 rounded border-gray-300 text-[#C8102E] focus:ring-[#C8102E]"
                    aria-label="Görünür satırları seç"
                  />
                </th>
                <th className="text-left px-3 py-3 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase">Durum</th>
                <th className="text-left px-4 py-3 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase">Tedarikçi</th>
                <th className="text-left px-3 py-3 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase">Fatura No</th>
                <th className="text-left px-3 py-3 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase">Tarih / Vade</th>
                <th className="text-left px-3 py-3 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase">Kategori</th>
                <th className="text-left px-4 py-3 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase w-28">Şube</th>
                <th className="text-right px-2 py-3 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase">Kalem</th>
                <th className="text-right px-3 py-3 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase">Tutar</th>
                <th className="px-1 py-3" />
                <th className="px-1 py-3" />
                <th className="px-1 py-3" />
              </tr>
            </thead>
            <tbody>
              {visibleRows.map(({ row, index: idx, primaryStatus }) => {
                const isDup     = primaryStatus === 'duplicate'
                const isYeni    = primaryStatus === 'new_supplier'
                const isHata    = primaryStatus === 'parse_error'
                const isEksik   = primaryStatus === 'eksik_bilgi'
                const isManuel  = primaryStatus === 'manual_review'
                const isExistingSupplier = primaryStatus === 'existing_supplier'
                // Duplicate dışındaki HER satırda düzeltme kontrolleri açıktır —
                // kullanıcının çıkışsız kalmasının ana sebebi bunların gizlenmesiydi.
                const editable = !isDup

                const rowBg = isDup    ? 'bg-gray-50 dark:bg-gray-700 opacity-60'
                  : isHata   ? 'bg-red-50'
                  : isEksik  ? 'bg-amber-50'
                  : isManuel ? 'bg-orange-50'
                  : isYeni   ? 'bg-yellow-50'
                  : 'bg-white dark:bg-gray-800'

                const badge = isDup
                  ? <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-medium bg-gray-200 text-gray-600 dark:text-gray-300">Duplicate</span>
                  : isHata
                  ? <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-medium bg-red-100 text-red-700 border border-red-200">Parse Hatası</span>
                  : isEksik
                  ? <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-medium bg-amber-100 text-amber-800 border border-amber-200">Eksik Bilgi</span>
                  : isManuel
                  ? <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-medium bg-orange-100 text-orange-700 border border-orange-200">Manuel Kategori</span>
                  : isExistingSupplier
                  ? <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-medium bg-green-100 text-green-800 border border-green-200">Tedarikçi Mevcut</span>
                  : isYeni
                  ? <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-medium bg-yellow-100 text-yellow-800 border border-yellow-200">Yeni Tedarikçi</span>
                  : <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-medium bg-green-100 text-green-800 border border-green-200">Eklenecek</span>

                const subeAutoLabel = row.sube_id ? branchSourceLabel(row.subeSource) : null

                return (
                  <React.Fragment key={idx}>
                    <tr className={`${rowBg} border-t align-top`}>
                      <td className="px-2 py-2.5 text-center">
                        {editable ? (
                          <input
                            type="checkbox"
                            checked={selectedPreviewRows.has(idx)}
                            onChange={() => toggleRowSelection(idx)}
                            disabled={row.importStatus !== 'importable'}
                            title={row.importStatus !== 'importable' ? 'Eksikler giderilince seçilebilir' : undefined}
                            className="h-4 w-4 rounded border-gray-300 text-[#C8102E] focus:ring-[#C8102E] disabled:opacity-30"
                            aria-label="Satırı seç"
                          />
                        ) : null}
                      </td>
                      <td className="px-3 py-2.5 overflow-hidden">{badge}</td>
                      <td className="px-3 py-2.5 overflow-hidden">
                        {editable && !isExistingSupplier ? (
                          <input
                            value={row.editedName}
                            onChange={e => updateRows((r, i) => i === idx ? { ...r, editedName: e.target.value, satici_adi: e.target.value } : r)}
                            placeholder="Tedarikçi adı"
                            className="w-full min-w-0 border rounded px-2 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-[#C8102E]"
                          />
                        ) : (
                          <span className="block truncate text-gray-900 dark:text-gray-100 font-medium" title={row.satici_adi ?? undefined}>{row.satici_adi || <span className="text-gray-400 dark:text-gray-500 italic">Bilinmiyor</span>}</span>
                        )}
                        {row.satici_vkn && (
                          <div className="truncate text-xs text-gray-400 dark:text-gray-500 font-mono">{row.satici_vkn}</div>
                        )}
                        {row.supplierMatchMessage && (
                          <div className="truncate text-xs text-gray-500 dark:text-gray-400" title={row.supplierMatchMessage}>
                            {row.supplierMatchMessage}
                          </div>
                        )}
                        {/* Tüm eksikler birlikte listelenir; şube mesajı tarih/kalem hatasını EZMEZ. */}
                        <IssueList issues={row.issues} compact />
                      </td>
                      <td className="px-3 py-2.5 font-mono text-xs text-gray-700 dark:text-gray-300 overflow-hidden truncate" title={row.editedFaturaNo || undefined}>
                        {row.editedFaturaNo || <span className="font-sans text-gray-400 dark:text-gray-500">— Düzenle ile girin</span>}
                      </td>
                      <td className="px-3 py-2.5 text-gray-600 dark:text-gray-300 whitespace-nowrap text-xs">
                        <div>{row.editedTarih || <span className="text-gray-400 dark:text-gray-500">— Düzenle ile girin</span>}</div>
                        {row.editedVade && (
                          <div className="text-orange-500">vade: {row.editedVade}</div>
                        )}
                      </td>
                      <td className="px-3 py-2.5 overflow-hidden">
                        {editable ? (
                          <>
                            <select
                              value={row.editedKategori}
                              onChange={e => updateRows((r, i) => i === idx ? applyIncomingCategory(r, e.target.value) : r)}
                              className="w-full min-w-0 text-xs border rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-[#C8102E] bg-white dark:bg-gray-800"
                            >
                              {GIDER_KATEGORILERI.map(k => (
                                <option key={k} value={k}>{k}</option>
                              ))}
                            </select>
                            {row.categorySuggestion && (
                              <div className="mt-1 truncate text-[11px] text-orange-700" title={`Öneri: ${row.categorySuggestion}`}>
                                Öneri: {row.categorySuggestion}
                              </div>
                            )}
                          </>
                        ) : (
                          <span className="text-xs text-gray-400 dark:text-gray-500">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-xs text-gray-600 dark:text-gray-300 overflow-hidden">
                        {editable ? (
                          <>
                            <select
                              value={row.sube_id ?? ''}
                              onChange={e => setRowSube(idx, e.target.value || null)}
                              className="w-full min-w-0 text-xs border rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-[#C8102E] bg-white dark:bg-gray-800"
                            >
                              <option value="">— Şube seçin</option>
                              {subeler.map(s => <option key={s.id} value={s.id}>{s.ad}</option>)}
                            </select>
                            {subeAutoLabel && (
                              <div className="mt-1 truncate text-[11px] text-blue-700" title={subeAutoLabel}>{subeAutoLabel}</div>
                            )}
                          </>
                        ) : (
                          <span className="text-gray-300">—</span>
                        )}
                      </td>
                      <td className="px-2 py-2.5 text-right text-gray-600 dark:text-gray-300 overflow-hidden">
                        {/* Kalem sayısı artık hata mesajıyla DEĞİŞTİRİLMEZ; mesajlar
                            tedarikçi hücresindeki IssueList'te durur. */}
                        {row.kalemler?.length ?? 0}
                      </td>
                      <td className={`px-3 py-2.5 text-right font-semibold whitespace-nowrap ${isDup ? 'text-gray-400 dark:text-gray-500' : 'text-gray-900 dark:text-gray-100'}`}>
                        {row.editedTutar ? fmtAmt(Number(row.editedTutar)) : fmtAmt(row.odenecek_tutar)}
                      </td>
                      <td className="px-1 py-2.5 text-center">
                        {(row.kalemler?.length ?? 0) > 0 && (
                          <button
                            onClick={() => toggleExpand(idx)}
                            className="inline-flex w-full justify-center text-gray-400 dark:text-gray-500 hover:text-gray-600 text-xs"
                            title="Kalemleri göster"
                          >
                            {row.expanded ? '▲' : '▼'}
                          </button>
                        )}
                      </td>
                      <td className="px-1 py-2.5 text-center">
                        <button
                          onClick={() => setEditRowIdx(idx)}
                          className="inline-flex w-full justify-center text-gray-400 dark:text-gray-500 hover:text-blue-500 transition-colors text-xs whitespace-nowrap"
                          title="Düzenle"
                        >
                          Düzenle
                        </button>
                      </td>
                      <td className="px-1 py-2.5 text-center">
                        <button
                          onClick={() => removeRow(idx)}
                          className="inline-flex w-full justify-center text-gray-300 hover:text-red-500 transition-colors text-base leading-none"
                          title="Listeden kaldır"
                        >
                          ×
                        </button>
                      </td>
                    </tr>
                    {row.expanded && (row.kalemler?.length ?? 0) > 0 && (
                      <tr key={`${idx}-items`} className={`${rowBg} border-t border-dashed`}>
                        <td colSpan={12} className="px-3 pb-3 pt-1">
                          {row.bakiye_notu && (
                            <div className="mb-2 text-xs text-orange-700 bg-orange-50 border border-orange-200 rounded px-3 py-1.5">
                              {row.bakiye_notu}
                            </div>
                          )}
                          {(row.banka_bilgileri ?? []).length > 0 && (
                            <div className="mb-2 text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded px-3 py-1.5">
                              IBAN: {row.banka_bilgileri.map(b => b.banka_adi ? `${b.banka_adi}: ${b.iban}` : b.iban).join(' | ')}
                            </div>
                          )}
                          <div className="w-full overflow-x-auto bg-white dark:bg-gray-800 border rounded-lg">
                            <table className="min-w-full text-xs">
                              <thead className="bg-gray-50 dark:bg-gray-700 border-b">
                                <tr>
                                  <th className="text-left px-3 py-2 text-gray-500 dark:text-gray-400">#</th>
                                  <th className="text-left px-3 py-2 text-gray-500 dark:text-gray-400">Ürün / Hizmet</th>
                                  <th className="text-right px-3 py-2 text-gray-500 dark:text-gray-400">Miktar</th>
                                  <th className="text-left px-3 py-2 text-gray-500 dark:text-gray-400">Birim</th>
                                  <th className="text-right px-3 py-2 text-gray-500 dark:text-gray-400">Birim Fiyat</th>
                                  <th className="text-right px-3 py-2 text-gray-500 dark:text-gray-400">KDV %</th>
                                  <th className="text-right px-3 py-2 text-gray-500 dark:text-gray-400">Satır Toplam</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y">
                                {(row.kalemler ?? []).map((k, ki) => (
                                  <tr key={ki} className="hover:bg-gray-50">
                                    <td className="px-3 py-1.5 text-gray-400 dark:text-gray-500">{ki + 1}</td>
                                    <td className="px-3 py-1.5 max-w-[260px] text-gray-800 dark:text-gray-200" title={k.urun_adi}>
                                      {k.urun_kodu && <span className="mr-2 font-mono text-gray-500">{k.urun_kodu}</span>}
                                      {k.urun_adi}
                                    </td>
                                    <td className="px-3 py-1.5 text-right text-gray-700 dark:text-gray-300">{k.miktar}</td>
                                    <td className="px-3 py-1.5 text-gray-500 dark:text-gray-400">{k.birim}</td>
                                    <td className="px-3 py-1.5 text-right text-gray-700 dark:text-gray-300">{fmtAmt(k.birim_fiyat)}</td>
                                    <td className="px-3 py-1.5 text-right text-gray-600 dark:text-gray-300">%{k.kdv_orani}</td>
                                    <td className="px-3 py-1.5 text-right font-medium text-gray-900 dark:text-gray-100">{fmtAmt(k.satir_toplam)}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                )
              })}
            </tbody>
          </table>
        </div>

        <div className="flex gap-3 pb-4">
          <button
            onClick={handleImport}
            disabled={importable === 0}
            className="flex-1 bg-[#C8102E] text-white py-3 rounded-lg font-semibold hover:bg-[#a50d26] disabled:opacity-40"
          >
            İçe Aktar ({importable} fatura)
          </button>
          <button onClick={resetAll} className="px-8 py-3 border rounded-lg text-sm text-gray-600 dark:text-gray-300 hover:bg-gray-50">
            İptal
          </button>
        </div>
      </div>
    )
  }

  // ── Kaydediliyor ──────────────────────────────────────
  if (step === 'importing') {
    return (
      <div className="p-6 flex items-center justify-center min-h-64">
        <div className="text-center space-y-4">
          <div className="w-14 h-14 border-4 border-[#C8102E] border-t-transparent rounded-full animate-spin mx-auto" />
          <p className="text-gray-700 dark:text-gray-300 font-medium">Gelen faturalar kaydediliyor...</p>
          <p className="text-sm text-gray-400 dark:text-gray-500">Lütfen bekleyin, sayfayı kapatmayın.</p>
        </div>
      </div>
    )
  }

  // ── Sonuç ─────────────────────────────────────────────
  if (step === 'done' && importResult) {
    const { eklendi, atilandi, yeniTedarikci, kategoriOzet, results } = importResult
    const eklenenler = results.filter(r => r.status === 'eklendi')
    const hatalılar  = results.filter(r => r.status === 'hata')
    return (
      <div className="p-6 max-w-3xl mx-auto space-y-5">
        <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">İçe Aktarma Sonucu</h2>
        <div className="grid grid-cols-4 gap-3">
          <div className="bg-green-50 border border-green-200 rounded-xl p-4 text-center">
            <div className="text-2xl font-bold text-green-700">{eklendi}</div>
            <div className="text-xs text-green-600 mt-1 font-medium">Fatura Eklendi</div>
          </div>
          <div className="bg-blue-50 border border-blue-200 rounded-xl p-4 text-center">
            <div className="text-2xl font-bold text-blue-700">{yeniTedarikci}</div>
            <div className="text-xs text-blue-600 mt-1 font-medium">Yeni Tedarikçi</div>
          </div>
          <div className="bg-gray-100 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-xl p-4 text-center">
            <div className="text-2xl font-bold text-gray-500 dark:text-gray-400">{atilandi}</div>
            <div className="text-xs text-gray-500 dark:text-gray-400 mt-1 font-medium">Atlandı</div>
          </div>
          <div className="bg-red-50 border border-red-200 rounded-xl p-4 text-center">
            <div className="text-2xl font-bold text-red-600">{hatalılar.length}</div>
            <div className="text-xs text-red-500 mt-1 font-medium">Hatalı</div>
          </div>
        </div>

        {Object.keys(kategoriOzet ?? {}).length > 0 && (
          <div className="bg-white dark:bg-gray-800 border rounded-xl overflow-hidden">
            <div className="px-4 py-3 bg-gray-50 dark:bg-gray-700 border-b">
              <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Kategoriye Göre Gider</h3>
            </div>
            <div className="divide-y">
              {Object.entries(kategoriOzet).map(([kat, sayi]) => (
                <div key={kat} className="flex items-center justify-between px-4 py-2.5">
                  <span className="text-sm text-gray-700 dark:text-gray-300">{kat}</span>
                  <span className="text-sm font-semibold text-gray-900 dark:text-gray-100">{sayi} fatura</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {eklenenler.length > 0 && (
          <div className="bg-white dark:bg-gray-800 border rounded-xl overflow-hidden">
            <div className="px-4 py-3 bg-gray-50 dark:bg-gray-700 border-b">
              <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Eklenen Faturalar</h3>
            </div>
            <div className="divide-y max-h-52 overflow-y-auto">
              {eklenenler.map((r, i) => (
                <div key={i} className="flex items-center justify-between px-4 py-2.5">
                  <div>
                    <span className="text-sm font-medium text-gray-900 dark:text-gray-100">{r.satici_adi}</span>
                    {r.tedarikci_yeni && (
                      <span className="ml-2 text-xs bg-yellow-100 text-yellow-700 px-1.5 py-0.5 rounded-full">Yeni Tedarikçi</span>
                    )}
                    <div className="flex items-center gap-2 mt-0.5">
                      <span className="text-xs text-gray-400 dark:text-gray-500 font-mono">{r.fatura_no}</span>
                      <span className="text-xs text-gray-400 dark:text-gray-500">·</span>
                      <span className="text-xs text-gray-500 dark:text-gray-400">{r.gider_kategorisi}</span>
                    </div>
                  </div>
                  {r.invoice_id && (
                    <Link href={`/cari-hesap/faturalar/${r.invoice_id}`}
                      className="text-xs text-[#C8102E] hover:underline font-medium">
                      Fatura →
                    </Link>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {hatalılar.length > 0 && (
          <div className="bg-white dark:bg-gray-800 border border-red-200 rounded-xl overflow-hidden">
            <div className="px-4 py-3 bg-red-50 border-b border-red-200">
              <h3 className="text-sm font-semibold text-red-800">Hatalı Kayıtlar</h3>
            </div>
            <div className="divide-y max-h-32 overflow-y-auto">
              {hatalılar.map((r, i) => (
                <div key={i} className="px-4 py-2.5">
                  <div className="text-sm text-red-700 font-mono">{r.fatura_no || r.filename}</div>
                  <div className="text-xs text-red-500">{r.error}</div>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="flex gap-3">
          <Link href="/cari-hesap/gelen-faturalar"
            className="flex-1 bg-[#C8102E] text-white py-3 rounded-lg font-semibold hover:bg-[#a50d26] text-center">
            Gelen Faturalara Git
          </Link>
          <Link href="/cari-hesap/gider-raporu"
            className="px-6 py-3 border rounded-lg text-sm text-gray-600 dark:text-gray-300 hover:bg-gray-50 text-center">
            Gider Raporu
          </Link>
          <button onClick={resetAll} className="px-6 py-3 border rounded-lg text-sm text-gray-600 dark:text-gray-300 hover:bg-gray-50">
            Yeni Import
          </button>
        </div>
      </div>
    )
  }

  return null
}

// ════════════════════════════════════════════════════════
//  ANA SAYFA
// ════════════════════════════════════════════════════════

function TabContent() {
  const searchParams = useSearchParams()
  const rawTab = searchParams.get('tab')
  const initialTab: 'pdf' | 'gelen-pdf' = rawTab === 'gelen-pdf' ? 'gelen-pdf' : 'pdf'
  const [activeTab, setActiveTab] = useState<'pdf' | 'gelen-pdf'>(initialTab)

  return (
    <div className="flex flex-col h-full">
      <div className="bg-white dark:bg-gray-800 border-b px-6 flex-shrink-0">
        <nav className="flex gap-1 -mb-px">
          {[
            { id: 'pdf',       label: 'Giden Fatura Yükle' },
            { id: 'gelen-pdf', label: 'Gelen Fatura Yükle' },
          ].map(tab => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id as 'pdf' | 'gelen-pdf')}
              className={`px-4 py-3 text-sm font-medium whitespace-nowrap border-b-2 transition-colors ${
                activeTab === tab.id
                  ? 'border-[#C8102E] text-[#C8102E]'
                  : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-800 hover:border-gray-300'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </nav>
      </div>
      {activeTab === 'pdf' ? <PdfFaturaImport /> : <GelenPdfFaturaImport />}
    </div>
  )
}

export default function EFaturaImportPage() {
  return (
    <Suspense fallback={<div className="p-6 text-center text-sm text-gray-400 dark:text-gray-500">Yükleniyor...</div>}>
      <TabContent />
    </Suspense>
  )
}
