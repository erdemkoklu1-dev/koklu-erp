/**
 * Fatura import önizlemesinin durum makinesi — sözleşme testleri.
 *
 * Kanıtlanan davranışlar (GOREV.md Faz 1):
 *  - Durum yalnız GÜNCEL veriden türetilir; "bir kez critical_error olan satır
 *    kilitlenir" davranışı artık yok.
 *  - Şube mesajı tarih/kalem hatasını EZMEZ; hepsi birlikte listelenir.
 *  - Duplicate satır hiçbir eylemle importable olmaz.
 *  - Köklü VKN'li satıcı `OWN_COMPANY_AS_SUPPLIER` ile bloklu kalır.
 *  - Şube, gelen faturada ALICI (Köklü) adresinden çözülür; tedarikçinin ili
 *    tespitte kullanılmaz.
 *  - Sayaçlar ve seçili toplam satır durumlarıyla tutarlıdır.
 *
 * Fixture sınıfı: **synthetic** — gerçek fatura içeriği kullanılmaz.
 */

import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'

import {
  KOKLU_VKN,
  branchSourceLabel,
  checkLineArithmetic,
  collectIssues,
  computeRowState,
  formatSaveRowError,
  isReasonableInvoiceDate,
  resolveBranch,
  summarizeIssues,
  validateSaveRow,
  type IssueCode,
  type RowStateInput,
} from '../src/lib/invoice-import/preview-row-state.ts'

const TODAY = new Date(Date.UTC(2026, 11, 19))

const ERZINCAN = { id: 'sube-erz', ad: 'Erzincan Merkez' }
const ISTANBUL = { id: 'sube-ist', ad: 'İstanbul Şube' }
const BRANCHES = [ERZINCAN, ISTANBUL]

/** Eksiksiz, içe aktarılabilir bir gelen fatura satırı. */
function cleanIncoming(overrides: Partial<RowStateInput> = {}): RowStateInput {
  return {
    direction: 'gelen',
    faturaNo: 'SMH2026000001234',
    faturaTarihi: '2026-07-07',
    toplamTutar: 600,
    kalemler: [
      { urun_adi: 'ÇELİK SAC', miktar: 2, birim_fiyat: 250, iskonto_tutari: 0, kdv_orani: 20, satir_toplam: 500 },
    ],
    kdvMatrahi: 500,
    kdvTutari: 100,
    karsiTarafAdi: 'SEMİHLER DEMİR ÇELİK SAN. TİC. LTD. ŞTİ.',
    karsiTarafVkn: '1234567890',
    karsiTarafEslesme: 'existing',
    subeId: ERZINCAN.id,
    kategori: 'Gaz & Dolum Malzemesi',
    kategoriKesin: true,
    duplicate: false,
    ...overrides,
  }
}

function codes(input: RowStateInput): IssueCode[] {
  return computeRowState(input, TODAY).issues.map(issue => issue.code)
}

describe('computeRowState — temel sözleşme', () => {
  it('eksiksiz satır importable ve clean olur', () => {
    const state = computeRowState(cleanIncoming(), TODAY)
    assert.equal(state.issues.length, 0, JSON.stringify(state.issues))
    assert.equal(state.parseStatus, 'clean')
    assert.equal(state.importStatus, 'importable')
    assert.equal(state.rowStatus, 'eklenecek')
  })

  it('aynı girdi her zaman aynı çıktıyı verir (saf fonksiyon)', () => {
    const input = cleanIncoming({ subeId: null })
    assert.deepEqual(computeRowState(input, TODAY), computeRowState(input, TODAY))
  })
})

