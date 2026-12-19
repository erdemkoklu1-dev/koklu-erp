/**
 * Gelen (alış) fatura import tipleri, gider kategorileri ve durum hesaplaması.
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
import type { SupplierMatchMethod } from '@/lib/gelen-fatura-supplier-matching'
import { normalizeName } from './shared'

export const GIDER_KATEGORILERI = [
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

export const DEFAULT_GIDER_KATEGORI = 'Genel Gider'

export function suggestIncomingExpenseCategory(supplierName: string | null | undefined): string | null {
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

export type GelenPdfItem = {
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

export type GelenParsedInvoice = {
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

export type GelenPdfRowStatus = PreviewRowStatus
export type GelenSupplierMatchStatus = 'existing' | 'new' | 'suspicious'
export type GelenDuplicateStatus = 'duplicate' | 'not_duplicate'
export type GelenParseStatus = PreviewParseStatus
export type GelenImportStatus = PreviewImportStatus
export type GelenPrimaryPreviewStatus = 'duplicate' | 'parse_error' | 'eksik_bilgi' | 'manual_review' | 'existing_supplier' | 'new_supplier'
export type GelenPreviewFilter = GelenPrimaryPreviewStatus | null

export type GelenSupplierForMatch = {
  id: string | null
  name: string | null
  taxNo: string | number | null
  source: 'invoice' | 'manual'
  table: 'invoices' | 'tedarikciler'
  nameColumn: 'supplier_name' | 'firma_adi'
  taxColumn: 'supplier_tax_no' | 'vergi_no'
}

export type GelenSupplierMatchSourceResponse = {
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

export type GelenPdfPreviewRow = GelenParsedInvoice & {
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
export function recomputeIncomingRow(row: GelenPdfPreviewRow): GelenPdfPreviewRow {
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

export type GelenPdfStep = 'upload' | 'parsing' | 'preview' | 'importing' | 'done'

export type GelenPdfImportResult = {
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

export type ExistingIncomingInvoice = {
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
export function getPrimaryPreviewStatus(row: GelenPdfPreviewRow): GelenPrimaryPreviewStatus {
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
export function applyIncomingCategory(row: GelenPdfPreviewRow, category: string): GelenPdfPreviewRow {
  const kategoriKesin = category !== DEFAULT_GIDER_KATEGORI || row.categorySuggestion === category
  return recomputeIncomingRow({ ...row, editedKategori: category, kategoriKesin })
}
