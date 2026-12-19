/**
 * Alan bazlı semantik oracle — sözleşme ve **negatif regresyon** testleri.
 *
 * Kanıtlanan davranışlar (GOREV.md Faz 3, GOREV_onceki_TSE.md "Test açığını kapat"):
 *  - `items.length === n` ve genel toplam eşitliği tek başına PASS üretmez;
 *    miktar/birim/KDV/satır neti alanları ayrıca denetlenir.
 *  - `SERİ NO: TS02026000120563` miktara dönüşemez.
 *  - Açıklamadaki `22.5.2026` miktar veya fiyat olamaz.
 *  - `%0 KDV + ₺54,07 KDV` çelişkisi yakalanır.
 *  - Aritmetik olarak imkânsız miktar/fiyat/toplam kombinasyonu hata üretir.
 *  - Satıcı/alıcı yönü ters yazılamaz; Köklü gelen faturada satıcı olamaz.
 *
 * Fixture sınıfı: **synthetic** — gerçek fatura içeriği kullanılmaz; bu dosya
 * private corpus olmadan da her zaman çalışır.
 */

import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'

import {
  KOKLU_VKN,
  auditAgainstOracle,
  auditParsedInvoice,
  forbiddenQuantityTokens,
  type AuditInvoice,
  type InvoiceOracle,
} from '../src/lib/invoice-parse/corpus-audit.ts'
import {
  applyTaxBasis,
  deriveSubtotal,
  detectTaxBasis,
  reconcileVatTotal,
  type TaxBasisLine,
} from '../src/lib/invoice-parse/line-tax-basis.ts'

/** Oracle'a birebir uyan TSE faturası. */
function tseInvoice(): AuditInvoice {
  return {
    fatura_no: 'TS02026000155774',
    fatura_tarihi: '2026-07-07',
    satici_adi: 'TÜRK STANDARDLARI ENSTİTÜSÜ',
    satici_vkn: '8760051534',
    musteri_adi: 'KÖKLÜ YANGIN SÖNDÜRME CİHAZLARI',
    musteri_vkn: KOKLU_VKN,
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
  }
}

const TSE_ORACLE: InvoiceOracle = {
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
}

const GELEN = { direction: 'gelen' as const }

function fields(problems: ReturnType<typeof auditParsedInvoice>): string[] {
  return problems.map(problem => problem.field)
}

describe('doğru fatura temiz geçer', () => {
  it('TSE faturası invariant denetiminden sorunsuz geçer', () => {
    assert.deepEqual(auditParsedInvoice(tseInvoice(), GELEN), [])
  })

  it('TSE faturası sabit oracle ile birebir uyuşur', () => {
    assert.deepEqual(auditAgainstOracle(tseInvoice(), TSE_ORACLE), [])
  })
})

describe('negatif regresyon: seri no / tarih miktara dönüşemez', () => {
  it('SERİ NO: TS02026000120563 miktar olarak yakalanır', () => {
    const invoice = tseInvoice()
    invoice.kalemler![0].miktar = 2026000120563
    invoice.kalemler![0].satir_toplam = 270.36
    const problems = auditParsedInvoice(invoice, GELEN)
    assert.ok(problems.some(p => p.field === 'kalem[1].miktar' && p.actual.includes('seri no')), JSON.stringify(problems))
  })

  it('açıklamadaki 22.5.2026 miktar olamaz', () => {
    const invoice = tseInvoice()
    invoice.kalemler![0].miktar = 22052026
    const problems = auditParsedInvoice(invoice, GELEN)
    assert.ok(problems.some(p => p.field === 'kalem[1].miktar'))
  })

  it('açıklamadaki seri no birim fiyat da olamaz', () => {
    const invoice = tseInvoice()
    invoice.kalemler![0].birim_fiyat = 2026000120563
    const problems = auditParsedInvoice(invoice, GELEN)
    assert.ok(problems.some(p => p.field === 'kalem[1].birim_fiyat' && p.actual.includes('seri no')))
  })

  it('forbiddenQuantityTokens açıklamadaki sayıları toplar', () => {
    const tokens = forbiddenQuantityTokens('KANUNİ FAİZ - TARİH : 22.5.2026 - SERİ NO : TS02026000120563')
    assert.ok(tokens.includes(2026000120563))
    assert.ok(tokens.includes(22052026))
  })

  it('normal miktarlar yasaklı sayı sayılmaz', () => {
    const invoice = tseInvoice()
    invoice.kalemler![0].miktar = 1
    assert.deepEqual(auditParsedInvoice(invoice, GELEN), [])
  })
})

