/**
 * Fatura içe aktarma önizlemesinin **tek durum kaynağı**.
 *
 * ── NEDEN BU DOSYA VAR ──────────────────────────────────────────────────────
 * Önceden `cari-hesap/fatura-import/page.tsx` içinde durum, birbirinden habersiz
 * beş ayrı yerde hesaplanıyordu: ilk önizleme kurulumu, satır içi şube select'i,
 * `applyGlobalSube`, `applyIncomingCategory` ve Düzenle modalının kaydı. Her biri
 * `rowStatus`/`importStatus`/`hata` üçlüsünü kendi kurallarıyla yazıyordu ve
 * bazıları "zaten critical_error ise dokunma" diye erken dönüyordu. Sonuç:
 *
 *   • bir satır bir kez `critical_error` olduğunda **hiçbir kullanıcı eylemiyle**
 *     temizlenemiyordu (kalıcı kilit),
 *   • şube mesajı tarih/kalem hatasının üzerine yazıldığı için kullanıcı gerçek
 *     sorunu hiç görmüyordu,
 *   • sayaç kartları satırı aynı anda hem "eklenecek" hem "hata" sayabiliyordu.
 *
 * Buradaki sözleşme: **durum yalnızca güncel veriden türetilir, geçmiş etiketten
 * değil.** `computeRowState` saf bir fonksiyondur; aynı girdi her zaman aynı
 * çıktıyı verir, geçmiş `parseStatus` değerine bakmaz, erken dönüş yapmaz.
 *
 * Modül bilinçli olarak bağımlılıksızdır (yalnız iki saf yardımcı import eder),
 * böylece hem 'use client' bileşeninden hem `node --test` altından çalışır.
 */

import { isOwnCompanySupplierName } from '../gelen-fatura-parser-v2/supplierClassifier.ts'
import { inferCityFromAddress, suggestBranchByCity } from '../branches/branch-inference.ts'

/** Köklü Yangın'ın VKN'si. Gelen faturada bu taraf **her zaman alıcıdır**. */
export const KOKLU_VKN = '5830028164'

export type IssueSeverity = 'blocking' | 'warning'

/**
 * Issue kodları. Alan bazlıdır: her kod tek bir düzenlenebilir alana işaret eder,
 * böylece UI her blocking issue için bir düzeltme yolu gösterebilir.
 */
export type IssueCode =
  | 'DUPLICATE'
  | 'PARSE_FAILED'
  | 'MISSING_INVOICE_NO'
  | 'MISSING_DATE'
  | 'INVALID_DATE'
  | 'MISSING_TOTAL'
  | 'NO_ITEMS'
  | 'MISSING_SUPPLIER'
  | 'MISSING_CUSTOMER'
  | 'OWN_COMPANY_AS_SUPPLIER'
  | 'AMBIGUOUS_CUSTOMER_MATCH'
  | 'MISSING_BRANCH'
  | 'ARITHMETIC_MISMATCH'
  | 'TOTAL_MISMATCH'
  | 'KDV_MISMATCH'
  | 'INVALID_TAX_NO'
  | 'CATEGORY_UNCONFIRMED'
  | 'SUSPICIOUS_SUPPLIER_MATCH'

/** Issue'nun bağlı olduğu düzenlenebilir alan. UI bu alana odaklanır. */
export type IssueField =
  | 'fatura_no'
  | 'fatura_tarihi'
  | 'odenecek_tutar'
  | 'kalemler'
  | 'tedarikci'
  | 'musteri'
  | 'sube_id'
  | 'kategori'
  | 'genel'

export interface Issue {
  code: IssueCode
  field: IssueField
  severity: IssueSeverity
  message: string
}

export type PreviewParseStatus = 'clean' | 'manual_review' | 'critical_error'
export type PreviewImportStatus = 'importable' | 'blocked' | 'skipped_duplicate'

/**
 * Satırın kullanıcıya gösterilen tek rozeti.
 *
 * `hata` yalnız **gerçekten parse edilemeyen** satır içindir. Şube/kategori gibi
 * kullanıcının tek tıkla çözebileceği eksikler `eksik_bilgi`dir — bunlar parse
 * hatası değildir ve "Parse Hatası" rozeti göstermezler.
 */
