/**
 * Gelen fatura private corpus'u — **alan bazlı semantik oracle**.
 *
 * ── NEDEN BU SCRIPT VAR ─────────────────────────────────────────────────────
 * Önceki görev raporu "15/15 fatura, 89/89 kalem, ₺126.556,85" diyerek PASS
 * bildirmişti. Faz 0 envanteri bu iddianın **doğrulanamaz** olduğunu gösterdi:
 * gelen corpus ZIP'ini okuyan tek bir test bile yoktu (grep kanıtı
 * `docs/STABILITE_ENVANTERI.md` §3). Kalem ADEDİ ve genel toplam doğru olsa bile
 * kalem ALANLARI yanlış olabilir — TSE faturasında seri numarasının miktara
 * dönüşmesi tam olarak böyle kaçmıştı.
 *
 * Denetim mantığı `src/lib/invoice-parse/corpus-audit.ts` içinde saf olarak
 * durur; bu script yalnız arşivi açar ve raporlar.
 *
 * ── HASSAS VERİ ─────────────────────────────────────────────────────────────
 * Tedarikçi unvanı ve VKN **loglanmaz**; maskelenir. Hata çıktısında yalnız
 * fatura numarası, satır indeksi ve alan adı görünür.
 *
 * Kullanım:
 *   npm run corpus:gelen
 */

import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import AdmZip from 'adm-zip'

import { parsePdfBuffer } from '../src/lib/parsePdfBuffer.ts'
import { maskName, maskTaxNo } from '../src/lib/invoice-import/debug-log.ts'
import {
  KOKLU_VKN,
  auditAgainstOracle,
  auditParsedInvoice,
  round2,
  type InvoiceOracle,
  type Mismatch,
} from '../src/lib/invoice-parse/corpus-audit.ts'

const ARCHIVE = path.resolve(process.argv[2] ?? 'tests/private-fixtures/gelen-faturalar-2026-07-ilk15gun.zip')

/**
 * Arşiv dışındaki tekil PDF fixture'ları. Dosya yoksa sessizce atlanır —
 * private fixture'lar repoya commit EDİLMEZ.
 */
export const SINGLE_PDF_FIXTURES = [
  'tests/private-fixtures/semihler.pdf',
] as const

/** Corpus'un bilinen büyüklüğü. Sapma, arşivin değiştiğini gösterir. */
export const EXPECTED_INVOICES = 15
export const EXPECTED_ITEMS = 89
export const EXPECTED_GRAND_TOTAL = 126556.85

export interface ArchiveExpectation {
  file: string
  direction: 'gelen' | 'giden'
  invoices: number
  items: number
  grandTotal: number
}

/**
 * Doğrulanmış private arşivler ve ölçülmüş büyüklükleri.
 *
 * Sayılar "beklenti" değil **kilit**tir: parser bir regresyon yaşarsa kalem
 * sayısı veya toplam kayar ve kapı kırılır. Arşiv gerçekten değiştiyse bu
 * tablo bilinçli olarak güncellenir.
 */
export const VERIFIED_ARCHIVES: ArchiveExpectation[] = [
  {
    file: 'tests/private-fixtures/gelen-faturalar-2026-07-ilk15gun.zip',
    direction: 'gelen',
    invoices: 15,
    items: 89,
    grandTotal: 126556.85,
  },
  {
    file: 'tests/private-fixtures/gelen-faturalar-2026-12.zip',
    direction: 'gelen',
    invoices: 15,
    items: 96,
    grandTotal: 69154.71,
  },
  {
    file: 'tests/private-fixtures/GidenArşivTemmuz.zip',
    direction: 'giden',
    invoices: 20,
    items: 26,
    grandTotal: 49782.59,
  },
  {
    file: 'tests/private-fixtures/giden-faturalar-2026-12.zip',
    direction: 'giden',
    invoices: 28,
    items: 55,
    grandTotal: 432527.29,
  },
]

