'use client'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/client'
import { inferCityFromAddress } from '@/lib/branches/branch-inference'
import {
  matchExistingSupplier,
  normalizeSupplierName,
  normalizeSupplierTaxNo,
} from '@/lib/gelen-fatura-supplier-matching'
import { branchSourceLabel, resolveBranch } from '@/lib/invoice-import/preview-row-state'
import { debugImport, maskName, maskTaxNo } from '@/lib/invoice-import/debug-log'
import {
  PARSE_BATCH_DELAY_MS,
  chunkEntries,
  extractPdfEntries,
  validateUploadSize,
  type SkippedFile,
} from '@/lib/invoice-import/zip-batch'
import { fmtAmt, normalizeInvoiceNo, type Sube } from '../_lib/shared'
import {
  DEFAULT_GIDER_KATEGORI,
  GIDER_KATEGORILERI,
  applyIncomingCategory,
  getPrimaryPreviewStatus,
  recomputeIncomingRow,
  suggestIncomingExpenseCategory,
  type GelenDuplicateStatus,
  type GelenParsedInvoice,
  type GelenPdfImportResult,
  type GelenPdfPreviewRow,
  type GelenPdfStep,
  type GelenPreviewFilter,
  type GelenPrimaryPreviewStatus,
  type GelenSupplierMatchSourceResponse,
  type GelenSupplierMatchStatus,
} from '../_lib/incoming';
import { IssueList } from './IssueList'
import { GelenPdfEditModal } from './GelenPdfEditModal'

export function GelenPdfFaturaImport() {
  // `createClient()` her render'da yeni bir nesne döndürür; useMemo olmadan
  // effect bağımlılığı olarak verilemez (sonsuz döngü). Oturum başına tek istemci.
  const supabase = useMemo(() => createClient(), [])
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
  const [skippedFiles, setSkippedFiles] = useState<SkippedFile[]>([])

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
  }, [supabase])

  async function handleFile(file: File) {
    const lowerName = file.name.toLowerCase()
    const sizeError = validateUploadSize(file)
    if (sizeError) {
      setError(sizeError)
      return
    }
    setStep('parsing')
    setError('')
    setParseProgress('Dosya hazırlanıyor...')
    setParsedCount(0)
    setTotalPdfCount(0)

    try {
      const allInvoices: GelenParsedInvoice[] = []
      // Parse edilemeyen dosyalar; önizlemede açıkça gösterilir.
      const skippedFiles: SkippedFile[] = []

      if (lowerName.endsWith('.zip')) {
        // ZIP istemcide açılır: her istek gövdesi tek bir PDF kadardır, böylece
        // Vercel'in 4,5 MB gövde limiti aşılmaz.
        setParseProgress('ZIP açılıyor...')
        const { entries: pdfEntries, skipped } = await extractPdfEntries(file)
        skippedFiles.push(...skipped)
        if (pdfEntries.length === 0) {
          throw new Error(skipped.length > 0
            ? `ZIP içindeki PDF'ler işlenemedi: ${skipped.map(f => `${f.name} (${f.reason})`).join(', ')}`
            : 'ZIP içinde PDF dosyası bulunamadı.')
        }
        setTotalPdfCount(pdfEntries.length)
        setParseProgress(`${pdfEntries.length} PDF bulundu, parse ediliyor...`)

        const chunks = chunkEntries(pdfEntries)
        let processed = 0
        for (const [chunkIndex, batch] of chunks.entries()) {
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
          processed += batch.length
          setParsedCount(processed)
          setParseProgress(`Parse ediliyor: ${processed}/${pdfEntries.length}`)
          if (chunkIndex < chunks.length - 1) {
            await new Promise(r => setTimeout(r, PARSE_BATCH_DELAY_MS))
          }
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
        allInvoices.push(...(data.invoices ?? []))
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
          <p className="text-gray-700 dark:text-gray-300 font-medium">Gelen fatura PDF&apos;leri analiz ediliyor...</p>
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
              Tümünü Erzincan&apos;a Ata
            </button>
          )}
          {istanbulSube && (
            <button onClick={() => applyGlobalSube(istanbulSube.id)}
              className="text-xs bg-blue-100 hover:bg-blue-200 text-blue-800 px-3 py-1.5 rounded-lg font-medium transition-colors">
              Tümünü İstanbul&apos;a Ata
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
