'use client'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/client'
import { resolveBranch, branchSourceLabel } from '@/lib/invoice-import/preview-row-state'
import { debugImport, maskName, maskTaxNo } from '@/lib/invoice-import/debug-log'
import {
  PARSE_BATCH_DELAY_MS,
  chunkEntries,
  extractPdfEntries,
  validateUploadSize,
  type SkippedFile,
} from '@/lib/invoice-import/zip-batch'
import { matchCustomerForImport, type CustomerMatchCandidate } from '@/lib/customer-matching'
import { KOKLU_VKN } from '@/lib/invoice-import/preview-row-state'
import { fmtAmt, normNo, normVkn, type Sube } from '../_lib/shared'
import {
  recomputeOutgoingRow,
  type ParsedInvoice,
  type PdfImportResult,
  type PdfPreviewRow,
  type PdfRowStatus,
  type PdfStep,
} from '../_lib/outgoing'
import { IssueList } from './IssueList'
import { PdfEditModal } from './PdfEditModal'

export function PdfFaturaImport() {
  // `createClient()` her render'da yeni bir nesne döndürür; useMemo olmadan
  // effect bağımlılığı olarak verilemez (sonsuz döngü). Oturum başına tek istemci.
  const supabase = useMemo(() => createClient(), [])
  const fileRef = useRef<HTMLInputElement>(null)
  const [step, setStep] = useState<PdfStep>('upload')
  const [error, setError] = useState('')
  const [previewRows, setPreviewRows] = useState<PdfPreviewRow[]>([])
  const [importResult, setImportResult] = useState<PdfImportResult | null>(null)
  const [subeler, setSubeler] = useState<Sube[]>([])
  const [globalSubeId, setGlobalSubeId] = useState<string | null>(null)
  const [editRowIdx, setEditRowIdx] = useState<number | null>(null)
  const [customers, setCustomers] = useState<CustomerMatchCandidate[]>([])
  const [parseProgress, setParseProgress] = useState('')
  const [parsedCount, setParsedCount] = useState(0)
  const [totalPdfCount, setTotalPdfCount] = useState(0)
  const [skippedFiles, setSkippedFiles] = useState<SkippedFile[]>([])

  // Şubeleri ve müşterileri yükle; Erzincan Merkez varsayılan şube olur.
  useEffect(() => {
    async function load() {
      const [{ data: branchData }, { data: customerData }] = await Promise.all([
        supabase.from('subeler').select('id, ad').order('ad'),
        supabase
          .from('customers')
          .select('id, full_name, tax_number, tc_kimlik, address')
          .eq('is_active', true)
          .order('full_name'),
      ])
      const branches = (branchData ?? []) as Sube[]
      if (branches.length > 0) {
        setSubeler(branches)
        const erzincan = branches.find(branch => branch.ad === 'Erzincan Merkez')
        if (erzincan) setGlobalSubeId(erzincan.id)
      }
      if (customerData) setCustomers(customerData as CustomerMatchCandidate[])
    }
    load()
  }, [supabase])

  /** Tek bir PDF'i kanonik parse endpoint'ine gönderir. */
  async function parseOnePdf(blob: Blob, name: string): Promise<ParsedInvoice[]> {
    const fd = new FormData()
    fd.append('file', new File([blob], name, { type: 'application/pdf' }))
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
    return (envelope.data?.invoices ?? []) as ParsedInvoice[]
  }

  async function handleFile(file: File) {
    const lowerName = file.name.toLowerCase()
    const sizeError = validateUploadSize(file)
    if (sizeError) {
      setError(sizeError)
      return
    }
    setStep('parsing')
    setError('')
    setSkippedFiles([])

    try {
      // ── Parse ───────────────────────────────────────────────────
      // ZIP istemcide açılır ve PDF'ler tek tek gönderilir. Eskiden tüm arşiv
      // tek istekte gidiyordu ve 4 MB'ı aşan her ZIP reddediliyordu; gelen
      // fatura tarafındaki parçalama burada da uygulanıyor.
      const invoices: ParsedInvoice[] = []
      const skippedFiles: SkippedFile[] = []

      if (lowerName.endsWith('.zip')) {
        setParseProgress('ZIP açılıyor...')
        const { entries, skipped } = await extractPdfEntries(file)
        skippedFiles.push(...skipped)
        if (entries.length === 0) {
          throw new Error(skipped.length > 0
            ? `ZIP içindeki PDF'ler işlenemedi: ${skipped.map(f => `${f.name} (${f.reason})`).join(', ')}`
            : 'ZIP içinde PDF dosyası bulunamadı.')
        }
        setTotalPdfCount(entries.length)
        const chunks = chunkEntries(entries)
        let processed = 0
        for (const [chunkIndex, batch] of chunks.entries()) {
          const batchResults = await Promise.all(batch.map(async entry => {
            try {
              return { name: entry.name, invoices: await parseOnePdf(entry.blob, entry.name), reason: null as string | null }
            } catch (err) {
              return {
                name: entry.name,
                invoices: [] as ParsedInvoice[],
                reason: err instanceof Error ? err.message : 'Bağlantı hatası',
              }
            }
          }))
          for (const result of batchResults) {
            if (result.invoices.length > 0) invoices.push(...result.invoices)
            else skippedFiles.push({ name: result.name, reason: result.reason ?? 'Fatura çıkarılamadı' })
          }
          processed += batch.length
          setParsedCount(processed)
          setParseProgress(`Parse ediliyor: ${processed}/${entries.length}`)
          if (chunkIndex < chunks.length - 1) {
            await new Promise(r => setTimeout(r, PARSE_BATCH_DELAY_MS))
          }
        }
      } else {
        setParseProgress('PDF analiz ediliyor...')
        invoices.push(...(await parseOnePdf(file, file.name)))
      }

      if (invoices.length === 0) {
        const detay = skippedFiles.length > 0
          ? ` Okunamayan dosyalar: ${skippedFiles.map(f => `${f.name} (${f.reason})`).join(', ')}`
          : ''
        throw new Error(`Geçerli fatura bulunamadı.${detay}`)
      }
      setSkippedFiles(skippedFiles)

      // ── Mevcut fatura no ve müşteri bilgilerini çek ───────────
      const [{ data: invData }, { data: custData }] = await Promise.all([
        supabase.from('invoices').select('invoice_number, invoice_date, total_amount').eq('invoice_type', 'satis'),
        supabase.from('customers').select('id, full_name, tax_number, tc_kimlik, address'),
      ])
      const existingNos = new Set(
        ((invData ?? []) as Array<{ invoice_number: string | null }>).map(i => normNo(i.invoice_number)),
      )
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
    setParseProgress('')
    setParsedCount(0)
    setTotalPdfCount(0)
    setSkippedFiles([])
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
          <p className="text-gray-700 dark:text-gray-300 font-medium">PDF&apos;ler analiz ediliyor...</p>
          <p className="text-sm text-[#C8102E] font-medium">{parseProgress || 'Fatura okunuyor, lütfen bekleyin.'}</p>
          {totalPdfCount > 0 && (
            <div className="space-y-1 w-full max-w-sm mx-auto">
              <div className="w-full bg-gray-200 dark:bg-gray-700 rounded-full h-2">
                <div
                  className="bg-[#C8102E] h-2 rounded-full transition-all duration-300"
                  style={{ width: `${Math.round((parsedCount / totalPdfCount) * 100)}%` }}
                />
              </div>
              <p className="text-xs text-gray-400 dark:text-gray-500">{parsedCount} / {totalPdfCount} PDF</p>
            </div>
          )}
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
          </div>
        )}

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