describe('aritmetik invariant', () => {
  it('miktar × fiyat ≠ satır net ise yakalanır', () => {
    const invoice = tseInvoice()
    invoice.kalemler![0].miktar = 3
    invoice.kalemler![0].satir_toplam = 270.36
    assert.ok(fields(auditParsedInvoice(invoice, GELEN)).includes('kalem[1].satir_toplam'))
  })

  it('iskonto hesaba katılır', () => {
    const invoice = tseInvoice()
    invoice.kalemler![0] = {
      ...invoice.kalemler![0],
      urun_adi: 'OMO EXPRESS FRESH',
      miktar: 1,
      birim_fiyat: 256.95,
      iskonto_tutari: 117,
      kdv_orani: 20,
      kdv_tutari: 23.33,
      satir_toplam: 139.95,
    }
    invoice.mal_hizmet_toplami = 139.95
    invoice.kdv_tutari = 23.33
    invoice.odenecek_tutar = 163.28
    assert.deepEqual(auditParsedInvoice(invoice, GELEN), [])
  })

  it('geçersiz KDV oranı yakalanır', () => {
    const invoice = tseInvoice()
    invoice.kalemler![0].kdv_orani = 28.33
    assert.ok(fields(auditParsedInvoice(invoice, GELEN)).includes('kalem[1].kdv_orani'))
  })

  it('beyan edilen KDV ile satır KDV toplamı uzlaşmalı', () => {
    const invoice = tseInvoice()
    invoice.kalemler![0].kdv_tutari = 5
    assert.ok(fields(auditParsedInvoice(invoice, GELEN)).includes('kdv_tutari'))
  })

  it('%0 KDV + pozitif KDV toplamı çelişkisi yakalanır', () => {
    const invoice = tseInvoice()
    invoice.kalemler![0].kdv_orani = 0
    invoice.kalemler![0].kdv_tutari = 0
    const problems = fields(auditParsedInvoice(invoice, GELEN))
    assert.ok(problems.includes('kalem.kdv_orani'), problems.join(','))
  })

  it('satır netleri toplamı matrahla uyuşmalı', () => {
    const invoice = tseInvoice()
    invoice.mal_hizmet_toplami = 999
    assert.ok(fields(auditParsedInvoice(invoice, GELEN)).includes('mal_hizmet_toplami'))
  })
})

describe('satıcı / alıcı yönü', () => {
  it('gelen faturada alıcı Köklü değilse yakalanır', () => {
    const invoice = tseInvoice()
    invoice.musteri_vkn = '1234567890'
    assert.ok(fields(auditParsedInvoice(invoice, GELEN)).includes('alici_vkn'))
  })

  it('gelen faturada satıcı Köklü olamaz', () => {
    const invoice = tseInvoice()
    invoice.satici_vkn = KOKLU_VKN
    assert.ok(fields(auditParsedInvoice(invoice, GELEN)).includes('satici_vkn'))
  })

  it('giden faturada müşteri Köklü olamaz', () => {
    const invoice = tseInvoice()
    invoice.musteri_vkn = KOKLU_VKN
    const problems = fields(auditParsedInvoice(invoice, { direction: 'giden' }))
    assert.ok(problems.includes('musteri_vkn'))
  })

  it('dosya adındaki VKN ile parse edilen VKN farklıysa yakalanır', () => {
    const problems = auditParsedInvoice(tseInvoice(), {
      direction: 'gelen',
      expectedCounterpartyTaxNo: '9999999999',
    })
    assert.ok(fields(problems).includes('satici_vkn'))
  })

  it('VKN 10, TCKN 11 hane değilse yakalanır', () => {
    const invoice = tseInvoice()
    invoice.satici_vkn = '12345'
    assert.ok(fields(auditParsedInvoice(invoice, GELEN)).includes('vergi_kimligi'))
  })
})

describe('başlık alanları', () => {
  it('fatura no dosya adıyla uyuşmalı', () => {
    const problems = auditParsedInvoice(tseInvoice(), {
      direction: 'gelen',
      expectedInvoiceNo: 'TS02026000155769',
    })
    assert.ok(fields(problems).includes('fatura_no'))
  })

  it('tarih biçimi YYYY-MM-DD olmalı', () => {
    const invoice = tseInvoice()
    invoice.fatura_tarihi = '07.07.2026'
    assert.ok(fields(auditParsedInvoice(invoice, GELEN)).includes('fatura_tarihi'))
  })

  it('kalemsiz fatura yakalanır', () => {
    const invoice = tseInvoice()
    invoice.kalemler = []
    assert.ok(fields(auditParsedInvoice(invoice, GELEN)).includes('kalemler'))
  })
})