/**
 * `GOREV_onceki_TSE.md` içindeki kesin oracle. Sabit tutar/numara "yaması"
 * DEĞİLDİR: parser bu değerleri kendi başına üretmek zorundadır, buradaki
 * tablo yalnız **doğrulama** içindir.
 */
export const TSE_ORACLE: Record<string, InvoiceOracle> = {
  TS02026000155774: {
    fatura_no: 'TS02026000155774',
    fatura_tarihi: '2026-07-07',
    satici_vkn: '8760051534',
    alici_vkn: KOKLU_VKN,
    mal_hizmet_toplami: 270.36,
    kdv_tutari: 54.07,
    odenecek_tutar: 324.43,
    kalemler: [{
      urun_kodu: '00.02',
      urun_adi: 'KANUNİ FAİZ - KANUNİ FAİZ - TARİH : 22.5.2026 - SERİ NO : TS02026000120563',
      miktar: 1,
      birim: 'AD',
      birim_fiyat: 270.36,
      iskonto_tutari: 0,
      kdv_orani: 20,
      kdv_tutari: 54.07,
      satir_toplam: 270.36,
    }],
  },
  TS02026000155769: {
    fatura_no: 'TS02026000155769',
    fatura_tarihi: '2026-07-07',
    satici_vkn: '8760051534',
    alici_vkn: KOKLU_VKN,
    mal_hizmet_toplami: 336.14,
    kdv_tutari: 67.23,
    odenecek_tutar: 403.37,
    kalemler: [{
      urun_kodu: '00.02',
      urun_adi: 'KANUNİ FAİZ - KANUNİ FAİZ - TARİH : 20.5.2026 - SERİ NO : TS02026000117702',
      miktar: 1,
      birim: 'AD',
      birim_fiyat: 336.14,
      iskonto_tutari: 0,
      kdv_orani: 20,
      kdv_tutari: 67.23,
      satir_toplam: 336.14,
    }],
  },
}

/**
 * SEMİHLER faturası — GOREV.md Faz 1'de bildirilen satır.
 *
 * Bildirilen belirti: "VKN ile eşleşmiş, tutar ₺600,00, tarih ve kategori boş",
 * şube seçilse de içe aktarılamıyor. Kök nedenler:
 *   • `Fatura Tarihi:` etiketi ile değeri AYRI satırlarda (etiket satırında
 *     yalnız saat var) ⇒ tarih `null` ⇒ `invoice_date_missing` ⇒ `parse_hatasi`.
 *   • Açıklamadaki `9,4M3` (azot tüpü hacmi) MİKTAR sanılıyordu ⇒ miktar 9,43,
 *     satır toplamı 9,43 × 500 = ₺4.715 (faturada yazan ₺500,00 değil).
 */
export const SEMIHLER_ORACLE: InvoiceOracle = {
  fatura_no: 'SEM2026000004821',
  fatura_tarihi: '2026-12-04',
  satici_vkn: '7600070354',
  alici_vkn: KOKLU_VKN,
  mal_hizmet_toplami: 500,
  kdv_tutari: 100,
  odenecek_tutar: 600,
  kalemler: [{
    urun_kodu: 'UN1079',
    urun_adi: 'AZOT GAZI 9,4M3',
    miktar: 1,
    birim: 'Adet',
    birim_fiyat: 500,
    iskonto_tutari: 0,
    kdv_orani: 20,
    kdv_tutari: 100,
    satir_toplam: 500,
  }],
}

/** Tekil PDF fixture'larının sabit oracle'ları (dosya adına göre). */
export const SINGLE_PDF_ORACLES: Record<string, InvoiceOracle> = {
  'semihler.pdf': SEMIHLER_ORACLE,
}