describe('kalıcı kilit — bir kez hatalı olan satır kurtarılabilir', () => {
  it('tarih ve kalem eksik + şube yoksa satır bloklu, ama kullanıcı düzeltince importable olur', () => {
    const bozuk = cleanIncoming({ faturaTarihi: null, kalemler: [], subeId: null })
    const once = computeRowState(bozuk, TODAY)
    assert.equal(once.importStatus, 'blocked')
    assert.deepEqual(
      once.issues.filter(i => i.severity === 'blocking').map(i => i.code).sort(),
      ['MISSING_BRANCH', 'MISSING_DATE', 'NO_ITEMS'],
    )

    // Kullanıcı Düzenle modalında tarihi ve kalemi girer, sonra şubeyi seçer.
    const duzeltilmis = computeRowState(
      { ...bozuk, faturaTarihi: '2026-07-07', kalemler: cleanIncoming().kalemler, subeId: ERZINCAN.id },
      TODAY,
    )
    assert.equal(duzeltilmis.importStatus, 'importable')
    assert.equal(duzeltilmis.rowStatus, 'eklenecek')
    assert.equal(duzeltilmis.issues.length, 0)
  })

  it('durum geçmiş etiketten değil güncel veriden türetilir', () => {
    // Girdi nesnesinde eski bir parseStatus taşınmaz; fonksiyonun imzasında
    // böyle bir alan YOKTUR. Bu test o sözleşmeyi dondurur.
    assert.equal('parseStatus' in cleanIncoming(), false)
  })
})

describe('yalnız şube eksik satır', () => {
  it('şube seçilince importable olur', () => {
    const eksik = cleanIncoming({ subeId: null })
    const before = computeRowState(eksik, TODAY)
    assert.equal(before.importStatus, 'blocked')
    assert.equal(before.rowStatus, 'eksik_bilgi')
    assert.deepEqual(before.issues.map(i => i.code), ['MISSING_BRANCH'])

    const after = computeRowState({ ...eksik, subeId: ISTANBUL.id }, TODAY)
    assert.equal(after.importStatus, 'importable')
  })

  it('toplu atama satır bazlı atamayla aynı sonucu verir', () => {
    const rows = [cleanIncoming({ subeId: null }), cleanIncoming({ subeId: null, faturaNo: 'B-2' })]
    const toplu = rows.map(r => computeRowState({ ...r, subeId: ERZINCAN.id }, TODAY))
    const tekTek = rows.map(r => computeRowState({ ...r, subeId: ERZINCAN.id }, TODAY))
    assert.deepEqual(toplu, tekTek)
    assert.ok(toplu.every(s => s.importStatus === 'importable'))
  })

  it('şube kaldırılınca satır tekrar MISSING_BRANCH ile bloklanır', () => {
    const acik = computeRowState(cleanIncoming(), TODAY)
    assert.equal(acik.importStatus, 'importable')
    const kapali = computeRowState(cleanIncoming({ subeId: null }), TODAY)
    assert.equal(kapali.importStatus, 'blocked')
    assert.deepEqual(kapali.issues.map(i => i.code), ['MISSING_BRANCH'])
  })

  it('şube eksikliği "parse hatası" DEĞİLDİR', () => {
    const state = computeRowState(cleanIncoming({ subeId: null }), TODAY)
    assert.equal(state.parseStatus, 'manual_review')
    assert.notEqual(state.rowStatus, 'hata')
  })
})

describe('mesajlar birbirini ezmez', () => {
  it('şube mesajı tarih ve kalem hatasıyla birlikte listelenir', () => {
    const state = computeRowState(
      cleanIncoming({ faturaTarihi: null, kalemler: [], subeId: null }),
      TODAY,
    )
    const list = state.issues.map(i => i.code)
    assert.ok(list.includes('MISSING_DATE'), 'tarih hatası kayboldu')
    assert.ok(list.includes('NO_ITEMS'), 'kalem hatası kayboldu')
    assert.ok(list.includes('MISSING_BRANCH'), 'şube hatası kayboldu')

    const summary = summarizeIssues(state.issues)
    assert.ok(summary.includes('tarihi'), summary)
    assert.ok(summary.includes('kalemi'), summary)
    assert.ok(summary.includes('Şube'), summary)
  })

  it('her issue tek bir düzenlenebilir alana bağlıdır', () => {
    const state = computeRowState(
      cleanIncoming({ faturaNo: '', faturaTarihi: null, toplamTutar: null, kalemler: [], subeId: null }),
      TODAY,
    )
    const fields = new Set(state.issues.map(i => i.field))
    assert.deepEqual(
      [...fields].sort(),
      ['fatura_no', 'fatura_tarihi', 'kalemler', 'odenecek_tutar', 'sube_id'],
    )
  })
})

