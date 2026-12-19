'use client'
import { useEffect, useRef, useState } from 'react'
import { computeRowState } from '@/lib/invoice-import/preview-row-state'
import type { CustomerMatchCandidate } from '@/lib/customer-matching'
import type { Sube } from '../_lib/shared'
import { calcItemsSubtotal, makeEmptyItem, type PdfInvoiceItem, type PdfPreviewRow } from '../_lib/outgoing'
import { IssueList } from './IssueList'
import { UrunAutocomplete } from './UrunAutocomplete'

export function PdfEditModal({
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

  // Ödenecek Tutar boşsa kalem toplamından türetilir — aşağıdaki `finalTutar`.
  //
  // Eskiden bu bir `useEffect` + `setTutar` idi ve her kalem düzenlemesinde
  // zincirleme render tetikliyordu (react-hooks/set-state-in-effect). Türetilmiş
  // bir değer olduğu için artık render sırasında hesaplanıyor.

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
              <input type="number" value={finalTutar} onChange={e => setTutar(e.target.value)} step="0.01" min="0"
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