/** Dosya adı `<faturaNo>_<vkn>_<unvan>.pdf` — bağımsız doğrulama kanıtı. */
export function identityFromFilename(name: string): { invoiceNo: string | null; taxNo: string | null } {
  const base = path.basename(name).replace(/\.pdf$/i, '')
  const parts = base.split('_')
  return {
    invoiceNo: /^[A-Z0-9]{3}\d{10,16}$/i.test(parts[0] ?? '') ? parts[0] : null,
    taxNo: /^\d{10,11}$/.test(parts[1] ?? '') ? parts[1] : null,
  }
}

export interface CorpusReport {
  invoices: number
  items: number
  grandTotal: number
  mismatches: Mismatch[]
  oracleChecked: string[]
  rows: Array<Record<string, string | number>>
}

export async function auditIncomingCorpus(archivePath: string): Promise<CorpusReport> {
  const entries = new AdmZip(archivePath)
    .getEntries()
    .filter(entry => !entry.isDirectory && /\.pdf$/i.test(entry.entryName))
    .sort((a, b) => a.entryName.localeCompare(b.entryName))

  const mismatches: Mismatch[] = []
  const oracleChecked: string[] = []
  const rows: CorpusReport['rows'] = []
  let items = 0
  let grandTotal = 0

  for (const entry of entries) {
    const parsed = await parsePdfBuffer(entry.getData(), entry.entryName, 'gelen')
    items += parsed.kalemler.length
    grandTotal += Number(parsed.odenecek_tutar) || 0

    const identity = identityFromFilename(entry.entryName)
    mismatches.push(...auditParsedInvoice(parsed, {
      direction: 'gelen',
      expectedInvoiceNo: identity.invoiceNo,
      expectedCounterpartyTaxNo: identity.taxNo,
      label: identity.invoiceNo ?? path.basename(entry.entryName),
    }))

    const oracle = TSE_ORACLE[String(parsed.fatura_no ?? '').trim()]
    if (oracle) {
      oracleChecked.push(oracle.fatura_no)
      mismatches.push(...auditAgainstOracle(parsed, oracle))
    }

    rows.push({
      fatura: String(parsed.fatura_no ?? '').trim() || '<boş>',
      tarih: parsed.fatura_tarihi ?? '—',
      satıcı: maskName(parsed.satici_adi) ?? '<boş>',
      vkn: maskTaxNo(parsed.satici_vkn) ?? '<boş>',
      kalem: parsed.kalemler.length,
      matrah: Number(parsed.mal_hizmet_toplami ?? 0).toFixed(2),
      kdv: parsed.kdv_tutari == null ? '—' : Number(parsed.kdv_tutari).toFixed(2),
      ödenecek: Number(parsed.odenecek_tutar ?? 0).toFixed(2),
      durum: parsed.parse_durumu ?? '—',
    })
  }

  return { invoices: entries.length, items, grandTotal: round2(grandTotal), mismatches, oracleChecked, rows }
}

export interface ArchiveReport {
  file: string
  present: boolean
  invoices: number
  items: number
  grandTotal: number
  mismatches: Mismatch[]
  blocked: string[]
}

/**
 * Herhangi bir private arşivi, yönüne uygun alan bazlı oracle'dan geçirir.
 *
 * Arşiv yoksa `present: false` döner — private fixture'lar commit edilmediği
 * için bu normaldir, hata değildir.
 */
