/**
 * Giden (satış) fatura import tipleri ve durum hesaplaması.
 *
 * `recomputeOutgoingRow`, gelen taraftaki karşılığıyla **aynı**
 * `computeRowState` fonksiyonunu kullanır; iki kopya kural seti yoktur.
 */
import {
  computeRowState,
  summarizeIssues,
  type BranchSource,
  type Issue,
  type PreviewImportStatus,
  type PreviewParseStatus,
  type PreviewRowStatus,
} from '@/lib/invoice-import/preview-row-state'
import type { CustomerMatchCandidate } from '@/lib/customer-matching'

export type PdfInvoiceItem = {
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

export type ParsedInvoice = {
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

export type PdfRowStatus = PreviewRowStatus

export type PdfPreviewRow = ParsedInvoice & {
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
export function recomputeOutgoingRow(row: PdfPreviewRow): PdfPreviewRow {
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

export function calcItemsSubtotal(items: PdfInvoiceItem[]): number {
  return Math.round(items.reduce((sum, item) => {
    const line = Number(item.satir_toplam)
    if (Number.isFinite(line) && line > 0) return sum + line
    return sum + (Number(item.miktar) || 0) * (Number(item.birim_fiyat) || 0)
  }, 0) * 100) / 100
}

export function makeEmptyItem(idx: number): PdfInvoiceItem {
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

export type PdfStep = 'upload' | 'parsing' | 'preview' | 'importing' | 'done'

export type PdfImportResult = {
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