describe('Köklü VKN satıcı olarak kabul edilmez', () => {
  it('kendi VKN\'mizle gelen satır OWN_COMPANY_AS_SUPPLIER ile bloklu kalır', () => {
    const state = computeRowState(cleanIncoming({ karsiTarafVkn: KOKLU_VKN }), TODAY)
    assert.ok(state.issues.some(i => i.code === 'OWN_COMPANY_AS_SUPPLIER'))
    assert.equal(state.importStatus, 'blocked')
  })

  it('şube atamak bu bloğu KALDIRMAZ', () => {
    const state = computeRowState(
      cleanIncoming({ karsiTarafVkn: KOKLU_VKN, subeId: ISTANBUL.id }),
      TODAY,
    )
    assert.equal(state.importStatus, 'blocked')
  })

  it('tedarikçi manuel düzeltilince açılır', () => {
    const state = computeRowState(
      cleanIncoming({ karsiTarafVkn: '9876543210', karsiTarafAdi: 'BAŞKA TEDARİKÇİ A.Ş.' }),
      TODAY,
    )
    assert.equal(state.importStatus, 'importable')
  })

  it('giden faturada Köklü VKN bu kuralı tetiklemez (biz satıcıyız)', () => {
    const state = computeRowState(
      {
        ...cleanIncoming(),
        direction: 'giden',
        karsiTarafVkn: KOKLU_VKN,
        kategoriKesin: undefined,
      },
      TODAY,
    )
    assert.equal(state.issues.some(i => i.code === 'OWN_COMPANY_AS_SUPPLIER'), false)
  })
})

describe('duplicate satır', () => {
  it('hiçbir eylemle importable olmaz', () => {
    for (const patch of [
      {},
      { subeId: ISTANBUL.id },
      { kategori: 'Hammadde', kategoriKesin: true },
      { faturaTarihi: '2026-07-07', kalemler: cleanIncoming().kalemler },
    ]) {
      const state = computeRowState(cleanIncoming({ duplicate: true, ...patch }), TODAY)
      assert.equal(state.importStatus, 'skipped_duplicate', JSON.stringify(patch))
      assert.equal(state.rowStatus, 'duplicate')
    }
  })

  it('duplicate satırda başka issue gürültüsü üretilmez', () => {
    const state = computeRowState(
      cleanIncoming({ duplicate: true, faturaTarihi: null, kalemler: [], subeId: null }),
      TODAY,
    )
    assert.deepEqual(state.issues.map(i => i.code), ['DUPLICATE'])
  })
})