export type PreviewRowStatus =
  | 'eklenecek'
  | 'yeni_tedarikci'
  | 'yeni_musteri'
  | 'supheli_eslesme'
  | 'manuel_kategori'
  | 'eksik_bilgi'
  | 'duplicate'
  | 'hata'

export interface RowState {
  parseStatus: PreviewParseStatus
  importStatus: PreviewImportStatus
  rowStatus: PreviewRowStatus
  issues: Issue[]
}

export interface RowStateItem {
  urun_adi?: string | null
  miktar?: number | null
  birim_fiyat?: number | null
  iskonto_tutari?: number | null
  kdv_orani?: number | null
  satir_toplam?: number | null
}

export type CounterpartyMatch = 'existing' | 'new' | 'suspicious'

export interface RowStateInput {
  /** `'gelen'` = tedarikçi faturası (alış), `'giden'` = müşteri faturası (satış). */
  direction: 'gelen' | 'giden'
  faturaNo: string | null | undefined
  faturaTarihi: string | null | undefined
  /** Kullanıcının düzenlediği değer varsa o; yoksa parse edilen ödenecek tutar. */
  toplamTutar: number | null | undefined
  kalemler: RowStateItem[] | null | undefined
  /** Fatura başlığındaki matrah (ara toplam). */
  kdvMatrahi?: number | null
  /** Fatura başlığındaki toplam KDV. */
  kdvTutari?: number | null
  /** Gelen'de tedarikçi, giden'de müşteri adı. */
  karsiTarafAdi: string | null | undefined
  /** Gelen'de tedarikçi, giden'de müşteri VKN/TCKN'si. */
  karsiTarafVkn?: string | null
  /** Cari eşleşme durumu; giden tarafta `suspicious` kullanıcı seçimi bekler. */
  karsiTarafEslesme?: CounterpartyMatch
  subeId: string | null | undefined
  /** Yalnız gelen fatura: seçili gider kategorisi. */
  kategori?: string | null
  /** Kategori gerçekten belirlendi mi (AI/öneri/kullanıcı), yoksa varsayılan mı? */
  kategoriKesin?: boolean
  duplicate: boolean
  /**
   * Parse hattı satır için **kullanılabilir hiçbir veri üretemedi**.
   * Sadece "uyarı var" demek değildir; bunu çağıran taraf hesaplar.
   */
  parseFailed?: boolean
}

/** Tutar karşılaştırmalarında kuruş toleransı. */
const CENT = 0.01

/** Makul fatura tarihi aralığı — bu dışı neredeyse kesin parse hatasıdır. */
const MIN_YEAR = 2000
const MAX_YEAR_OFFSET = 1

function text(value: string | null | undefined): string {
  return (value ?? '').trim()
}

function digits(value: string | null | undefined): string {
  return (value ?? '').replace(/\D/g, '')
}

function num(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/**
 * Satır aritmetiği toleransı.
 *
 * Mutlak kuruş toleransı tek başına yetmez: iskonto oranı yuvarlaması büyük
 * satırlarda birkaç kuruş kaydırabilir. Bu yüzden **göreli** bir pay eklenir.
 * Amaç mikro yuvarlamayı affetmek, `2026000120563 × ₺270,36 = ₺270,36` gibi
 * mertebe hatasını yakalamaktır.
 */
function lineTolerance(expected: number, actual: number): number {
  return Math.max(0.05, 0.005 * Math.max(Math.abs(expected), Math.abs(actual)))
}

/** `YYYY-MM-DD` tarihini doğrular ve makul aralıkta olup olmadığını söyler. */
export function isReasonableInvoiceDate(value: string | null | undefined, today = new Date()): boolean {
  const raw = text(value)
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw)
  if (!m) return false
  const [, y, mo, d] = m
  const year = Number(y)
  const month = Number(mo)
  const day = Number(d)
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const parsed = new Date(Date.UTC(year, month - 1, day))
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) {
    return false
  }
  if (year < MIN_YEAR) return false
  if (year > today.getUTCFullYear() + MAX_YEAR_OFFSET) return false
  return true
}

/**
 * Satır kalemlerinin aritmetik invariant'larını denetler.
 *
 * `miktar × birim fiyat − iskonto ≈ satır net`. İhlal eden her satır için
 * blocking bir `ARITHMETIC_MISMATCH` üretilir — TSE faturasındaki
 * "seri no miktara dönüştü" hata sınıfı tam olarak buraya düşer.
 */