export async function auditArchive(expectation: ArchiveExpectation): Promise<ArchiveReport> {
  const full = path.resolve(expectation.file)
  if (!fs.existsSync(full)) {
    return { file: expectation.file, present: false, invoices: 0, items: 0, grandTotal: 0, mismatches: [], blocked: [] }
  }

  const entries = new AdmZip(full)
    .getEntries()
    .filter(entry => !entry.isDirectory && /\.pdf$/i.test(entry.entryName))
    .sort((a, b) => a.entryName.localeCompare(b.entryName))

  const mismatches: Mismatch[] = []
  const blocked: string[] = []
  let items = 0
  let grandTotal = 0

  for (const entry of entries) {
    const parsed = await parsePdfBuffer(
      entry.getData(),
      entry.entryName,
      expectation.direction === 'gelen' ? 'gelen' : 'satis',
    )
    items += parsed.kalemler.length
    grandTotal += Number(parsed.odenecek_tutar) || 0

    const identity = identityFromFilename(entry.entryName)
    const invoiceNo = identity.invoiceNo ?? entry.entryName.match(/KOK\d{13}/)?.[0] ?? null
    mismatches.push(...auditParsedInvoice(parsed, {
      direction: expectation.direction,
      expectedInvoiceNo: invoiceNo,
      // Dosya adındaki VKN yalnız gelen faturada karşı tarafa aittir.
      expectedCounterpartyTaxNo: expectation.direction === 'gelen' ? identity.taxNo : null,
      label: invoiceNo ?? path.basename(entry.entryName),
    }))

    const oracle = TSE_ORACLE[String(parsed.fatura_no ?? '').trim()]
    if (oracle) mismatches.push(...auditAgainstOracle(parsed, oracle))
    if (parsed.parse_durumu === 'parse_hatasi') blocked.push(invoiceNo ?? path.basename(entry.entryName))
  }

  return {
    file: expectation.file,
    present: true,
    invoices: entries.length,
    items,
    grandTotal: round2(grandTotal),
    mismatches,
    blocked,
  }
}

/** Ölçülmüş büyüklükten sapmalar. */
export function archiveSizeProblems(report: ArchiveReport, expectation: ArchiveExpectation): string[] {
  const problems: string[] = []
  if (report.invoices !== expectation.invoices) problems.push(`fatura ${report.invoices}/${expectation.invoices}`)
  if (report.items !== expectation.items) problems.push(`kalem ${report.items}/${expectation.items}`)
  if (expectation.grandTotal > 0 && Math.abs(report.grandTotal - expectation.grandTotal) > 0.05) {
    problems.push(`toplam ${report.grandTotal}/${expectation.grandTotal}`)
  }
  return problems
}

export interface SinglePdfReport {
  file: string
  parsed: boolean
  mismatches: Mismatch[]
  row: Record<string, string | number> | null
}

/**
 * Arşiv dışı tekil PDF fixture'larını denetler.
 *
 * Dosya yoksa `parsed: false` döner — private fixture'lar commit edilmediği için
 * bu normal bir durumdur, hata değildir.
 */
export async function auditSinglePdfFixtures(files: readonly string[] = SINGLE_PDF_FIXTURES): Promise<SinglePdfReport[]> {
  const reports: SinglePdfReport[] = []
  for (const file of files) {
    const full = path.resolve(file)
    if (!fs.existsSync(full)) {
      reports.push({ file, parsed: false, mismatches: [], row: null })
      continue
    }
    const name = path.basename(full)
    const parsed = await parsePdfBuffer(fs.readFileSync(full), name, 'gelen')
    const mismatches = auditParsedInvoice(parsed, { direction: 'gelen', label: name })
    const oracle = SINGLE_PDF_ORACLES[name]
    if (oracle) mismatches.push(...auditAgainstOracle(parsed, oracle))
    reports.push({
      file,
      parsed: true,
      mismatches,
      row: {
        dosya: name,
        fatura: String(parsed.fatura_no ?? '').trim() || '<boş>',
        tarih: parsed.fatura_tarihi ?? '—',
        satıcı: maskName(parsed.satici_adi) ?? '<boş>',
        vkn: maskTaxNo(parsed.satici_vkn) ?? '<boş>',
        kalem: parsed.kalemler.length,
        ödenecek: Number(parsed.odenecek_tutar ?? 0).toFixed(2),
        durum: parsed.parse_durumu ?? '—',
      },
    })
  }
  return reports
}