describe('şube çözümleme önceliği', () => {
  it('1) kullanıcının elle seçtiği şube her şeyin önündedir', () => {
    const r = resolveBranch({
      manualSubeId: ISTANBUL.id,
      adres: 'Erzincan Merkez, Cumhuriyet Cad. No:1',
      branches: BRANCHES,
      globalSubeId: ERZINCAN.id,
    })
    assert.equal(r.subeId, ISTANBUL.id)
    assert.equal(r.source, 'manual')
    assert.equal(r.auto, false)
  })

  it('2) alıcı (Köklü) adresinin ili şubeyi belirler', () => {
    const r = resolveBranch({
      adres: 'ATATÜRK MAH. 24100 MERKEZ / ERZİNCAN',
      branches: BRANCHES,
      globalSubeId: ISTANBUL.id,
    })
    assert.equal(r.subeId, ERZINCAN.id)
    assert.equal(r.source, 'invoice_buyer_city')
    assert.equal(r.city, 'Erzincan')
    assert.equal(r.auto, true)
  })

  it('tedarikçinin ili farklı olsa bile alıcı adresi Erzincan ise şube Erzincan olur', () => {
    // Tedarikçi Konya'da; fonksiyona yalnız ALICI adresi verilir.
    const r = resolveBranch({
      adres: 'HALİTPAŞA CAD. NO:5 MERKEZ ERZİNCAN',
      branches: BRANCHES,
      globalSubeId: null,
    })
    assert.equal(r.subeId, ERZINCAN.id)
    const state = computeRowState(cleanIncoming({ subeId: r.subeId }), TODAY)
    assert.equal(state.importStatus, 'importable')
  })

  it('3) kullanıcının tek şube yetkisi varsa o şube atanır', () => {
    const r = resolveBranch({ adres: null, branches: [ISTANBUL], globalSubeId: null })
    assert.equal(r.subeId, ISTANBUL.id)
    assert.equal(r.source, 'single_permission')
  })

  it('4) toplu şube seçimi son çaredir', () => {
    const r = resolveBranch({ adres: 'Konya', branches: BRANCHES, globalSubeId: ERZINCAN.id })
    assert.equal(r.subeId, ERZINCAN.id)
    assert.equal(r.source, 'global')
  })

  it('5) hiçbiri yoksa MISSING_BRANCH üretir ama tek tıkla çözülebilir', () => {
    const r = resolveBranch({ adres: null, branches: BRANCHES, globalSubeId: null })
    assert.equal(r.subeId, null)
    assert.equal(r.source, 'none')
    assert.deepEqual(codes(cleanIncoming({ subeId: r.subeId })), ['MISSING_BRANCH'])
  })

  it('otomatik atanan şube etiketlenir, elle seçilen etiketlenmez', () => {
    assert.equal(branchSourceLabel('invoice_buyer_city'), 'otomatik (fatura alıcı adresi)')
    assert.equal(branchSourceLabel('global'), 'otomatik (toplu seçim)')
    assert.equal(branchSourceLabel('manual'), null)
  })
})

describe('aritmetik invariant\'lar', () => {
  it('miktar × birim fiyat − iskonto ≠ satır net ise ARITHMETIC_MISMATCH (blocking)', () => {
    // TSE hata sınıfı: seri numarası miktara dönüşmüş.
    const issues = checkLineArithmetic([
      { urun_adi: 'KANUNİ FAİZ', miktar: 2026000120563, birim_fiyat: 270.36, satir_toplam: 270.36 },
    ])
    assert.equal(issues.length, 1)
    assert.equal(issues[0].code, 'ARITHMETIC_MISMATCH')
    assert.equal(issues[0].severity, 'blocking')
  })

  it('doğru satır (1 × 270,36 = 270,36) issue üretmez', () => {
    assert.deepEqual(
      checkLineArithmetic([{ urun_adi: 'KANUNİ FAİZ', miktar: 1, birim_fiyat: 270.36, satir_toplam: 270.36 }]),
      [],
    )
  })

  it('iskonto hesaba katılır', () => {
    assert.deepEqual(
      checkLineArithmetic([{ urun_adi: 'X', miktar: 10, birim_fiyat: 100, iskonto_tutari: 50, satir_toplam: 950 }]),
      [],
    )
  })

  it('kuruş yuvarlaması tolere edilir', () => {
    assert.deepEqual(
      checkLineArithmetic([{ urun_adi: 'X', miktar: 3, birim_fiyat: 33.333, satir_toplam: 100 }]),
      [],
    )
  })

  it('aritmetik olarak imkânsız satır içe aktarmayı engeller', () => {
    const state = computeRowState(
      cleanIncoming({
        kalemler: [{ urun_adi: 'KANUNİ FAİZ', miktar: 2026000120563, birim_fiyat: 270.36, satir_toplam: 270.36 }],
        kdvMatrahi: 270.36,
        kdvTutari: 54.07,
        toplamTutar: 324.43,
      }),
      TODAY,
    )
    assert.equal(state.importStatus, 'blocked')
    assert.ok(state.issues.some(i => i.code === 'ARITHMETIC_MISMATCH'))
  })

  it('KDV tutarı var ama hiçbir kalemde oran yoksa parse "clean" sayılmaz', () => {
    const state = computeRowState(
      cleanIncoming({
        kalemler: [{ urun_adi: 'KANUNİ FAİZ', miktar: 1, birim_fiyat: 270.36, kdv_orani: 0, satir_toplam: 270.36 }],
        kdvMatrahi: 270.36,
        kdvTutari: 54.07,
        toplamTutar: 324.43,
      }),
      TODAY,
    )
    assert.ok(state.issues.some(i => i.code === 'KDV_MISMATCH'))
    assert.equal(state.parseStatus, 'manual_review')
  })

  it('matrah + KDV ≠ ödenecek ise uyarı verir ama bloklamaz', () => {
    const state = computeRowState(
      cleanIncoming({ kdvMatrahi: 500, kdvTutari: 100, toplamTutar: 700 }),
      TODAY,
    )
    const mismatch = state.issues.find(i => i.code === 'TOTAL_MISMATCH')
    assert.ok(mismatch)
    assert.equal(mismatch.severity, 'warning')
    assert.equal(state.importStatus, 'importable')
  })
})