export function checkLineArithmetic(items: RowStateItem[]): Issue[] {
  const issues: Issue[] = []
  items.forEach((item, index) => {
    const miktar = num(item.miktar)
    const fiyat = num(item.birim_fiyat)
    const net = num(item.satir_toplam)
    if (miktar === null || fiyat === null || net === null) return
    // Fiyatı veya neti olmayan satır zaten NO_ITEMS/eksik veri yoluyla ele alınır.
    if (net === 0 && fiyat === 0) return
    const iskonto = num(item.iskonto_tutari) ?? 0
    const beklenen = miktar * fiyat - iskonto
    if (Math.abs(beklenen - net) > lineTolerance(beklenen, net)) {
      issues.push({
        code: 'ARITHMETIC_MISMATCH',
        field: 'kalemler',
        severity: 'blocking',
        message:
          `Kalem ${index + 1}: miktar × birim fiyat − iskonto = ` +
          `${beklenen.toFixed(2)} fakat satır toplamı ${net.toFixed(2)}. ` +
          `Miktar veya birim fiyat yanlış okunmuş olabilir.`,
      })
    }
  })
  return issues
}

/**
 * Başlık toplamlarını denetler.
 *
 * Bunlar **warning**'dir, blocking değil: tevkifat, stopaj ve diğer vergiler
 * matrah+KDV eşitliğini meşru biçimde bozabilir. Satır aritmetiğinin aksine
 * burada bir sapma "parse kesin yanlış" demek değildir; kullanıcıya gösterilir,
 * satır `manual_review` olur ama içe aktarma kilitlenmez.
 */
export function checkHeaderTotals(input: RowStateInput): Issue[] {
  const issues: Issue[] = []
  const items = input.kalemler ?? []
  const matrah = num(input.kdvMatrahi)
  const kdv = num(input.kdvTutari)
  const odenecek = num(input.toplamTutar)

  if (items.length > 0 && matrah !== null) {
    const satirToplami = items.reduce((sum, item) => sum + (num(item.satir_toplam) ?? 0), 0)
    if (satirToplami > 0 && Math.abs(satirToplami - matrah) > Math.max(CENT, 0.005 * matrah)) {
      issues.push({
        code: 'TOTAL_MISMATCH',
        field: 'kalemler',
        severity: 'warning',
        message: `Kalem netleri toplamı (${satirToplami.toFixed(2)}) matrah (${matrah.toFixed(2)}) ile uyuşmuyor.`,
      })
    }
  }

  if (matrah !== null && kdv !== null && odenecek !== null) {
    const beklenen = matrah + kdv
    if (Math.abs(beklenen - odenecek) > Math.max(CENT, 0.005 * Math.abs(odenecek))) {
      issues.push({
        code: 'TOTAL_MISMATCH',
        field: 'odenecek_tutar',
        severity: 'warning',
        message:
          `Matrah + KDV = ${beklenen.toFixed(2)} fakat ödenecek tutar ${odenecek.toFixed(2)}. ` +
          `Ek vergi/tevkifat yoksa tutarlar hatalı okunmuş olabilir.`,
      })
    }
  }

  // KDV tutarı var ama hiçbir kalemde KDV oranı yok → TSE'deki "%0 KDV + ₺54,07"
  // çelişkisi. Parse "temiz" sayılamaz.
  if (kdv !== null && kdv > CENT && items.length > 0) {
    const kdvliKalemVar = items.some(item => (num(item.kdv_orani) ?? 0) > 0)
    if (!kdvliKalemVar) {
      issues.push({
        code: 'KDV_MISMATCH',
        field: 'kalemler',
        severity: 'warning',
        message: `Fatura KDV'si ${kdv.toFixed(2)} fakat hiçbir kalemde KDV oranı yok (%0).`,
      })
    }
  }

  return issues
}

/**
 * Satırın tüm issue'larını **güncel veriden** üretir.
 *
 * Mesajlar birbirini ezmez: her issue listede ayrı bir giriştir, çağıran taraf
 * hepsini gösterir.
 */