/** Corpus büyüklüğü sapmaları — arşivin değiştiğini gösterir. */
export function corpusSizeProblems(report: CorpusReport): string[] {
  const problems: string[] = []
  if (report.invoices !== EXPECTED_INVOICES) problems.push(`fatura ${report.invoices}/${EXPECTED_INVOICES}`)
  if (report.items !== EXPECTED_ITEMS) problems.push(`kalem ${report.items}/${EXPECTED_ITEMS}`)
  if (Math.abs(report.grandTotal - EXPECTED_GRAND_TOTAL) > 0.05) {
    problems.push(`genel toplam ${report.grandTotal}/${EXPECTED_GRAND_TOTAL}`)
  }
  if (report.oracleChecked.length !== Object.keys(TSE_ORACLE).length) {
    problems.push(`oracle kontrolü ${report.oracleChecked.length}/${Object.keys(TSE_ORACLE).length}`)
  }
  return problems
}

const invokedDirectly = process.argv[1]?.replace(/\\/g, '/').endsWith('verify-private-incoming-corpus.ts')

if (invokedDirectly) {
  if (!fs.existsSync(ARCHIVE)) {
    console.error(`Private arşiv bulunamadı: ${ARCHIVE}`)
    process.exit(2)
  }
  const report = await auditIncomingCorpus(ARCHIVE)
  console.table(report.rows)

  const singles = await auditSinglePdfFixtures()
  const presentSingles = singles.filter(single => single.parsed)
  if (presentSingles.length > 0) {
    console.table(presentSingles.map(single => single.row))
  }
  for (const single of singles) {
    if (!single.parsed) console.log(`ATLANDI (fixture yok): ${single.file}`)
    for (const problem of single.mismatches) {
      report.mismatches.push(problem)
    }
  }

  // Diğer doğrulanmış arşivler (Aralık gelen/giden, Temmuz giden).
  const extraProblems: string[] = []
  for (const expectation of VERIFIED_ARCHIVES) {
    if (path.resolve(expectation.file) === path.resolve(ARCHIVE)) continue
    const archiveReport = await auditArchive(expectation)
    if (!archiveReport.present) {
      console.log(`ATLANDI (fixture yok): ${expectation.file}`)
      continue
    }
    console.log(
      `ARSIV ${path.basename(expectation.file)} yon=${expectation.direction} ` +
      `fatura=${archiveReport.invoices}/${expectation.invoices} ` +
      `kalem=${archiveReport.items}/${expectation.items} ` +
      `toplam=${archiveReport.grandTotal.toFixed(2)} ` +
      `alan_hatasi=${archiveReport.mismatches.length}`,
    )
    for (const problem of archiveReport.mismatches) {
      extraProblems.push(`${problem.invoice}.${problem.field} beklenen=${problem.expected} gerçek=${problem.actual}`)
    }
    for (const problem of archiveSizeProblems(archiveReport, expectation)) {
      extraProblems.push(`${path.basename(expectation.file)}.${problem}`)
    }
    for (const invoice of archiveReport.blocked) {
      extraProblems.push(`${invoice} parse_hatasi ile bloklu`)
    }
  }

  const sizeProblems = [...corpusSizeProblems(report), ...extraProblems]
  console.log(
    `INCOMING_CORPUS fatura=${report.invoices}/${EXPECTED_INVOICES} ` +
    `kalem=${report.items}/${EXPECTED_ITEMS} ` +
    `toplam=${report.grandTotal.toFixed(2)} ` +
    `oracle=${report.oracleChecked.length}/${Object.keys(TSE_ORACLE).length} ` +
    `tekil=${presentSingles.length}/${SINGLE_PDF_FIXTURES.length} ` +
    `alan_hatasi=${report.mismatches.length}`,
  )

  for (const problem of report.mismatches) {
    console.error(`MISMATCH ${problem.invoice}.${problem.field} beklenen=${problem.expected} gerçek=${problem.actual}`)
  }
  for (const problem of sizeProblems) console.error(`MISMATCH corpus.${problem}`)

  process.exit(report.mismatches.length === 0 && sizeProblems.length === 0 ? 0 : 1)
}
