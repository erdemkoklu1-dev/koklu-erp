import { findIncomingDateByLabels } from './dateParser'
import { parseIncomingMoney } from './moneyParser'
import { classifyIncomingParseQuality, mapIncomingQualityToLegacy } from './parserQuality'
import { normalizeIncomingProductDescription } from './productNormalization'
import { classifyIncomingSupplier, hasIncomingTemplateLineHeader, isOwnCompanySupplierName, type IncomingSupplierTemplate } from './supplierClassifier'

export interface IncomingLineInput {
  urun_adi: string
  parse_warnings?: string[]
}

export interface IncomingHeaderResult {
  supplierName: string | null
  taxNumber: string | null
  invoiceNo: string | null
  invoiceDate: string | null
  dueDate: string | null
  subtotal: number | null
  vatTotal: number | null
  payableTotal: number | null
  template: IncomingSupplierTemplate
}

export interface IncomingParserV2Result {
  header: IncomingHeaderResult
  quality: 'clean' | 'manual_review' | 'critical_error'
  legacyQuality: 'temiz_parse' | 'manuel_kontrol_gerekli' | 'parse_hatasi'
  warnings: string[]
  supplierSignals: string[]
  templateLineHeaderDetected: boolean
}

function findField(text: string, patterns: RegExp[]): string | null {
  for (const pattern of patterns) {
    const match = text.match(pattern)
    if (match?.[1]) return match[1].trim()
  }
  return null
}

function cleanInvoiceNo(value: string | null): string | null {
  if (!value) return null
  const cleaned = value.replace(/\s+/g, '').toUpperCase().replace(/[^A-Z0-9]/g, '')
  const standard = cleaned.match(/^([A-Z0-9]{3}\d{13})/) ?? cleaned.match(/^([A-Z]{2,4}\d{13})/)
  return standard ? standard[1] : cleaned || null
}

function findTaxNumber(text: string): string | null {
  const labelled = [...text.matchAll(/(?:VKN|TCKN|Vergi\s+No|Vergi\s+Numarası|Vergi\s+Numarasi)\s*[:\s]+(\d{10,11})/giu)]
    .map(m => m[1])
    .filter(v => v !== '5830028164')
  if (labelled.length > 0) return labelled[0]

  const free = [...text.matchAll(/\b(\d{10,11})\b/g)]
    .map(m => m[1])
    .filter(v => v !== '5830028164')
  return free[0] ?? null
}