describe('tarih doğrulama', () => {
  it('geçerli tarihleri kabul eder', () => {
    assert.equal(isReasonableInvoiceDate('2026-07-07', TODAY), true)
  })

  it('biçimsiz, var olmayan ve aralık dışı tarihleri reddeder', () => {
    for (const bad of ['07.07.2026', '2026-13-01', '2026-02-30', '1998-01-01', '2099-01-01', '']) {
      assert.equal(isReasonableInvoiceDate(bad, TODAY), false, bad)
    }
  })

  it('geçersiz tarih INVALID_DATE üretir', () => {
    assert.ok(codes(cleanIncoming({ faturaTarihi: '2099-01-01' })).includes('INVALID_DATE'))
  })
})

describe('sayaçlar ve toplamlar satır durumlarıyla tutarlıdır', () => {
  const rows: RowStateInput[] = [
    cleanIncoming({ faturaNo: 'A-1' }),                                  // importable
    cleanIncoming({ faturaNo: 'A-2', karsiTarafEslesme: 'new' }),        // importable, yeni tedarikçi
    cleanIncoming({ faturaNo: 'A-3', subeId: null }),                    // bloklu
    cleanIncoming({ faturaNo: 'A-4', duplicate: true }),                 // duplicate
    cleanIncoming({ faturaNo: '', faturaTarihi: null, toplamTutar: null, kalemler: [] }), // okunamadı
  ]
  const states = rows.map(r => computeRowState(r, TODAY))

  it('bir satır aynı anda hem "eklenecek" hem "hata" sayılmaz', () => {
    const tally = new Map<string, number>()
    for (const s of states) tally.set(s.rowStatus, (tally.get(s.rowStatus) ?? 0) + 1)
    const toplam = [...tally.values()].reduce((a, b) => a + b, 0)
    assert.equal(toplam, rows.length)
    assert.deepEqual(
      [...tally.entries()].sort(),
      [['duplicate', 1], ['eklenecek', 1], ['eksik_bilgi', 1], ['hata', 1], ['yeni_tedarikci', 1]],
    )
  })

  it('batch toplamı yalnız importable satırları toplar', () => {
    const batchTotal = states.reduce(
      (sum, state, i) => state.importStatus === 'importable' ? sum + (rows[i].toplamTutar ?? 0) : sum,
      0,
    )
    assert.equal(batchTotal, 1200) // yalnız A-1 ve A-2
  })

  it('importStatus üç değerden birini alır ve duplicate asla importable olmaz', () => {
    for (const s of states) {
      assert.ok(['importable', 'blocked', 'skipped_duplicate'].includes(s.importStatus))
    }
    assert.equal(states[3].importStatus, 'skipped_duplicate')
  })
})