export function collectIssues(input: RowStateInput, today = new Date()): Issue[] {
  const issues: Issue[] = []

  if (input.duplicate) {
    issues.push({
      code: 'DUPLICATE',
      field: 'genel',
      severity: 'blocking',
      message: 'Bu fatura sistemde zaten mevcut.',
    })
    // Duplicate satır hiçbir eylemle içe aktarılamaz; başka issue aramak gereksiz
    // gürültü üretir.
    return issues
  }

  if (input.parseFailed) {
    issues.push({
      code: 'PARSE_FAILED',
      field: 'genel',
      severity: 'blocking',
      message: 'Fatura okunamadı; dosyadan hiçbir kullanılabilir alan çıkarılamadı.',
    })
  }

  if (!text(input.faturaNo)) {
    issues.push({
      code: 'MISSING_INVOICE_NO',
      field: 'fatura_no',
      severity: 'blocking',
      message: 'Fatura numarası okunamadı. Düzenle ile girin.',
    })
  }

  const tarih = text(input.faturaTarihi)
  if (!tarih) {
    issues.push({
      code: 'MISSING_DATE',
      field: 'fatura_tarihi',
      severity: 'blocking',
      message: 'Fatura tarihi okunamadı. Düzenle ile girin.',
    })
  } else if (!isReasonableInvoiceDate(tarih, today)) {
    issues.push({
      code: 'INVALID_DATE',
      field: 'fatura_tarihi',
      severity: 'blocking',
      message: `Fatura tarihi geçersiz veya makul aralık dışında (${tarih}).`,
    })
  }

  const tutar = num(input.toplamTutar)
  if (tutar === null || tutar <= 0) {
    issues.push({
      code: 'MISSING_TOTAL',
      field: 'odenecek_tutar',
      severity: 'blocking',
      message: 'Ödenecek tutar okunamadı. Düzenle ile girin.',
    })
  }

  const items = (input.kalemler ?? []).filter(item => text(item.urun_adi))
  if (items.length === 0) {
    issues.push({
      code: 'NO_ITEMS',
      field: 'kalemler',
      severity: 'blocking',
      message: 'Fatura kalemi bulunamadı. Düzenle ile en az bir kalem girin.',
    })
  }

  const ad = text(input.karsiTarafAdi)
  const vkn = digits(input.karsiTarafVkn)

  if (input.direction === 'gelen') {
    // Köklü hiçbir zaman gelen faturanın satıcısı olamaz.
    if (vkn === KOKLU_VKN || isOwnCompanySupplierName(input.karsiTarafAdi)) {
      issues.push({
        code: 'OWN_COMPANY_AS_SUPPLIER',
        field: 'tedarikci',
        severity: 'blocking',
        message: 'Satıcı kendi firmamız olarak okunmuş. Doğru tedarikçiyi Düzenle ile girin.',
      })
    } else if (!ad) {
      issues.push({
        code: 'MISSING_SUPPLIER',
        field: 'tedarikci',
        severity: 'blocking',
        message: 'Tedarikçi adı okunamadı. Düzenle ile girin.',
      })
    }
    if (input.karsiTarafEslesme === 'suspicious') {
      issues.push({
        code: 'SUSPICIOUS_SUPPLIER_MATCH',
        field: 'tedarikci',
        severity: 'warning',
        message: 'Tedarikçi yalnız benzer unvanla eşleşti; doğruluğunu kontrol edin.',
      })
    }
  } else {
    if (!ad) {
      issues.push({
        code: 'MISSING_CUSTOMER',
        field: 'musteri',
        severity: 'blocking',
        message: 'Müşteri adı okunamadı. Düzenle ile girin.',
      })
    }
    if (input.karsiTarafEslesme === 'suspicious') {
      issues.push({
        code: 'AMBIGUOUS_CUSTOMER_MATCH',
        field: 'musteri',
        severity: 'blocking',
        message: 'Müşteri eşleşmesi şüpheli. Mevcut müşteriyi seçin veya yeni müşteri olarak işaretleyin.',
      })
    }
  }

  if (vkn && vkn.length !== 10 && vkn.length !== 11) {
    issues.push({
      code: 'INVALID_TAX_NO',
      field: input.direction === 'gelen' ? 'tedarikci' : 'musteri',
      severity: 'warning',
      message: `VKN 10, TCKN 11 hane olmalı; okunan değer ${vkn.length} hane.`,
    })
  }

  if (!text(input.subeId)) {
    issues.push({
      code: 'MISSING_BRANCH',
      field: 'sube_id',
      severity: 'blocking',
      message: 'Şube seçilmedi. Satırdan veya toplu şube seçiminden atayın.',
    })
  }

  if (input.direction === 'gelen' && input.kategoriKesin === false) {
    issues.push({
      code: 'CATEGORY_UNCONFIRMED',
      field: 'kategori',
      severity: 'warning',
      message: 'Gider kategorisi otomatik belirlenemedi; varsayılan kullanılıyor.',
    })
  }

  issues.push(...checkLineArithmetic(items))
  issues.push(...checkHeaderTotals(input))

  return issues
}