describe('oracle karşılaştırması alan bazlıdır', () => {
  it('kalem sayısı doğru ama ürün kodu yanlışsa FAIL eder', () => {
    const invoice = tseInvoice()
    invoice.kalemler![0].urun_kodu = '99.99'
    assert.ok(auditAgainstOracle(invoice, TSE_ORACLE).some(p => p.field === 'kalem[1].urun_kodu'))
  })

  it('kalem sayısı doğru ama açıklama kısalmışsa FAIL eder', () => {
    const invoice = tseInvoice()
    invoice.kalemler![0].urun_adi = 'KANUNİ FAİZ'
    assert.ok(auditAgainstOracle(invoice, TSE_ORACLE).some(p => p.field === 'kalem[1].urun_adi'))
  })

  it('toplam doğru ama miktar yanlışsa FAIL eder', () => {
    const invoice = tseInvoice()
    invoice.kalemler![0].miktar = 2026000120563
    assert.ok(auditAgainstOracle(invoice, TSE_ORACLE).some(p => p.field === 'kalem[1].miktar'))
  })

  it('toplam doğru ama KDV oranı %0 ise FAIL eder', () => {
    const invoice = tseInvoice()
    invoice.kalemler![0].kdv_orani = 0
    assert.ok(auditAgainstOracle(invoice, TSE_ORACLE).some(p => p.field === 'kalem[1].kdv_orani'))
  })

  it('birim AD ⇄ Adet canonical karşılığı kabul edilir', () => {
    const invoice = tseInvoice()
    invoice.kalemler![0].birim = 'Adet'
    assert.deepEqual(auditAgainstOracle(invoice, TSE_ORACLE).filter(p => p.field.endsWith('.birim')), [])
  })
})

describe('satır KDV matrah temeli', () => {
  const retail = [
    { kdv_orani: 1, satir_toplam: 59.5 },
    { kdv_orani: 1, satir_toplam: 89.9 },
    { kdv_orani: 20, satir_toplam: 1 },
  ]

  it('satır toplamı = ödenecek ve KDV pozitifse KDV DAHİL sayılır', () => {
    assert.equal(detectTaxBasis(retail, { vatTotal: 2.65, payableTotal: 150.4 }), 'kdv_dahil')
  })

  it('satır toplamı + KDV = ödenecek ise KDV HARİÇ sayılır', () => {
    const lines = [{ kdv_orani: 20, satir_toplam: 270.36 }]
    assert.equal(detectTaxBasis(lines, { vatTotal: 54.07, payableTotal: 324.43 }), 'kdv_haric')
  })

  it('hiçbiri uzlaşmıyorsa belirsiz döner ve hiçbir şey değişmez', () => {
    const lines = [{ kdv_orani: 20, satir_toplam: 100 }]
    assert.equal(detectTaxBasis(lines, { vatTotal: 5, payableTotal: 999 }), 'belirsiz')
    assert.deepEqual(applyTaxBasis(lines, 'belirsiz'), lines)
  })

  it('KDV dahil temelde satır KDV\'si tutardan İÇERİDEN hesaplanır', () => {
    const [first] = applyTaxBasis<TaxBasisLine>([{ kdv_orani: 1, satir_toplam: 59.5 }], 'kdv_dahil')
    // 59,50 − 59,50/1,01 = 0,59 (eski hatalı formül 0,60 veriyordu)
    assert.equal(first.kdv_tutari, 0.59)
  })

  it('KDV hariç temelde satır KDV\'si tutar üzerinden hesaplanır', () => {
    const [first] = applyTaxBasis<TaxBasisLine>([{ kdv_orani: 20, satir_toplam: 270.36 }], 'kdv_haric')
    assert.equal(first.kdv_tutari, 54.07)
  })

  it('matrah KDV dahil temelde satırlardan düşülerek türetilir', () => {
    const lines = applyTaxBasis(retail, 'kdv_dahil')
    // 59,50/1,01 + 89,90/1,01 + 1,00/1,20 = 148,75
    assert.equal(deriveSubtotal(lines, 'kdv_dahil'), 148.75)
  })

  it('belirsiz temelde matrah türetilmez', () => {
    assert.equal(deriveSubtotal(retail, 'belirsiz'), null)
  })

  it('toplam KDV satırı yoksa satır KDV sütunundan uzlaşırsa türetilir', () => {
    const lines = [
      { kdv_orani: 20, kdv_tutari: 307, satir_toplam: 1535 },
      { kdv_orani: 20, kdv_tutari: 486, satir_toplam: 2430 },
      { kdv_orani: 20, kdv_tutari: 115, satir_toplam: 575 },
      { kdv_orani: 20, kdv_tutari: 500, satir_toplam: 2500 },
    ]
    assert.equal(reconcileVatTotal(lines, 7040, 8448), 1408)
  })

  it('uzlaşmıyorsa KDV toplamı UYDURULMAZ', () => {
    const lines = [{ kdv_orani: 0, kdv_tutari: 0, satir_toplam: 923.83 }]
    assert.equal(reconcileVatTotal(lines, 923.83, 1138.34), null)
  })
})
