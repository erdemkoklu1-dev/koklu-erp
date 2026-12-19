'use client'
import { useState } from 'react'
import { computeRowState } from '@/lib/invoice-import/preview-row-state'
import type { Sube } from '../_lib/shared'
import { calcItemsSubtotal, makeEmptyItem } from '../_lib/outgoing'
import {
  DEFAULT_GIDER_KATEGORI,
  GIDER_KATEGORILERI,
  type GelenPdfItem,
  type GelenPdfPreviewRow,
} from '../_lib/incoming'
import { IssueList } from './IssueList'
import { UrunAutocomplete } from './UrunAutocomplete'

export function GelenPdfEditModal({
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