/**
 * Önizleme satırının durumunu **yalnız güncel veriden** hesaplar.
 *
 * Geçmiş `parseStatus` değerine bakmaz; "zaten critical_error ise dokunma"
 * türünde erken dönüş yoktur. Kullanıcı eksikleri giderdiğinde satır kendiliğinden
 * `importable` olur.
 */
export function computeRowState(input: RowStateInput, today = new Date()): RowState {
  const issues = collectIssues(input, today)
  const blocking = issues.filter(issue => issue.severity === 'blocking')

  if (input.duplicate) {
    return {
      parseStatus: 'clean',
      importStatus: 'skipped_duplicate',
      rowStatus: 'duplicate',
      issues,
    }
  }

  // "Parse Hatası" rozeti yalnız gerçekten okunamayan satır içindir: parse hattı
  // çökmüş ya da fatura no / tarih / tutar / kalem dördü de yok. Şube veya
  // kategori eksikliği parse hatası DEĞİLDİR.
  const hardParseCodes = new Set<IssueCode>([
    'PARSE_FAILED',
    'MISSING_INVOICE_NO',
    'MISSING_DATE',
    'INVALID_DATE',
    'MISSING_TOTAL',
    'NO_ITEMS',
  ])
  const hardParseIssues = blocking.filter(issue => hardParseCodes.has(issue.code))
  const unreadable = input.parseFailed === true || hardParseIssues.length >= 4

  const parseStatus: PreviewParseStatus = unreadable
    ? 'critical_error'
    : issues.length > 0
      ? 'manual_review'
      : 'clean'

  const importStatus: PreviewImportStatus = blocking.length > 0 ? 'blocked' : 'importable'

  let rowStatus: PreviewRowStatus
  if (unreadable) {
    rowStatus = 'hata'
  } else if (blocking.length > 0) {
    rowStatus = 'eksik_bilgi'
  } else if (issues.some(issue => issue.code === 'CATEGORY_UNCONFIRMED')) {
    rowStatus = 'manuel_kategori'
  } else if (input.karsiTarafEslesme === 'new') {
    rowStatus = input.direction === 'gelen' ? 'yeni_tedarikci' : 'yeni_musteri'
  } else if (input.karsiTarafEslesme === 'suspicious') {
    rowStatus = 'supheli_eslesme'
  } else {
    rowStatus = 'eklenecek'
  }

  return { parseStatus, importStatus, rowStatus, issues }
}

/** Blocking issue'ların tek satırlık özeti; satır tablosunda gösterilir. */
export function summarizeIssues(issues: Issue[]): string {
  const blocking = issues.filter(issue => issue.severity === 'blocking')
  const shown = blocking.length > 0 ? blocking : issues
  return shown.map(issue => issue.message).join(' · ')
}

// ── Sunucu tarafı doğrulama ─────────────────────────────────────────────────

export interface SaveRowValidationInput {
  direction: 'gelen' | 'giden'
  faturaNo: string | null | undefined
  faturaTarihi: string | null | undefined
  toplamTutar: number | null | undefined
  kalemler: RowStateItem[] | null | undefined
  karsiTarafAdi: string | null | undefined
  karsiTarafVkn?: string | null
  subeId: string | null | undefined
}

