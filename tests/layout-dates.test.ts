/**
 * Etiketli tarihin YERLEŞİMDEN okunması — sözleşme testleri.
 *
 * Kanıtlanan davranışlar (GOREV.md Faz 1, SEMİHLER faturası):
 *  - Etiket ile değer AYRI satırlardaysa tarih yine bulunur.
 *  - Etiketin kendi satırında yalnız SAAT varsa saat tarih sanılmaz.
 *  - Etiketin SOLUNDA kalan hücreler (başka sütunun değerleri) kullanılmaz.
 *  - Üç ayrı hücreye bölünmüş tarih (`04-` `12-` `2026`) birleştirilir.
 *
 * Fixture sınıfı: **synthetic** — gerçek fatura içeriği kullanılmaz. Hücre
 * koordinatları SEMİHLER şablonunun yapısını taklit eder, içeriğini değil.
 */

import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'

import { findLabelledDateFromLayout, type LayoutLine } from '../src/lib/invoice-parse/layout-dates.ts'
import { parseDate } from '../src/lib/parsePdfBuffer.ts'

function line(y: number, cells: Array<[number, string]>): LayoutLine {
  return {
    y,
    text: cells.map(([, value]) => value).join(' '),
    items: cells.map(([x, str]) => ({ x, str })),
  }
}

const INVOICE_DATE_LABELS = [/Fatura\s*Tarihi/iu, /D[üu]zenleme\s*Tarihi/iu]

describe('etiket ile değer ayrı satırlarda', () => {
  // SEMİHLER yerleşimi: değer etiketin BİR ÜST satırında, etiket satırında saat var.
  const semihlerShape: LayoutLine[] = [
    line(657, [[25, 'Vergi Dairesi:'], [82, 'ÖRNEK VERGİ DAİRESİ'], [484, '04-'], [499, '12-'], [515, '2026']]),
    line(648, [[25, 'VKN :'], [51, '7600070354'], [407, 'Fatura Tarihi:'], [484, '15:30:37']]),
  ]

  it('bir üst satırdaki tarihi bulur', () => {
    const hit = findLabelledDateFromLayout(semihlerShape, INVOICE_DATE_LABELS, parseDate)
    assert.equal(hit?.value, '2026-12-04')
    assert.equal(hit?.lineOffset, -1)
  })

  it('etiket satırındaki saati tarih sanmaz', () => {
    const onlyLabelLine = [semihlerShape[1]]
    assert.equal(findLabelledDateFromLayout(onlyLabelLine, INVOICE_DATE_LABELS, parseDate), null)
  })

  it('üç hücreye bölünmüş tarihi birleştirir', () => {
    const split: LayoutLine[] = [
      line(600, [[407, 'Fatura Tarihi:'], [484, '07-'], [499, '07-'], [515, '2026']]),
    ]
    assert.equal(findLabelledDateFromLayout(split, INVOICE_DATE_LABELS, parseDate)?.value, '2026-07-07')
  })
})

describe('etiketin solundaki hücreler kullanılmaz', () => {
  it('başka sütundaki tarihi çalmaz', () => {
    const lines: LayoutLine[] = [
      // Sol sütunda alakasız bir tarih; etiket sağda ve kendi değeri yok.
      line(500, [[25, 'İrsaliye Tarihi: 01-01-2020'], [407, 'Fatura Tarihi:']]),
    ]
    assert.equal(findLabelledDateFromLayout(lines, INVOICE_DATE_LABELS, parseDate), null)
  })

  it('etiketin sağındaki tarihi alır', () => {
    const lines: LayoutLine[] = [
      line(500, [[25, 'İrsaliye Tarihi: 01-01-2020'], [407, 'Fatura Tarihi:'], [484, '04-12-2026']]),
    ]
    assert.equal(findLabelledDateFromLayout(lines, INVOICE_DATE_LABELS, parseDate)?.value, '2026-12-04')
  })
})

describe('arama sırası ve sınırlar', () => {
  it('aynı satır komşu satıra tercih edilir', () => {
    const lines: LayoutLine[] = [
      line(610, [[484, '01-01-2020']]),
      line(600, [[407, 'Fatura Tarihi:'], [484, '04-12-2026']]),
    ]
    const hit = findLabelledDateFromLayout(lines, INVOICE_DATE_LABELS, parseDate)
    assert.equal(hit?.value, '2026-12-04')
    assert.equal(hit?.lineOffset, 0)
  })

  it('iki satırdan uzaktaki tarihe uzanmaz', () => {
    const lines: LayoutLine[] = [
      line(640, [[484, '04-12-2026']]),
      line(630, [[484, '']]),
      line(620, [[484, '']]),
      line(610, [[407, 'Fatura Tarihi:']]),
    ]
    assert.equal(findLabelledDateFromLayout(lines, INVOICE_DATE_LABELS, parseDate), null)
  })

  it('etiket hiç yoksa null döner', () => {
    const lines: LayoutLine[] = [line(600, [[25, 'Sadece metin'], [484, '04-12-2026']])]
    assert.equal(findLabelledDateFromLayout(lines, INVOICE_DATE_LABELS, parseDate), null)
  })

  it('Düzenleme Tarihi etiketi de kabul edilir', () => {
    const lines: LayoutLine[] = [line(600, [[400, 'Düzenleme Tarihi:'], [484, '15-08-2026']])]
    assert.equal(findLabelledDateFromLayout(lines, INVOICE_DATE_LABELS, parseDate)?.value, '2026-08-15')
  })

  it('geçersiz tarih (31-02) kabul edilmez', () => {
    const lines: LayoutLine[] = [line(600, [[407, 'Fatura Tarihi:'], [484, '31-02-2026']])]
    assert.equal(findLabelledDateFromLayout(lines, INVOICE_DATE_LABELS, parseDate), null)
  })
})
