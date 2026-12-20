/**
 * Private corpus kapısı — **gerçek faturalar üzerinde alan bazlı doğrulama**.
 *
 * `tests/private-fixtures/` altındaki arşivler repoya commit EDİLMEZ. Bu yüzden
 * fixture yoksa testler `skip` olur; varsa gerçekten çalışır ve bir alan hatası
 * bulursa `npm test` kırılır.
 *
 * ── NEDEN GEREKLİ ───────────────────────────────────────────────────────────
 * Faz 0 envanteri, "15/15 fatura, 89/89 kalem PASS" iddiasının doğrulanamaz
 * olduğunu gösterdi: corpus ZIP'ini okuyan tek bir test yoktu. Script olarak
 * çalıştırılabilen bir doğrulayıcı, çalıştırılmadığı sürece hiçbir şeyi
 * garanti etmez — bu yüzden kapı test suite'ine bağlandı.
 *
 * Hassas veri: arşiv içeriği loglanmaz; yalnız sayımlar ve maskelenmiş alanlar.
 */

import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'

const INCOMING_ARCHIVE = path.resolve('tests/private-fixtures/gelen-faturalar-2026-07-ilk15gun.zip')
const OUTGOING_ARCHIVE = path.resolve('tests/private-fixtures/GidenArşivTemmuz.zip')
const SEMIHLER_PDF = path.resolve('tests/private-fixtures/semihler.pdf')

const hasIncoming = fs.existsSync(INCOMING_ARCHIVE)
const hasOutgoing = fs.existsSync(OUTGOING_ARCHIVE)
const hasSemihler = fs.existsSync(SEMIHLER_PDF)

describe('gelen fatura private corpus (Temmuz ilk 15 gün)', { skip: hasIncoming ? false : 'private fixture yok' }, () => {
  it('15 fatura / 89 kalem / ₺126.556,85 ve SIFIR alan hatası', async () => {
    const {
      EXPECTED_GRAND_TOTAL,
      EXPECTED_INVOICES,
      EXPECTED_ITEMS,
      TSE_ORACLE,
      auditIncomingCorpus,
      corpusSizeProblems,
    } = await import('../scripts/verify-private-incoming-corpus.ts')

    const report = await auditIncomingCorpus(INCOMING_ARCHIVE)

    // Hata mesajı hangi fatura/satır/alanın farklı olduğunu gösterir; tedarikçi
    // unvanı ve VKN'si maskelenmiş hâlde kalır.
    assert.deepEqual(
      report.mismatches.map(problem => `${problem.invoice}.${problem.field} beklenen=${problem.expected} gerçek=${problem.actual}`),
      [],
    )
    assert.deepEqual(corpusSizeProblems(report), [])
    assert.equal(report.invoices, EXPECTED_INVOICES)
    assert.equal(report.items, EXPECTED_ITEMS)
    assert.ok(Math.abs(report.grandTotal - EXPECTED_GRAND_TOTAL) <= 0.05, `toplam=${report.grandTotal}`)
    // İki TSE faturası sabit oracle ile BİREBİR karşılaştırıldı.
    assert.equal(report.oracleChecked.length, Object.keys(TSE_ORACLE).length)
  })

  it('her fatura parse kalitesi olarak kabul edilebilir durumda', async () => {
    const { auditIncomingCorpus } = await import('../scripts/verify-private-incoming-corpus.ts')
    const report = await auditIncomingCorpus(INCOMING_ARCHIVE)
    const blocked = report.rows.filter(row => row.durum === 'parse_hatasi')
    assert.deepEqual(blocked.map(row => row.fatura), [])
  })
})

describe('giden fatura private corpus (Temmuz arşivi)', { skip: hasOutgoing ? false : 'private fixture yok' }, () => {
  it('20 fatura alan bazlı denetimden geçer', async () => {
    const { auditParsedInvoice } = await import('../src/lib/invoice-parse/corpus-audit.ts')
    const { parsePdfBuffer } = await import('../src/lib/parsePdfBuffer.ts')
    const AdmZip = (await import('adm-zip')).default

    const entries = new AdmZip(OUTGOING_ARCHIVE)
      .getEntries()
      .filter(entry => !entry.isDirectory && /\.pdf$/i.test(entry.entryName))
    assert.equal(entries.length, 20)

    const problems: string[] = []
    for (const entry of entries) {
      const invoiceNo = entry.entryName.match(/KOK\d{13}/)?.[0] ?? null
      const parsed = await parsePdfBuffer(entry.getData(), entry.entryName, 'satis')
      for (const problem of auditParsedInvoice(parsed, {
        direction: 'giden',
        expectedInvoiceNo: invoiceNo,
        label: invoiceNo ?? 'bilinmeyen',
      })) {
        problems.push(`${problem.invoice}.${problem.field} beklenen=${problem.expected} gerçek=${problem.actual}`)
      }
    }
    assert.deepEqual(problems, [])
  })
})

describe('SEMİHLER faturası (GOREV.md Faz 1 bildirimi)', { skip: hasSemihler ? false : 'private fixture yok' }, () => {
  it('sabit oracle ile BİREBİR uyuşur ve parse temiz olur', async () => {
    const { SEMIHLER_ORACLE, auditSinglePdfFixtures } = await import('../scripts/verify-private-incoming-corpus.ts')
    const [report] = await auditSinglePdfFixtures(['tests/private-fixtures/semihler.pdf'])

    assert.equal(report.parsed, true)
    assert.deepEqual(
      report.mismatches.map(problem => `${problem.invoice}.${problem.field} beklenen=${problem.expected} gerçek=${problem.actual}`),
      [],
    )
    // Bildirilen belirtinin iki kök nedeni: tarih okunamıyordu ve açıklamadaki
    // kapasite (9,4M3) miktar sanılıyordu.
    assert.equal(SEMIHLER_ORACLE.fatura_tarihi, '2026-12-04')
    assert.equal(SEMIHLER_ORACLE.kalemler[0].miktar, 1)
    assert.equal(SEMIHLER_ORACLE.kalemler[0].satir_toplam, 500)
    assert.equal(report.row?.durum, 'temiz_parse')
  })
})