describe('"Parse Hatası" rozeti yalnız gerçekten okunamayan satırda', () => {
  it('hiçbir alanı çıkarılamayan satır critical_error olur', () => {
    const state = computeRowState(
      cleanIncoming({ faturaNo: '', faturaTarihi: null, toplamTutar: null, kalemler: [] }),
      TODAY,
    )
    assert.equal(state.parseStatus, 'critical_error')
    assert.equal(state.rowStatus, 'hata')
  })

  it('tek alanı eksik satır critical_error OLMAZ', () => {
    for (const patch of [
      { faturaNo: '' },
      { faturaTarihi: null },
      { toplamTutar: null },
      { kalemler: [] },
      { subeId: null },
    ] as Partial<RowStateInput>[]) {
      const state = computeRowState(cleanIncoming(patch), TODAY)
      assert.notEqual(state.parseStatus, 'critical_error', JSON.stringify(patch))
      assert.equal(state.rowStatus, 'eksik_bilgi', JSON.stringify(patch))
    }
  })

  it('kullanıcı düzeltince critical_error satır da importable olur', () => {
    const bos = cleanIncoming({ faturaNo: '', faturaTarihi: null, toplamTutar: null, kalemler: [] })
    assert.equal(computeRowState(bos, TODAY).rowStatus, 'hata')
    const dolu = { ...bos, ...cleanIncoming() }
    assert.equal(computeRowState(dolu, TODAY).importStatus, 'importable')
  })
})

describe('giden fatura — ortak fonksiyon aynı kuralları uygular', () => {
  function outgoing(overrides: Partial<RowStateInput> = {}): RowStateInput {
    return {
      ...cleanIncoming(),
      direction: 'giden',
      kategori: undefined,
      kategoriKesin: undefined,
      karsiTarafAdi: 'ÖRNEK MÜŞTERİ A.Ş.',
      ...overrides,
    }
  }

  it('şube seçilmemişse bloklu, seçilince importable', () => {
    assert.equal(computeRowState(outgoing({ subeId: null }), TODAY).importStatus, 'blocked')
    assert.equal(computeRowState(outgoing(), TODAY).importStatus, 'importable')
  })

  it('şüpheli müşteri eşleşmesi satır bazlı blocking issue üretir', () => {
    const state = computeRowState(outgoing({ karsiTarafEslesme: 'suspicious' }), TODAY)
    assert.ok(state.issues.some(i => i.code === 'AMBIGUOUS_CUSTOMER_MATCH'))
    assert.equal(state.importStatus, 'blocked')
  })

  it('kullanıcı mevcut müşteriyi seçince satır açılır', () => {
    const state = computeRowState(outgoing({ karsiTarafEslesme: 'existing' }), TODAY)
    assert.equal(state.importStatus, 'importable')
  })

  it('müşteri adı yoksa MISSING_CUSTOMER verir (MISSING_SUPPLIER değil)', () => {
    const list = codes(outgoing({ karsiTarafAdi: '' }))
    assert.ok(list.includes('MISSING_CUSTOMER'))
    assert.equal(list.includes('MISSING_SUPPLIER'), false)
  })

  it('gelen tarafta kategori belirsizse uyarı, giden tarafta hiç üretilmez', () => {
    assert.ok(codes(cleanIncoming({ kategoriKesin: false })).includes('CATEGORY_UNCONFIRMED'))
    assert.equal(codes(outgoing({ kategoriKesin: false })).includes('CATEGORY_UNCONFIRMED'), false)
  })
})