/**
 * Kayıt endpoint'lerinin uyguladığı doğrulama.
 *
 * Önizleme ile **aynı** issue setini kullanır — istemci doğrulamasına güvenilmez.
 * Yalnız blocking issue'lar döner; warning'ler kaydı engellemez.
 *
 * Duplicate ve cari eşleştirme burada denetlenmez: ikisi de kayıt sırasında
 * DB'ye bakılarak ayrıca ele alınır.
 */
export function validateSaveRow(input: SaveRowValidationInput, today = new Date()): Issue[] {
  return collectIssues(
    {
      direction: input.direction,
      faturaNo: input.faturaNo,
      faturaTarihi: input.faturaTarihi,
      toplamTutar: input.toplamTutar,
      kalemler: input.kalemler,
      karsiTarafAdi: input.karsiTarafAdi,
      karsiTarafVkn: input.karsiTarafVkn,
      karsiTarafEslesme: 'existing',
      subeId: input.subeId,
      kategoriKesin: true,
      duplicate: false,
    },
    today,
  ).filter(issue => issue.severity === 'blocking')
}

/** Satır bazlı, kullanıcıya gösterilebilir tek satırlık hata metni. */
export function formatSaveRowError(issues: Issue[]): string {
  return issues.map(issue => issue.message).join(' ')
}

// ── Şube çözümleme ──────────────────────────────────────────────────────────

export type BranchSource =
  | 'manual'
  | 'invoice_buyer_city'
  | 'invoice_customer_city'
  | 'single_permission'
  | 'global'
  | 'none'

export interface BranchResolution {
  subeId: string | null
  source: BranchSource
  /** Adresten çıkarılan il; UI "otomatik" etiketinde gösterilir. */
  city: string | null
  /** Kullanıcı seçmedi, sistem atadı. */
  auto: boolean
}

export interface BranchCandidateInput {
  id: string
  ad: string
}

export interface BranchResolutionInput {
  /** Kullanıcının bu satır için açıkça seçtiği şube. Her şeyin önündedir. */
  manualSubeId?: string | null
  /**
   * Gelen faturada **alıcı (Köklü) adresi**; giden faturada müşteri adresi.
   * Gelen tarafta tedarikçinin ili ASLA kullanılmaz — tedarikçi Konya'daysa
   * Erzincan şubesiyle eşleşmemesi normaldir, faturayı alan birim bellidir.
   */
  adres?: string | null
  /** Adresten daha güvenilir bir il bilgisi varsa (XML/AI alanı). */
  il?: string | null
  branches: BranchCandidateInput[]
  globalSubeId?: string | null
}

/**
 * Şube çözümleme önceliği:
 *   1. Kullanıcının elle seçtiği şube
 *   2. Faturadaki alıcı (Köklü) adresinin ili → şube
 *   3. Kullanıcının tek şube yetkisi varsa o şube
 *   4. Toplu şube seçimi
 *   5. Hiçbiri → `MISSING_BRANCH`
 */
export function resolveBranch(input: BranchResolutionInput, direction: 'gelen' | 'giden' = 'gelen'): BranchResolution {
  const manual = text(input.manualSubeId)
  if (manual) {
    return { subeId: manual, source: 'manual', city: null, auto: false }
  }

  const city = text(input.il) || inferCityFromAddress(input.adres)
  if (city) {
    const suggestion = suggestBranchByCity(city, input.branches)
    if (suggestion.suggestedBranchId) {
      return {
        subeId: suggestion.suggestedBranchId,
        source: direction === 'gelen' ? 'invoice_buyer_city' : 'invoice_customer_city',
        city,
        auto: true,
      }
    }
  }

  if (input.branches.length === 1) {
    return { subeId: input.branches[0].id, source: 'single_permission', city, auto: true }
  }

  const global = text(input.globalSubeId)
  if (global) {
    return { subeId: global, source: 'global', city, auto: true }
  }

  return { subeId: null, source: 'none', city, auto: false }
}

/** Satırda gösterilecek kısa şube kaynağı etiketi. */
export function branchSourceLabel(source: BranchSource): string | null {
  switch (source) {
    case 'invoice_buyer_city':
      return 'otomatik (fatura alıcı adresi)'
    case 'invoice_customer_city':
      return 'otomatik (müşteri adresi)'
    case 'single_permission':
      return 'otomatik (tek şube yetkisi)'
    case 'global':
      return 'otomatik (toplu seçim)'
    default:
      return null
  }
}