export function parseIncomingInvoiceV2(text: string, lines: IncomingLineInput[]): IncomingParserV2Result {
  const supplier = classifyIncomingSupplier(text)
  const supplierNameCandidate = findField(text, [
    /(?:Satıcı|Satici|SatÄ±cÄ±|Tedarikçi|Tedarikci|TedarikÃ§i|Ticari\s+Unvan|Ünvan|Ãœnvan|Unvan)\s*[:\s]+([^\n]+)/iu,
  ]) ?? supplier.supplierName
  const ownCompanySupplierRejected = isOwnCompanySupplierName(supplierNameCandidate)
  const supplierName = ownCompanySupplierRejected ? null : supplierNameCandidate

  const taxNumber = findTaxNumber(text)

  const invoiceNo = cleanInvoiceNo(findField(text, [
    /Fatura\s+(?:No|Numarası|Numarasi|NumarasÄ±)\s*[:\s]+([A-Z0-9\s\-_—–-]+)/iu,
    /FATURA\s+(?:NO|NUMARASI)\s*[:\s]+([A-Z0-9\s\-_—–-]+)/iu,
    /Fatura\s+(?:No|NumarasÄ±)\s*[:\s]+([A-Z0-9\s\-_â€”â€“-]+)/iu,
  ]))

  const invoiceDate = findIncomingDateByLabels(text, [
    /Fatura\s+Tarihi\s*[:\s]/iu,
    /FATURA\s+TAR[İI]H[İI]\s*[:\s]/iu,
    /FATURA\s+TARÄ°HÄ°\s*[:\s]/iu,
    /D[üu]zenleme\s+Tarihi\s*[:\s]/iu,
    /D[Ã¼u]zenleme\s+Tarihi\s*[:\s]/iu,
  ])
  const dueDate = findIncomingDateByLabels(text, [
    /Son\s+[ÖOÃ–]deme\s+Tarihi\s*[:\s]/iu,
    /Vade\s+Tarihi\s*[:\s]/iu,
  ])

  // `Mal / Hizmet Toplam Tutarı` — bölü işaretli yazım da kabul edilir.
  // Eskiden yalnız `Mal Hizmet Toplamı` eşleşiyor, slash'lı şablonlarda
  // (YILDIZ SDE) ara toplam null kalıyordu.
  const subtotal = parseIncomingMoney(findField(text, [
    /Mal\s*\/?\s*Hizmet\s+Toplam[ıiÄ±]?(?:\s+Tutar[ıiÄ±]?)?\s*[:\s]+([\d.,\s]+)\s*(?:TL|TRY|TRL|₺|â‚º)?/iu,
    /Ara\s+Toplam\s*[:\s]+([\d.,\s]+)\s*(?:TL|TRY|TRL|₺|â‚º)?/iu,
  ]))
  // `Hesaplanan KDV GERCEK(%20) 54,07 TL` — etiket ile tutar arasına oran/tür
  // açıklaması girebilir. Eskiden bu şablonda KDV toplamı null kalıyor,
  // faturada açıkça yazan ₺54,07 kayboluyordu.
  // Etiket ile tutar arasına oran/tür açıklaması girebilir:
  //   `Hesaplanan KDV GERCEK(%20)   54,07 TL`
  // Parantez içindeki ORAN tutar sanılmamalıdır — bu yüzden önce para birimi
  // ekli kalıp denenir, sonra parantezli oranı açıkça tüketen kalıp gelir.
  const vatTotal = parseIncomingMoney(findField(text, [
    /Hesaplanan\s+KDV[^\n]{0,40}?([\d][\d.,]*)\s*(?:TL|TRY|TRL|₺|â‚º)/iu,
    /Hesaplanan\s+KDV[A-ZÇĞİÖŞÜa-zçğıöşü\s]*(?:\(\s*%?\s*[\d.,]+\s*%?\s*\))?[^\d\n]{0,20}?([\d][\d.,]*)/iu,
    /Toplam\s+KDV[A-ZÇĞİÖŞÜa-zçğıöşü\s]*(?:\(\s*%?\s*[\d.,]+\s*%?\s*\))?[^\d\n]{0,20}?([\d][\d.,]*)/iu,
    // `KDV Tutarı` ETİKETİ bilinçli olarak YOK: bu metin aynı zamanda bir
    // sütun BAŞLIĞI (`… KDV Oranı | KDV Tutar | Diğer Vergiler …`) ve satır
    // etiketi olarak geçiyor; başlıktan sonra gelen ilk sayıyı KDV toplamı
    // sanmak TSE SOJUZTEST faturasında toplam KDV'yi ₺1.408 yerine ₺1 yapıyordu.
    // Satır bazlı KDV sütunu varsa toplam `reconcileVatTotal` ile türetilir.
  ]))
  const payableTotal = parseIncomingMoney(findField(text, [
    /(?:^|\n)\s*TOPLAM\s+TUTAR\s*[:\s]+([\d.,\s]+)\s*(?:TL|TRY|TRL|₺)?/iu,
    /[ÖOÃ–]denecek\s+Tutar[ıiÄ±]?\s*[:\s]+([\d.,\s]+)\s*(?:TL|TRY|TRL|₺|â‚º)?/iu,
    /Vergiler\s+Dahil\s+Toplam(?:\s+Tutar[ıiÄ±]?)?\s*[:\s]+([\d.,\s]+)\s*(?:TL|TRY|TRL|₺|â‚º)?/iu,
    /Genel\s+Toplam(?:\s+Tutar[ıiÄ±]?)?\s*[:\s]+([\d.,\s]+)\s*(?:TL|TRY|TRL|₺|â‚º)?/iu,
    /FATURA\s+TOPLAM[AI]\s*[:\s]+([\d.,\s]+)\s*(?:TL|TRY|TRL|₺|â‚º)?/iu,
  ]))

  const lineWarnings = lines.flatMap(line => {
    const normalized = normalizeIncomingProductDescription(line.urun_adi)
    return [...(line.parse_warnings ?? []), ...normalized.warnings]
  })
  const templateLineHeaderDetected = hasIncomingTemplateLineHeader(text, supplier.template)

  const quality = classifyIncomingParseQuality({
    supplierName,
    taxNumber,
    invoiceNo,
    invoiceDate,
    payableTotal,
    lineCount: lines.length,
    lineWarnings,
    templateLineHeaderDetected,
  })

  return {
    header: {
      supplierName,
      taxNumber,
      invoiceNo,
      invoiceDate,
      dueDate,
      subtotal,
      vatTotal,
      payableTotal,
      template: supplier.template,
    },
    quality: quality.quality,
    legacyQuality: mapIncomingQualityToLegacy(quality.quality),
    warnings: quality.warnings,
    supplierSignals: ownCompanySupplierRejected ? [...supplier.signals, 'own_company_supplier_candidate_rejected'] : supplier.signals,
    templateLineHeaderDetected,
  }
}