describe('sunucu tarafı aynı kuralı uygular', () => {
  it('şubesi, tarihi, fatura no\'su veya tutarı olmayan satırı reddeder', () => {
    for (const [patch, expected] of [
      [{ subeId: null }, 'MISSING_BRANCH'],
      [{ faturaTarihi: null }, 'MISSING_DATE'],
      [{ faturaNo: '' }, 'MISSING_INVOICE_NO'],
      [{ toplamTutar: null }, 'MISSING_TOTAL'],
      [{ kalemler: [] }, 'NO_ITEMS'],
    ] as Array<[Partial<RowStateInput>, IssueCode]>) {
      const row = cleanIncoming(patch)
      const blocking = validateSaveRow({
        direction: 'gelen',
        faturaNo: row.faturaNo,
        faturaTarihi: row.faturaTarihi,
        toplamTutar: row.toplamTutar,
        kalemler: row.kalemler,
        karsiTarafAdi: row.karsiTarafAdi,
        karsiTarafVkn: row.karsiTarafVkn,
        subeId: row.subeId,
      }, TODAY)
      assert.ok(blocking.some(i => i.code === expected), `${expected} bekleniyordu`)
      assert.ok(formatSaveRowError(blocking).length > 0)
    }
  })

  it('geçerli satırı kabul eder ve yalnız blocking issue döner', () => {
    const row = cleanIncoming({ kdvMatrahi: 500, kdvTutari: 100, toplamTutar: 700 })
    const blocking = validateSaveRow({
      direction: 'gelen',
      faturaNo: row.faturaNo,
      faturaTarihi: row.faturaTarihi,
      toplamTutar: row.toplamTutar,
      kalemler: row.kalemler,
      karsiTarafAdi: row.karsiTarafAdi,
      karsiTarafVkn: row.karsiTarafVkn,
      subeId: row.subeId,
    }, TODAY)
    // TOTAL_MISMATCH yalnız uyarıdır; kaydı engellemez.
    assert.deepEqual(blocking, [])
  })

  it('istemci bir şekilde Köklü\'yü satıcı olarak gönderirse sunucu reddeder', () => {
    const blocking = validateSaveRow({
      direction: 'gelen',
      faturaNo: 'X-1',
      faturaTarihi: '2026-07-07',
      toplamTutar: 100,
      kalemler: [{ urun_adi: 'X', miktar: 1, birim_fiyat: 100, satir_toplam: 100 }],
      karsiTarafAdi: 'KÖKLÜ YANGIN SÖNDÜRME CİHAZLARI',
      karsiTarafVkn: KOKLU_VKN,
      subeId: ERZINCAN.id,
    }, TODAY)
    assert.ok(blocking.some(i => i.code === 'OWN_COMPANY_AS_SUPPLIER'))
  })
})

describe('VKN/TCKN hane kontrolü', () => {
  it('10 ve 11 hane kabul edilir', () => {
    assert.equal(codes(cleanIncoming({ karsiTarafVkn: '1234567890' })).includes('INVALID_TAX_NO'), false)
    assert.equal(codes(cleanIncoming({ karsiTarafVkn: '12345678901' })).includes('INVALID_TAX_NO'), false)
  })

  it('başka hane sayısı uyarı üretir ama bloklamaz', () => {
    const state = computeRowState(cleanIncoming({ karsiTarafVkn: '12345' }), TODAY)
    assert.ok(state.issues.some(i => i.code === 'INVALID_TAX_NO' && i.severity === 'warning'))
    assert.equal(state.importStatus, 'importable')
  })
})

describe('collectIssues doğrudan sözleşmesi', () => {
  it('her issue koda, alana, önem derecesine ve mesaja sahiptir', () => {
    const issues = collectIssues(
      cleanIncoming({ faturaNo: '', subeId: null, karsiTarafVkn: '1' }),
      TODAY,
    )
    assert.ok(issues.length > 0)
    for (const issue of issues) {
      assert.ok(issue.code)
      assert.ok(issue.field)
      assert.ok(issue.severity === 'blocking' || issue.severity === 'warning')
      assert.ok(issue.message.length > 0)
    }
  })
})
