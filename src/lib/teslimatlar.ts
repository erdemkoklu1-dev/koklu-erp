import { createServiceClient } from '@/lib/supabase/service'
import { createTypedServiceClient } from '@/lib/supabase/typed'
import {
  TESLIMAT_ERROR,
  computeStokDelta,
  computeStokEtkisi,
  mapRpcError,
  planTeslimatLines,
  type TeslimatError,
  type ExistingTeslimatKalem,
  type TeslimatDurum,
} from '@/lib/teslimat/teslimat-update'
import {
  TeslimatTakipError,
  buildDurumGecisKey,
  buildDurumPatch,
  buildTakipKapatmaKey,
  isTeslimatDurum,
  mapTakipRpcError,
} from '@/lib/teslimat/status-transition'
export {
  TESLIMAT_CANCELLED_STATUS_ALIASES,
  isCancelledTeslimatStatus,
  normalizeTeslimatStatus,
  quotedTeslimatStatuses,
} from '@/lib/teslimat-status'

export const HAREKET_TIPLERI = [
  'yeni_cihaz_teslim',
  'dolumlu_teslim',
  'yenilenmis_teslim',
  'yedek_parca_teslim',
  'emanet_teslim',
  'dolum_icin_alindi',
  'bakim_icin_alindi',
  'yenileme_icin_alindi',
  'emanet_geri_alindi',
  'hurda_icin_alindi',
  'diger',
] as const

export type HareketTipi = typeof HAREKET_TIPLERI[number]
export type HareketYonu = 'giden' | 'gelen'

export const HAREKET_TIPI_LABELS: Record<HareketTipi, string> = {
  yeni_cihaz_teslim: 'Yeni cihaz teslim',
  dolumlu_teslim: 'Dolumlu teslim',
  yenilenmis_teslim: 'Yenilenmiş teslim',
  yedek_parca_teslim: 'Yedek parça teslim',
  emanet_teslim: 'Emanet teslim',
  dolum_icin_alindi: 'Dolum için alındı',
  bakim_icin_alindi: 'Bakım için alındı',
  yenileme_icin_alindi: 'Yenileme için alındı',
  emanet_geri_alindi: 'Emanet geri alındı',
  hurda_icin_alindi: 'Hurda için alındı',
  diger: 'Diğer',
}

export const STOKTAN_DUSEN_TIPLER = new Set<HareketTipi>([
  'yeni_cihaz_teslim',
  'yenilenmis_teslim',
  'yedek_parca_teslim',
  'emanet_teslim',
])

export const MUSTERI_ENVANTER_TIPLERI = new Set<HareketTipi>([
  'yeni_cihaz_teslim',
  'dolumlu_teslim',
  'yenilenmis_teslim',
  'yedek_parca_teslim',
])

export const GERI_TIPLERI_ACIKLAMA: Record<HareketTipi, string> = {
  yeni_cihaz_teslim:    'Stoktan düşülür, müşteri cihaz listesine eklenir. Ön kayda dahil edilir.',
  dolumlu_teslim:       'Dolumu yapılan cihaz müşteriye teslim edilir. Müşteri envanterine eklenir.',
  yenilenmis_teslim:    'Yenilenmiş cihaz teslim edilir, stoktan düşülür.',
  yedek_parca_teslim:   'Yedek parça teslim edilir, stoktan düşülür.',
  emanet_teslim:        'Cihaz geçici olarak müşteriye bırakılır. Geri alınması takip edilir.',
  dolum_icin_alindi:    'Dolum için müşteriden cihaz alınır. Dolumdan sonra geri teslim edilecek.',
  bakim_icin_alindi:    'Bakım için müşteriden cihaz alınır. Bakımdan sonra geri teslim edilecek.',
  yenileme_icin_alindi: 'Yenileme için müşteriden cihaz alınır.',
  emanet_geri_alindi:   'Daha önce bırakılan emanet cihaz geri alınır. Emanet takibi kapatılır.',
  hurda_icin_alindi:    'Hurda cihaz müşteriden alınır.',
  diger:                'Diğer işlem türü. Ayarları manuel belirleyin.',
}

export const GERI_TESLIM_GEREKTIREN_TIPLER = new Set<HareketTipi>([
  'dolum_icin_alindi',
  'bakim_icin_alindi',
  'yenileme_icin_alindi',
])

export type TeslimatKalemInput = {
  /**
   * Mevcut kalemin veritabanı kimliği. `null`/`undefined` ⇒ yeni kalem.
   *
   * Bu alan olmadan kimlik bazlı diff **teknik olarak imkânsızdır** ve
   * delete-then-insert bir tasarım zorunluluğu haline gelir
   * (bkz. `docs/teslimat_atomic_update_design.md` §2.7).
   */
  id?: string | null
  urun_id: string | null
  aciklama: string
  hareket_yonu: HareketYonu
  hareket_tipi: HareketTipi
  miktar: number
  birim: string
  birim_fiyat: number
  stoktan_duser_mi: boolean
  musteri_envanterine_isler_mi: boolean
  emanet_mi: boolean
  geri_alinmasi_gerekir_mi: boolean
  hedef_tarih: string | null
  faturalanir_mi: boolean
  onceki_kalem_id?: string | null
  notlar?: string | null
}

export type TeslimatInput = {
  firma_id?: string
  customer_id: string
  sube_id: string | null
  personel_id: string | null
  teslimat_tarihi: string
  hedef_tarih: string | null
  durum: 'taslak' | 'sevkte' | 'tamamlandi'
  on_kayit_secimi: 'olusturulsun' | 'mevcut_kayda_eklensin' | 'olusturulmasin'
  aciklama: string | null
  notlar: string | null
  kalemler: TeslimatKalemInput[]
  /** Kullanıcının açıkça silmeyi seçtiği kalem kimlikleri. */
  deleteLineIds?: string[]
  /** Sonuçta hiç kalem kalmayacaksa zorunlu açık onay. */
  confirmDeleteAllLines?: boolean
}

/** `updateTeslimat` için istemci tarafından taşınan eşzamanlılık/idempotency bilgisi. */
export type TeslimatUpdateOptions = {
  /** İstemcinin ekranı açtığı andaki `teslimatlar.updated_at`. */
  expectedUpdatedAt?: string | null
  /** Tek kullanıcı kaydetme işlemi boyunca stabil kalan anahtar. */
  idempotencyKey?: string | null
}

/** Stabil kodlu teslimat hatası; ham veritabanı mesajı kullanıcıya sızmaz. */
export class TeslimatUpdateError extends Error {
  code: TeslimatError['code']
  retryable: boolean

  constructor(error: TeslimatError) {
    super(error.message)
    this.name = 'TeslimatUpdateError'
    this.code = error.code
    this.retryable = error.retryable
  }
}

export function todayISO() {
  return new Date().toISOString().slice(0, 10)
}

export function daysSince(date: string | null | undefined) {
  if (!date) return 0
  return Math.floor((Date.now() - new Date(date).getTime()) / 86400000)
}

export function gecikmeDurumu(date: string | null | undefined) {
  const days = daysSince(date)
  if (days > 15) return 'kritik'
  if (days > 10) return 'gecikmiş'
  return 'normal'
}

function dbErrorMessage(step: string, error: unknown) {
  if (error && typeof error === 'object' && 'message' in error) {
    const message = String((error as { message?: unknown }).message || 'Bilinmeyen veritabanı hatası')
    return `${step}: ${message}`
  }
  if (error instanceof Error) return `${step}: ${error.message}`
  return `${step}: Bilinmeyen hata`
}

type TeslimatDeleteMode = 'auto' | 'physical' | 'soft'

type TeslimatDeleteAnalysis = {
  teslimat: {
    id: string
    teslimat_no: string
    durum: string
    on_kayit_olusturuldu?: boolean | null
  }
  counts: {
    kalemler: number
    stokEtkiliKalemler: number
    durumGecmisi: number
    emanetTakipleri: number
    geriTeslimTakipleri: number
    onKayitlar: number
  }
  physicalSafe: boolean
  reasons: string[]
}

export class TeslimatDeleteError extends Error {
  code: 'NOT_FOUND' | 'SOFT_DELETE_REQUIRED' | 'UNSAFE_PHYSICAL_DELETE' | 'DB_ERROR'
  cause?: unknown
  analysis?: TeslimatDeleteAnalysis

  constructor(
    message: string,
    code: TeslimatDeleteError['code'],
    options: { cause?: unknown; analysis?: TeslimatDeleteAnalysis } = {},
  ) {
    super(message)
    this.name = 'TeslimatDeleteError'
    this.code = code
    this.cause = options.cause
    this.analysis = options.analysis
  }
}

function logTeslimatDeleteError(step: string, error: unknown, context?: Record<string, unknown>) {
  console.error('[teslimat-delete]', step, {
    context,
    error,
  })
}

export async function nextTeslimatNo() {
  const supabase = createServiceClient()
  const year = new Date().getFullYear()
  const prefix = `TS-${year}-`
  const { data } = await supabase
    .from('teslimatlar')
    .select('teslimat_no')
    .like('teslimat_no', `${prefix}%`)
    .order('created_at', { ascending: false })
    .limit(1)

  const last = data?.[0]?.teslimat_no as string | undefined
  const next = last ? (Number(last.replace(prefix, '')) || 0) + 1 : 1
  return `${prefix}${String(next).padStart(5, '0')}`
}

export async function adjustUrunStok(urunId: string, miktar: number, referansNo: string, aciklama: string) {
  const supabase = createServiceClient()
  const { data: current } = await supabase
    .from('urun_stok')
    .select('id, stok_adedi')
    .eq('urun_id', urunId)
    .maybeSingle()

  const mevcut = Number(current?.stok_adedi ?? 0)
  const yeniStok = mevcut - miktar

  if (current?.id) {
    const { error } = await supabase
      .from('urun_stok')
      .update({ stok_adedi: yeniStok, updated_at: new Date().toISOString() })
      .eq('id', current.id)
    if (error) throw new Error(dbErrorMessage('Ürün stoku güncellenemedi', error))
  } else {
    const { error } = await supabase
      .from('urun_stok')
      .insert({ urun_id: urunId, stok_adedi: yeniStok })
    if (error) throw new Error(dbErrorMessage('Ürün stoku oluşturulamadı', error))
  }

  const { error: hareketError } = await supabase.from('depo_hareketleri').insert({
    hareket_tipi: 'cikis',
    kaynak: 'urun',
    kaynak_id: urunId,
    miktar,
    tarih: todayISO(),
    referans_no: referansNo,
    aciklama,
  })
  if (hareketError) throw new Error(dbErrorMessage('Depo hareketi oluşturulamadı', hareketError))
}

/**
 * Tek kalemin veritabanı alanları. `teslimat_id` ve `firma_id` bilinçli olarak
 * BURADA ÜRETİLMEZ — atomik RPC bunları doğrulanmış üst kayıttan yazar, böylece
 * istemciden gelen değer tenant sınırını aşamaz.
 */
function toKalemFields(input: TeslimatInput, k: TeslimatKalemInput) {
  return {
    urun_id: k.urun_id,
    aciklama: k.aciklama.trim(),
    hareket_yonu: k.hareket_yonu,
    hareket_tipi: k.hareket_tipi,
    miktar: k.miktar,
    birim: k.birim || 'adet',
    birim_fiyat: k.birim_fiyat || 0,
    toplam_tutar: k.miktar * (k.birim_fiyat || 0),
    stoktan_duser_mi: k.stoktan_duser_mi,
    musteri_envanterine_isler_mi: k.musteri_envanterine_isler_mi,
    emanet_mi: k.emanet_mi,
    geri_alinmasi_gerekir_mi: k.geri_alinmasi_gerekir_mi,
    hedef_tarih: k.hedef_tarih || input.hedef_tarih,
    faturalanir_mi: k.faturalanir_mi,
    onceki_kalem_id: k.onceki_kalem_id ?? null,
    notlar: k.notlar ?? null,
  }
}

function toKalemRows(teslimatId: string, input: TeslimatInput, kalemler: TeslimatKalemInput[]) {
  return kalemler.map(k => ({
    teslimat_id: teslimatId,
    ...toKalemFields(input, k),
    firma_id: input.firma_id,
  }))
}

type PersistedKalem = {
  id: string
  urun_id: string | null
  aciklama: string
  hareket_tipi: HareketTipi
  miktar: number
  stoktan_duser_mi: boolean
  emanet_mi: boolean
  geri_alinmasi_gerekir_mi: boolean
  hedef_tarih: string | null
  faturalanir_mi: boolean
  birim: string
  birim_fiyat: number
  toplam_tutar: number
  notlar?: string | null
}

type TakipRow = {
  id: string
  miktar: number
  geri_alinan_miktar?: number | null
  teslim_edilen_miktar?: number | null
}

type NullableFilterQuery<T> = {
  eq: (column: string, value: string) => T
  is: (column: string, value: null) => T
}

function applyNullableFilter<T extends NullableFilterQuery<T>>(query: T, column: string, value: string | null) {
  return value ? query.eq(column, value) : query.is(column, null)
}

async function createEmanetTakipIfNeeded(teslimat: { id: string }, input: TeslimatInput, kalem: PersistedKalem) {
  const miktar = Number(kalem.miktar ?? 0)
  if (miktar <= 0) return

  const supabase = createServiceClient()
  const { data: mevcut, error: mevcutError } = await supabase
    .from('emanet_takipleri')
    .select('id')
    .eq('kalem_id', kalem.id)
    .limit(1)
  if (mevcutError) throw mevcutError
  if ((mevcut ?? []).length > 0) return

  const { error } = await supabase.from('emanet_takipleri').insert({
    teslimat_id: teslimat.id,
    kalem_id: kalem.id,
    customer_id: input.customer_id,
    sube_id: input.sube_id,
    urun_id: kalem.urun_id,
    miktar,
    geri_alinan_miktar: 0,
    hedef_tarih: kalem.hedef_tarih ?? input.hedef_tarih,
    durum: 'acik',
    firma_id: input.firma_id,
  })
  if (error) throw new Error(dbErrorMessage('Emanet takip kaydı oluşturulamadı', error))
}

async function createGeriTeslimTakipIfNeeded(teslimat: { id: string }, input: TeslimatInput, kalem: PersistedKalem) {
  const supabase = createServiceClient()
  const { data: mevcut, error: mevcutError } = await supabase
    .from('geri_teslim_takipleri')
    .select('id')
    .eq('kalem_id', kalem.id)
    .limit(1)
  if (mevcutError) throw mevcutError
  if ((mevcut ?? []).length > 0) return

  const { error } = await supabase.from('geri_teslim_takipleri').insert({
    teslimat_id: teslimat.id,
    kalem_id: kalem.id,
    customer_id: input.customer_id,
    sube_id: input.sube_id,
    urun_id: kalem.urun_id,
    miktar: Number(kalem.miktar ?? 0),
    hedef_tarih: kalem.hedef_tarih ?? input.hedef_tarih,
    firma_id: input.firma_id,
  })
  if (error) throw new Error(dbErrorMessage('Geri teslim takip kaydı oluşturulamadı', error))
}

async function reduceGeriTeslimTakipleri(input: TeslimatInput, kalem: PersistedKalem) {
  const supabase = createServiceClient()
  let query = supabase
    .from('geri_teslim_takipleri')
    .select('id, miktar, teslim_edilen_miktar')
    .eq('customer_id', input.customer_id)
    .in('durum', ['bekliyor', 'kismi_teslim'])
    .order('created_at', { ascending: true })

  query = applyNullableFilter(query, 'sube_id', input.sube_id)
  query = applyNullableFilter(query, 'urun_id', kalem.urun_id)

  const { data, error } = await query
  if (error) throw error

  let kalan = Number(kalem.miktar ?? 0)
  for (const takip of (data ?? []) as TakipRow[]) {
    if (kalan <= 0) break
    const toplam = Number(takip.miktar ?? 0)
    const mevcut = Number(takip.teslim_edilen_miktar ?? 0)
    const acik = Math.max(toplam - mevcut, 0)
    if (acik <= 0) continue

    const kapanan = Math.min(acik, kalan)
    const yeniMiktar = mevcut + kapanan
    kalan -= kapanan
    const durum = yeniMiktar >= toplam ? 'teslim_edildi' : 'kismi_teslim'
    const { error: updateError } = await supabase
      .from('geri_teslim_takipleri')
      .update({
        teslim_edilen_miktar: yeniMiktar,
        durum,
        kapandi_at: durum === 'teslim_edildi' ? new Date().toISOString() : null,
      })
      .eq('id', takip.id)
    if (updateError) throw updateError
  }
}

async function reduceEmanetTakipleri(input: TeslimatInput, kalem: PersistedKalem) {
  const supabase = createServiceClient()
  let query = supabase
    .from('emanet_takipleri')
    .select('id, miktar, geri_alinan_miktar')
    .eq('customer_id', input.customer_id)
    .in('durum', ['acik', 'kismi_kapandi'])
    .order('created_at', { ascending: true })

  query = applyNullableFilter(query, 'sube_id', input.sube_id)
  query = applyNullableFilter(query, 'urun_id', kalem.urun_id)

  const { data, error } = await query
  if (error) throw error

  let kalan = Number(kalem.miktar ?? 0)
  for (const takip of (data ?? []) as TakipRow[]) {
    if (kalan <= 0) break
    const toplam = Number(takip.miktar ?? 0)
    const mevcut = Number(takip.geri_alinan_miktar ?? 0)
    const acik = Math.max(toplam - mevcut, 0)
    if (acik <= 0) continue

    const kapanan = Math.min(acik, kalan)
    const yeniMiktar = mevcut + kapanan
    kalan -= kapanan
    const durum = yeniMiktar >= toplam ? 'kapandi' : 'kismi_kapandi'
    const { error: updateError } = await supabase
      .from('emanet_takipleri')
      .update({
        geri_alinan_miktar: yeniMiktar,
        durum,
        kapandi_at: durum === 'kapandi' ? new Date().toISOString() : null,
      })
      .eq('id', takip.id)
    if (updateError) throw updateError
  }
}

async function applyKalemSideEffects(teslimat: { id: string; teslimat_no: string }, input: TeslimatInput, kalemler: PersistedKalem[]) {
  if (input.durum !== 'tamamlandi') return

  for (const kalem of kalemler ?? []) {
    const urunId = kalem.urun_id
    const miktar = Number(kalem.miktar ?? 0)
    if (urunId && kalem.stoktan_duser_mi && miktar > 0) {
      await adjustUrunStok(urunId, miktar, teslimat.teslimat_no, `${teslimat.teslimat_no} - ${kalem.aciklama}`)
    }
    if (kalem.hareket_tipi === 'emanet_teslim' || kalem.emanet_mi) {
      await createEmanetTakipIfNeeded(teslimat, input, kalem)
    }
    if (GERI_TESLIM_GEREKTIREN_TIPLER.has(kalem.hareket_tipi) || (kalem.geri_alinmasi_gerekir_mi && kalem.hareket_tipi !== 'emanet_teslim')) {
      await createGeriTeslimTakipIfNeeded(teslimat, input, kalem)
    }
    if (kalem.hareket_tipi === 'dolumlu_teslim') {
      await reduceGeriTeslimTakipleri(input, kalem)
    }
    if (kalem.hareket_tipi === 'emanet_geri_alindi') {
      await reduceEmanetTakipleri(input, kalem)
    }
  }
}

/**
 * Teslimat durum geçişi — **tek kanonik atomik yazarla**.
 *
 * ── KALDIRILAN GÜVENSİZ YOL ─────────────────────────────────────────────────
 * Bu fonksiyon, `syncTeslimatSideEffects`in yerini alır. Eski fonksiyon
 * `updateTeslimatDurumAction` içinden çağrılıyor ve `applyKalemSideEffects`
 * üzerinden `adjustUrunStok`u tetikliyordu: yani `tamamlandi` durumuna HER
 * girişte kalemlerin tamamını **mutlak** olarak stoktan tekrar düşüyordu.
 * `sevkte → tamamlandi → sevkte → tamamlandi` dizisi stoku iki kez eksiltiyordu
 * ve bu yazma ne kilit, ne idempotency, ne de transaction taşıyordu.
 *
 * ── YENİ YOL ────────────────────────────────────────────────────────────────
 * Geçiş, yalnızca `durum` içeren bir parent patch ve `p_lines = null`
 * ("kalemlere dokunma") ile mevcut kanonik yazar `teslimat_update_atomic`'e
 * devredilir. Stok net delta modeliyle (`f(yeni) − f(eski)`), `urun_stok` satır
 * kilidiyle, emanet/geri teslim mutabakatıyla, durum geçmişiyle ve idempotency
 * kaydıyla birlikte TEK transaction'da uygulanır.
 *
 * Eşzamanlılık: geçiş öncesi okunan `updated_at` optimistic concurrency damgası
 * olarak geri gönderilir ⇒ iki eşzamanlı geçişten yalnızca biri kazanır,
 * diğeri `TESLIMAT_STALE_WRITE` alır ve hiçbir yazma yapmaz.
 *
 * Idempotency: anahtar `(teslimat, hedef durum, kaynak sürüm)` üçlüsünden
 * deterministik olarak türetilir ⇒ çift tıklama ikinci stok hareketi üretmez.
 */
export async function applyTeslimatDurumGecisi(
  teslimatId: string,
  yeniDurum: TeslimatDurum,
  options: { userId?: string | null; firmaId?: string | null } = {},
) {
  if (!isTeslimatDurum(yeniDurum)) {
    throw new TeslimatUpdateError(mapRpcError({ message: TESLIMAT_ERROR.INVALID_PAYLOAD }))
  }

  const supabase = createTypedServiceClient()

  // Mevcut sürüm ve durum: hem stale-write damgası hem de idempotency anahtarı
  // için gerekir. Bu okuma yazma yapmaz; yetki kararı RPC'nindir.
  const { data: mevcut, error: mevcutError } = await supabase
    .from('teslimatlar')
    .select('id, durum, updated_at')
    .eq('id', teslimatId)
    .maybeSingle()

  if (mevcutError) throw new TeslimatUpdateError(mapRpcError(mevcutError))
  if (!mevcut) throw new TeslimatUpdateError(mapRpcError({ message: TESLIMAT_ERROR.NOT_FOUND }))

  const mevcutDurum = String(mevcut.durum ?? '')
  const version = (mevcut.updated_at as string | null) ?? null

  // Aynı durum tekrar gönderildi ⇒ hiçbir yazma yapılmaz (bkz. planDurumGecisi).
  if (mevcutDurum === yeniDurum) {
    return { id: teslimatId, durum: mevcutDurum, changed: false, replayed: false, atomic: true as const }
  }

  const { data, error: rpcError } = await supabase.rpc('teslimat_update_atomic', {
    p_teslimat_id: teslimatId,
    p_parent_patch: buildDurumPatch(yeniDurum),
    // null ⇒ kalemlere DOKUNMA. Durum geçişi kalem listesini değiştirmez.
    p_lines: null,
    p_delete_line_ids: [],
    p_confirm_delete_all: false,
    p_expected_updated_at: version,
    p_idempotency_key: buildDurumGecisKey(teslimatId, yeniDurum, version),
    p_user_id: options.userId ?? null,
    p_firma_id: options.firmaId ?? null,
  })

  if (rpcError) {
    // Sessizce eski güvensiz akışa DÜŞÜLMEZ: RPC apply edilmemişse
    // `TESLIMAT_RPC_MISSING` ile açık ve teşhis edilebilir hata döner.
    console.error('[teslimat-durum] rpc', { teslimatId, code: rpcError.code })
    throw new TeslimatUpdateError(mapRpcError(rpcError))
  }

  const result = (data ?? {}) as { new_durum?: string; replayed?: boolean }
  return {
    id: teslimatId,
    durum: result.new_durum ?? yeniDurum,
    changed: result.replayed !== true,
    replayed: result.replayed === true,
    atomic: true as const,
  }
}

/**
 * Emanet kaydını geri alınmış olarak kapatır — tek atomik RPC.
 *
 * Tenant sahipliği, satır kilidi, idempotency ve audit izi
 * `db/teslimat_takip_action_atomic.sql` içindedir. Uygulama tarafında
 * `firma_id` YETKİ KANITI OLARAK GÖNDERİLMEZ; yalnızca çapraz kontrol için
 * iletilir ve RPC kendi kararını `kullanici_profiller` üzerinden verir.
 */
export async function emanetGeriAl(
  takipId: string,
  options: { userId?: string | null; firmaId?: string | null; version?: string | null } = {},
) {
  const supabase = createTypedServiceClient()
  const { data, error } = await supabase.rpc('teslimat_emanet_geri_al_atomic', {
    p_takip_id: takipId,
    p_idempotency_key: buildTakipKapatmaKey('emanet', takipId, options.version),
    p_user_id: options.userId ?? null,
    p_firma_id: options.firmaId ?? null,
  })

  if (error) {
    console.error('[teslimat-emanet-geri-al] rpc', { takipId, code: error.code })
    throw new TeslimatTakipError(mapTakipRpcError(error))
  }

  const result = (data ?? {}) as { changed?: boolean; replayed?: boolean; durum?: string }
  return {
    takipId,
    durum: result.durum ?? 'kapandi',
    changed: result.changed === true,
    replayed: result.replayed === true,
  }
}

/**
 * Geri teslim kaydını teslim edildi olarak kapatır — tek atomik RPC.
 * Sözleşme `emanetGeriAl` ile birebir aynıdır.
 */
export async function geriTeslimYap(
  takipId: string,
  options: { userId?: string | null; firmaId?: string | null; version?: string | null } = {},
) {
  const supabase = createTypedServiceClient()
  const { data, error } = await supabase.rpc('teslimat_geri_teslim_yap_atomic', {
    p_takip_id: takipId,
    p_idempotency_key: buildTakipKapatmaKey('geri_teslim', takipId, options.version),
    p_user_id: options.userId ?? null,
    p_firma_id: options.firmaId ?? null,
  })

  if (error) {
    console.error('[teslimat-geri-teslim-yap] rpc', { takipId, code: error.code })
    throw new TeslimatTakipError(mapTakipRpcError(error))
  }

  const result = (data ?? {}) as { changed?: boolean; replayed?: boolean; durum?: string }
  return {
    takipId,
    durum: result.durum ?? 'teslim_edildi',
    changed: result.changed === true,
    replayed: result.replayed === true,
  }
}

async function createOnKayitlarForTeslimat(teslimat: { id: string; teslimat_no: string }, input: TeslimatInput, kalemler: PersistedKalem[]) {
  if (input.durum !== 'tamamlandi') return false

  const adaylar = (kalemler ?? []).filter(k => k.faturalanir_mi && Number(k.toplam_tutar ?? 0) > 0)
  if (adaylar.length === 0) return false

  const supabase = createServiceClient()
  const aciklamalar = adaylar.map(k => `${teslimat.teslimat_no} - ${k.aciklama}`)
  const { data: mevcutlar, error: mevcutError } = await supabase
    .from('on_kayitlar')
    .select('id, aciklama, notlar')
    .eq('customer_id', input.customer_id)
    .in('aciklama', aciklamalar)
  if (mevcutError) throw mevcutError

  const mevcutAciklamalar = new Set((mevcutlar ?? []).map(k => k.aciklama))
  const mevcutKalemler = new Set(
    (mevcutlar ?? [])
      .map(k => String(k.notlar ?? '').match(/Teslimat kalemi: ([0-9a-f-]+)/i)?.[1])
      .filter(Boolean)
  )

  const rows = adaylar
    .filter(k => !mevcutKalemler.has(k.id) && !mevcutAciklamalar.has(`${teslimat.teslimat_no} - ${k.aciklama}`))
    .map(k => ({
      customer_id: input.customer_id,
      kayit_tarihi: input.teslimat_tarihi,
      aciklama: `${teslimat.teslimat_no} - ${k.aciklama}`,
      miktar: Number(k.miktar ?? 1),
      birim: k.birim ?? 'adet',
      birim_fiyat: Number(k.birim_fiyat ?? 0),
      toplam_tutar: Number(k.toplam_tutar ?? 0),
      notlar: `Teslimat modülünden oluşturuldu. Teslimat: ${teslimat.teslimat_no}. Teslimat kalemi: ${k.id}`,
      durum: 'beklemede',
      firma_id: input.firma_id,
    }))

  if (rows.length === 0) return (mevcutlar ?? []).length > 0

  const { error } = await supabase.from('on_kayitlar').insert(rows)
  if (error) throw error

  return true
}

export async function createOnKayitFromTeslimatKalem(kalemId: string, input: {
  aciklama: string
  miktar: number
  birim_fiyat: number
  toplam_tutar: number
  notlar?: string | null
}) {
  const supabase = createServiceClient()
  const { data: kalem, error: kalemError } = await supabase
    .from('teslimat_kalemleri')
    .select('id, aciklama, miktar, birim, birim_fiyat, toplam_tutar, faturalanir_mi, teslimatlar(id, teslimat_no, teslimat_tarihi, durum, customer_id, firma_id)')
    .eq('id', kalemId)
    .single()
  if (kalemError) throw kalemError

  const teslimat = kalem.teslimatlar as {
    id?: string | null
    teslimat_no?: string | null
    teslimat_tarihi?: string | null
    durum?: string | null
    customer_id?: string | null
    firma_id?: string | null
  } | null
  if (!teslimat?.customer_id) throw new Error('Müşteri eşleşmesi bulunamadı.')
  if (teslimat.durum !== 'tamamlandi') throw new Error('Yalnızca tamamlanmış teslimat kalemleri ön kayda aktarılabilir.')
  if (!kalem.faturalanir_mi) throw new Error('Bu kalem ön kayda dahil edilmiyor.')

  const marker = `Teslimat kalemi: ${kalem.id}`
  const { data: mevcutMarker, error: mevcutMarkerError } = await supabase
    .from('on_kayitlar')
    .select('id')
    .ilike('notlar', `%${marker}%`)
    .limit(1)
  if (mevcutMarkerError) throw mevcutMarkerError
  if ((mevcutMarker ?? []).length > 0) {
    return { id: mevcutMarker![0].id as string, created: false }
  }

  const onKayitAciklama = `${teslimat.teslimat_no} - ${input.aciklama.trim() || kalem.aciklama}`
  const { data: mevcutAciklama, error: mevcutAciklamaError } = await supabase
    .from('on_kayitlar')
    .select('id')
    .eq('customer_id', teslimat.customer_id)
    .eq('aciklama', onKayitAciklama)
    .limit(1)
  if (mevcutAciklamaError) throw mevcutAciklamaError
  if ((mevcutAciklama ?? []).length > 0) {
    return { id: mevcutAciklama![0].id as string, created: false }
  }

  const miktar = Number(input.miktar || kalem.miktar || 1)
  const birimFiyat = Number(input.birim_fiyat || 0)
  const toplamTutar = Number(input.toplam_tutar || miktar * birimFiyat)
  if (toplamTutar <= 0) throw new Error('Ön kayıt için tutar sıfırdan büyük olmalı.')

  const { data: onKayit, error } = await supabase
    .from('on_kayitlar')
    .insert({
      customer_id: teslimat.customer_id,
      firma_id: teslimat.firma_id,
      kayit_tarihi: teslimat.teslimat_tarihi,
      aciklama: onKayitAciklama,
      miktar,
      birim: kalem.birim ?? 'adet',
      birim_fiyat: birimFiyat,
      toplam_tutar: toplamTutar,
      notlar: `${input.notlar?.trim() || 'Teslimat modülünden manuel aktarıldı.'} Teslimat: ${teslimat.teslimat_no}. ${marker}`,
      durum: 'beklemede',
    })
    .select('id')
    .single()
  if (error) throw error

  // Ön kayıt işareti YAZILAMAZSA sessizce geçilemez: işaret yoksa aynı teslimat
  // ikinci kez aktarılır ve mükerrer ön kayıt oluşur. Hata yukarı taşınır.
  const { error: markerError } = await supabase
    .from('teslimatlar')
    .update({ on_kayit_olusturuldu: true })
    .eq('id', teslimat.id)
  if (markerError) {
    throw new Error(`Ön kayıt oluşturuldu fakat teslimat işaretlenemedi: ${markerError.message}`)
  }

  return { id: onKayit.id as string, created: true }
}

/*
 * NOT — `reverseExistingStock` KALDIRILDI.
 *
 * Eski hâli (`teslimatlar.ts:633-648`) teslimatın **eski durumuna bakmadan** bütün
 * stok etkisini geri alıyordu; oysa düşüm yalnızca `durum = 'tamamlandi'` iken
 * yapılıyordu. Bu yüzden `taslak → taslak` bir düzenleme, hiç yapılmamış bir düşümü
 * geri alarak stoku şişiriyordu (kanıt: `docs/teslimat_atomic_update_design.md` §2.1 / T1).
 *
 * Yerine `db/teslimat_atomic_update_rpc.sql` içindeki **net delta** modeli geçti;
 * eşdeğerlik ispatı tasarım belgesi §4, testi `tests/teslimat-stock-delta.test.ts`.
 * Referans taraması yapıldı: fonksiyonun başka çağıranı yoktu.
 *
 * NOT — `reverseUrunStok` DA KALDIRILDI (bu sprint).
 * Hiçbir çağıranı kalmamıştı ve dışa açık kaldığı sürece "kilitsiz, idempotency'siz,
 * transaction'sız" ikinci bir stok yazarı olarak durmaya devam ediyordu. Stok
 * iadesi artık yalnızca `teslimat_update_atomic`in net delta yolundan yapılır
 * (GOREV.md §8 "tek yazma noktası").
 */

export async function createTeslimat(input: TeslimatInput, userId?: string | null) {
  if (!input.customer_id) throw new Error('Müşteri seçimi zorunlu.')
  const validKalemler = input.kalemler.filter(k => k.aciklama.trim() && k.miktar > 0)
  if (validKalemler.length === 0) throw new Error('En az bir teslimat kalemi girilmeli.')

  const supabase = createServiceClient()
  const teslimatNo = await nextTeslimatNo()
  const { data: teslimat, error: teslimatError } = await supabase
    .from('teslimatlar')
    .insert({
      teslimat_no: teslimatNo,
      customer_id: input.customer_id,
      sube_id: input.sube_id,
      personel_id: input.personel_id,
      teslimat_tarihi: input.teslimat_tarihi,
      hedef_tarih: input.hedef_tarih,
      durum: input.durum,
      on_kayit_secimi: input.on_kayit_secimi,
      aciklama: input.aciklama,
      notlar: input.notlar,
      created_by: userId ?? null,
      firma_id: input.firma_id,
    })
    .select('id, teslimat_no')
    .single()

  if (teslimatError) throw teslimatError

  const { data: kalemler, error: kalemError } = await supabase
    .from('teslimat_kalemleri')
    .insert(toKalemRows(teslimat.id, input, validKalemler))
    .select('id, urun_id, aciklama, hareket_tipi, miktar, stoktan_duser_mi, emanet_mi, geri_alinmasi_gerekir_mi, hedef_tarih, faturalanir_mi, birim, birim_fiyat, toplam_tutar, notlar')

  if (kalemError) throw kalemError

  // Durum geçmişi yazılamazsa teslimatın izlenebilirliği kaybolur; hata
  // yutulmaz. (Eskiden dönüş değeri hiç okunmuyordu.)
  const { error: gecmisError } = await supabase.from('teslimat_durum_gecmisi').insert({
    teslimat_id: teslimat.id,
    yeni_durum: input.durum,
    aciklama: 'Teslimat oluşturuldu',
    created_by: userId ?? null,
  })
  if (gecmisError) throw gecmisError

  await applyKalemSideEffects(teslimat, input, kalemler ?? [])

  const onKayitOlustu = await createOnKayitlarForTeslimat(teslimat, input, kalemler ?? [])
  if (onKayitOlustu) {
    const { error: markerError } = await supabase
      .from('teslimatlar')
      .update({ on_kayit_olusturuldu: true })
      .eq('id', teslimat.id)
    if (markerError) {
      throw new Error(`Ön kayıt oluşturuldu fakat teslimat işaretlenemedi: ${markerError.message}`)
    }
  }

  return teslimat
}

/**
 * Teslimat güncellemesi — **tek PostgreSQL transaction** içinde.
 *
 * Eski akış altı bağımsız yazma yapıyordu (stok geri alma → emanet sil → geri teslim
 * sil → kalem sil → üst kayıt → kalem ekle). Ortadaki herhangi bir hata kalemleri,
 * emanet ve geri teslim takiplerini kalıcı olarak kaybediyordu ve stok hareketleri
 * zaten geri alınmış oluyordu (denetim raporu §2.4).
 *
 * Artık üst kayıt, kalemler, stok (`urun_stok` + `depo_hareketleri`), emanet
 * takipleri, geri teslim takipleri ve durum geçmişi **tek RPC çağrısında**, tek
 * transaction kapsamında yazılır. Herhangi bir hata bütün değişikliği rollback eder.
 *
 * Kapsam sınırı (bilinçli): ön kayıt (`on_kayitlar`) üretimi transaction DIŞINDADIR.
 * Gerekçe ve kullanıcı kararı: `docs/teslimat_atomic_update_design.md` §8.
 */
export async function updateTeslimat(
  id: string,
  input: TeslimatInput,
  userId?: string | null,
  options: TeslimatUpdateOptions = {},
) {
  if (!input.customer_id) throw new Error('Müşteri seçimi zorunlu.')

  const validKalemler = input.kalemler.filter(k => k.aciklama.trim() && k.miktar > 0)
  if (validKalemler.length === 0 && input.confirmDeleteAllLines !== true) {
    throw new Error('En az bir teslimat kalemi girilmeli.')
  }

  // Generated `Database` şemasına bağlı istemci: RPC argümanları ve kalem
  // sorguları `any` değil, gerçek şema tipiyle derlenir.
  const supabase = createTypedServiceClient()

  // ── Mevcut kalemler: kimlik doğrulaması için (yetki kararı RPC'nindir) ──
  const { data: existingRows, error: existingError } = await supabase
    .from('teslimat_kalemleri')
    .select('id, urun_id, miktar, stoktan_duser_mi')
    .eq('teslimat_id', id)
  if (existingError) {
    throw new TeslimatUpdateError(mapRpcError(existingError))
  }

  const existing: ExistingTeslimatKalem[] = (existingRows ?? []).map(row => ({
    id: String(row.id),
    urun_id: (row.urun_id as string | null) ?? null,
    miktar: Number(row.miktar ?? 0),
    stoktan_duser_mi: Boolean(row.stoktan_duser_mi),
  }))

  // ── Yabancı kalem kimliği daha DB'ye gitmeden reddedilir ──
  const plan = planTeslimatLines(existing, {
    lines: validKalemler.map(kalem => ({ id: kalem.id ?? null, fields: kalem })),
    deleteLineIds: input.deleteLineIds,
    confirmDeleteAllLines: input.confirmDeleteAllLines,
  })
  if (!plan.ok) throw new TeslimatUpdateError(plan.error)

  const rpcLines = (plan.value.lines ?? []).map(line => ({
    id: line.id ?? null,
    fields: toKalemFields(input, line.fields as TeslimatKalemInput),
  }))

  // ── Tek atomik çağrı ──
  const { data, error: rpcError } = await supabase.rpc('teslimat_update_atomic', {
    p_teslimat_id: id,
    p_parent_patch: {
      customer_id: input.customer_id,
      sube_id: input.sube_id,
      personel_id: input.personel_id,
      teslimat_tarihi: input.teslimat_tarihi,
      hedef_tarih: input.hedef_tarih,
      durum: input.durum,
      on_kayit_secimi: input.on_kayit_secimi,
      aciklama: input.aciklama,
      notlar: input.notlar,
    },
    p_lines: rpcLines,
    p_delete_line_ids: plan.value.deleteLineIds,
    p_confirm_delete_all: input.confirmDeleteAllLines === true,
    p_expected_updated_at: options.expectedUpdatedAt ?? null,
    p_idempotency_key: options.idempotencyKey ?? null,
    p_user_id: userId ?? null,
    p_firma_id: input.firma_id ?? null,
  })

  if (rpcError) {
    // Sessizce eski güvensiz akışa DÜŞÜLMEZ (GOREV.md §8). RPC apply edilmemişse
    // `TESLIMAT_RPC_MISSING` ile açık ve teşhis edilebilir hata döner.
    console.error('[teslimat-update] rpc', { id, code: rpcError.code })
    throw new TeslimatUpdateError(mapRpcError(rpcError))
  }

  const result = (data ?? {}) as {
    teslimat_id?: string
    teslimat_no?: string
    updated_at?: string
    replayed?: boolean
  }

  // ── Transaction commit oldu. Ön kayıt üretimi ayrı ve sınırı belgelenmiş adım. ──
  let onKayitStatus: 'skipped' | 'created' | 'failed' = 'skipped'
  if (result.replayed !== true) {
    try {
      const { data: kalemler } = await supabase
        .from('teslimat_kalemleri')
        .select('id, urun_id, aciklama, hareket_tipi, miktar, stoktan_duser_mi, emanet_mi, geri_alinmasi_gerekir_mi, hedef_tarih, faturalanir_mi, birim, birim_fiyat, toplam_tutar, notlar')
        .eq('teslimat_id', id)
        .order('created_at')

      const teslimatRef = { id, teslimat_no: result.teslimat_no ?? '' }
      const onKayitOlustu = await createOnKayitlarForTeslimat(
        teslimatRef,
        input,
        (kalemler ?? []) as PersistedKalem[],
      )
      if (onKayitOlustu) {
        const { error: markerError } = await supabase
          .from('teslimatlar')
          .update({ on_kayit_olusturuldu: true })
          .eq('id', id)
        if (markerError) throw markerError
        onKayitStatus = 'created'
      }
    } catch (error) {
      // Ön kayıt hatası teslimat güncellemesini GERİ ALMAZ — sınır belgelenmiştir.
      console.error('[teslimat-update] on-kayit', { id, error })
      onKayitStatus = 'failed'
    }
  }

  return {
    id,
    teslimat_no: result.teslimat_no ?? '',
    updated_at: result.updated_at ?? null,
    replayed: result.replayed === true,
    onKayitStatus,
    atomic: true as const,
  }
}

/**
 * Stok delta önizlemesi — yazma yapmaz.
 * `updateTeslimat` çağrılmadan önce kullanıcıya "bu kayıt stoku nasıl etkileyecek"
 * bilgisini göstermek ve delta modelini test etmek için kullanılır.
 */
export function previewStokDelta(
  eskiKalemler: ExistingTeslimatKalem[],
  eskiDurum: string,
  yeniKalemler: TeslimatKalemInput[],
  yeniDurum: string,
) {
  return computeStokDelta(
    computeStokEtkisi(eskiKalemler, eskiDurum),
    computeStokEtkisi(yeniKalemler, yeniDurum),
  )
}

export { TESLIMAT_ERROR }

async function countRows(
  supabase: ReturnType<typeof createServiceClient>,
  table: string,
  column: string,
  value: string,
  context: Record<string, unknown>,
) {
  const { count, error } = await supabase
    .from(table)
    .select('id', { count: 'exact', head: true })
    .eq(column, value)

  if (error) {
    logTeslimatDeleteError(`${table} sayısı alınamadı`, error, context)
    throw new TeslimatDeleteError('Teslimata bağlı kayıtlar kontrol edilemedi.', 'DB_ERROR', { cause: error })
  }

  return count ?? 0
}

async function analyzeTeslimatDelete(id: string): Promise<TeslimatDeleteAnalysis> {
  const supabase = createServiceClient()
  const { data: teslimat, error: teslimatError } = await supabase
    .from('teslimatlar')
    .select('id, teslimat_no, durum, on_kayit_olusturuldu')
    .eq('id', id)
    .single()

  if (teslimatError || !teslimat) {
    logTeslimatDeleteError('teslimat kaydı alınamadı', teslimatError, { id })
    throw new TeslimatDeleteError(
      'Teslimat kaydı bulunamadı veya daha önce silinmiş.',
      'NOT_FOUND',
      { cause: teslimatError },
    )
  }

  const context = { id, teslimatNo: teslimat.teslimat_no }
  const { data: kalemler, error: kalemError } = await supabase
    .from('teslimat_kalemleri')
    .select('id, stoktan_duser_mi')
    .eq('teslimat_id', id)

  if (kalemError) {
    logTeslimatDeleteError('teslimat kalemleri alınamadı', kalemError, context)
    throw new TeslimatDeleteError('Teslimata bağlı kalemler kontrol edilemedi.', 'DB_ERROR', { cause: kalemError })
  }

  const onKayitPattern = `%Teslimat: ${teslimat.teslimat_no}%`
  const { count: onKayitlar, error: onKayitError } = await supabase
    .from('on_kayitlar')
    .select('id', { count: 'exact', head: true })
    .ilike('notlar', onKayitPattern)

  if (onKayitError) {
    logTeslimatDeleteError('ön kayıt bağlantıları alınamadı', onKayitError, context)
    throw new TeslimatDeleteError('Teslimata bağlı ön kayıtlar kontrol edilemedi.', 'DB_ERROR', { cause: onKayitError })
  }

  const counts = {
    kalemler: kalemler?.length ?? 0,
    stokEtkiliKalemler: (kalemler ?? []).filter(k => Boolean(k.stoktan_duser_mi)).length,
    durumGecmisi: await countRows(supabase, 'teslimat_durum_gecmisi', 'teslimat_id', id, context),
    emanetTakipleri: await countRows(supabase, 'emanet_takipleri', 'teslimat_id', id, context),
    geriTeslimTakipleri: await countRows(supabase, 'geri_teslim_takipleri', 'teslimat_id', id, context),
    onKayitlar: onKayitlar ?? 0,
  }

  const reasons: string[] = []
  if (teslimat.durum !== 'taslak') reasons.push(`durum ${teslimat.durum}`)
  if (counts.stokEtkiliKalemler > 0) reasons.push('stok etkisi var')
  if (counts.emanetTakipleri > 0) reasons.push('emanet takibi var')
  if (counts.geriTeslimTakipleri > 0) reasons.push('geri teslim takibi var')
  if (teslimat.on_kayit_olusturuldu || counts.onKayitlar > 0) reasons.push('ön kayıt bağlantısı var')

  return {
    teslimat,
    counts,
    physicalSafe: reasons.length === 0,
    reasons,
  }
}

async function physicallyDeleteTeslimat(id: string, analysis: TeslimatDeleteAnalysis) {
  const supabase = createServiceClient()
  const context = { id, teslimatNo: analysis.teslimat.teslimat_no, mode: 'physical' }
  const steps = [
    { table: 'emanet_takipleri', column: 'teslimat_id' },
    { table: 'geri_teslim_takipleri', column: 'teslimat_id' },
    { table: 'teslimat_durum_gecmisi', column: 'teslimat_id' },
    { table: 'teslimat_kalemleri', column: 'teslimat_id' },
    { table: 'teslimatlar', column: 'id' },
  ]

  for (const step of steps) {
    const { error } = await supabase.from(step.table).delete().eq(step.column, id)
    if (error) {
      logTeslimatDeleteError(`${step.table} silinemedi`, error, context)
      throw new TeslimatDeleteError(
        'Teslimat silinirken bağlı kayıtlar temizlenemedi. Gerçek hata server loglarına yazıldı.',
        'DB_ERROR',
        { cause: error, analysis },
      )
    }
  }
}

/**
 * Stok etkisi oluşmuş teslimatın **atomik iptali** — hard delete YERİNE.
 *
 * Eski `softDeleteTeslimat` dört bağımsız yazma yapıyordu (üst kayıt → durum
 * geçmişi → emanet takipleri → geri teslim takipleri). Ortadaki bir hata kaydı
 * yarı iptal edilmiş bırakıyordu ve **stok hiç geri alınmıyordu**: `tamamlandi`
 * durumunda düşülmüş stok, iptal sonrası da düşük kalıyordu.
 *
 * Artık iptal, durum geçişinin ta kendisidir ve tek kanonik yazardan geçer:
 * `teslimat_update_atomic` net delta modeliyle stoku **tam olarak bir kez**
 * geri verir, durum geçmişini yazar ve takip mutabakatını aynı transaction
 * içinde yapar. Aynı iptal ikinci kez istenirse `applyTeslimatDurumGecisi`
 * durum zaten `iptal` olduğu için hiçbir yazma yapmaz (idempotent no-op).
 *
 * DAVRANIŞ FARKI (bilinçli, belgeli): RPC'nin mutabakat kuralı gereği ilerlemesi
 * olmayan emanet/geri teslim satırları `iptal` olarak işaretlenmek yerine
 * SİLİNİR; kısmen kapanmış bir takip varsa iptal `TESLIMAT_TRACKING_IN_PROGRESS`
 * ile kontrollü biçimde reddedilir. Teslimatın kendi audit izi
 * `teslimat_durum_gecmisi` içinde korunur.
 */
async function cancelTeslimatAtomically(
  id: string,
  analysis: TeslimatDeleteAnalysis,
  userId?: string | null,
) {
  try {
    await applyTeslimatDurumGecisi(id, 'iptal', { userId })
  } catch (error) {
    logTeslimatDeleteError('teslimat atomik olarak iptal edilemedi', error, {
      id,
      teslimatNo: analysis.teslimat.teslimat_no,
      mode: 'cancel',
    })
    if (error instanceof TeslimatUpdateError) {
      // Stabil kodlu hata; ham veritabanı mesajı kullanıcıya gösterilmez.
      throw new TeslimatDeleteError(error.message, 'DB_ERROR', { cause: error, analysis })
    }
    throw new TeslimatDeleteError(
      'Teslimat iptal edilemedi. Gerçek hata server loglarına yazıldı.',
      'DB_ERROR',
      { cause: error, analysis },
    )
  }
}

/**
 * Teslimat silme.
 *
 * ── KAPATILAN VERİ KAYBI (denetim P0 / GOREV.md §10) ────────────────────────
 * Eski kodda `mode: 'auto'` — ki `deleteTeslimatAction`in kullandığı tek moddu —
 * `analysis.physicalSafe` sonucuna **hiç bakmadan** doğrudan
 * `physicallyDeleteTeslimat` çağırıyordu. Altındaki `if (!analysis.physicalSafe)`
 * bloğu bu yüzden `auto` için ölü koddu. Sonuç: `tamamlandi` durumundaki, stoku
 * düşülmüş bir teslimat tek tıkla fiziksel olarak siliniyor; kalemler, emanet ve
 * geri teslim takipleri, durum geçmişi yok oluyor ve **düşülen stok asla geri
 * verilmiyordu**.
 *
 * ── YENİ DAVRANIŞ ───────────────────────────────────────────────────────────
 *   * `auto`     : stok/takip/ön kayıt etkisi YOKSA fiziksel siler; VARSA
 *                  atomik iptale döner (stok tam bir kez geri verilir).
 *   * `soft`     : her koşulda atomik iptal.
 *   * `physical` : güvenli değilse `UNSAFE_PHYSICAL_DELETE` ile reddeder;
 *                  veri bozan yol UI/API seviyesinde açık bırakılmaz.
 */
export async function deleteTeslimat(
  id: string,
  options: { mode?: TeslimatDeleteMode; userId?: string | null } = {},
) {
  const mode = options.mode ?? 'auto'
  const analysis = await analyzeTeslimatDelete(id)

  if (mode === 'soft') {
    await cancelTeslimatAtomically(id, analysis, options.userId)
    return { mode: 'soft' as const, analysis }
  }

  if (!analysis.physicalSafe) {
    if (mode === 'physical') {
      throw new TeslimatDeleteError(
        `Bu teslimat işlem görmüş görünüyor (${analysis.reasons.join(', ')}). Fiziksel silme veri ve stok geçmişini yok edeceği için reddedildi.`,
        'UNSAFE_PHYSICAL_DELETE',
        { analysis },
      )
    }

    // `auto`: sessizce veri yok etmek yerine güvenli karşılığa düşülür.
    await cancelTeslimatAtomically(id, analysis, options.userId)
    return { mode: 'soft' as const, analysis }
  }

  await physicallyDeleteTeslimat(id, analysis)
  return { mode: 'physical' as const, analysis }
}

export function normalizeTeslimatInput(raw: unknown): TeslimatInput {
  if (!raw || typeof raw !== 'object') throw new Error('Form verisi geçersiz.')
  const data = raw as Record<string, unknown>
  const kalemler = Array.isArray(data.kalemler) ? data.kalemler : []
  const deleteLineIds = Array.isArray(data.deleteLineIds)
    ? data.deleteLineIds.filter((x): x is string => typeof x === 'string' && x.length > 0)
    : undefined
  return {
    deleteLineIds,
    confirmDeleteAllLines: data.confirmDeleteAllLines === true,
    customer_id: String(data.customer_id ?? ''),
    sube_id: data.sube_id ? String(data.sube_id) : null,
    personel_id: data.personel_id ? String(data.personel_id) : null,
    teslimat_tarihi: data.teslimat_tarihi ? String(data.teslimat_tarihi) : todayISO(),
    hedef_tarih: data.hedef_tarih ? String(data.hedef_tarih) : null,
    durum: data.durum === 'sevkte' || data.durum === 'tamamlandi' ? data.durum : 'taslak',
    on_kayit_secimi: data.on_kayit_secimi === 'olusturulsun' || data.on_kayit_secimi === 'mevcut_kayda_eklensin' ? data.on_kayit_secimi : 'olusturulmasin',
    aciklama: data.aciklama ? String(data.aciklama) : null,
    notlar: data.notlar ? String(data.notlar) : null,
    kalemler: kalemler.map((item: unknown) => {
      const k = item && typeof item === 'object' ? item as Record<string, unknown> : {}
      const hareketTipi = typeof k.hareket_tipi === 'string' && HAREKET_TIPLERI.includes(k.hareket_tipi as HareketTipi)
        ? k.hareket_tipi as HareketTipi
        : 'diger'
      return {
      // Stabil veritabanı kimliği; yoksa yeni kalem (bkz. tasarım belgesi §2.7).
      id: k.id ? String(k.id) : null,
      urun_id: k.urun_id ? String(k.urun_id) : null,
      aciklama: String(k.aciklama ?? ''),
      hareket_yonu: k.hareket_yonu === 'gelen' ? 'gelen' : 'giden',
      hareket_tipi: hareketTipi,
      miktar: Number(k.miktar ?? 1),
      birim: String(k.birim ?? 'adet'),
      birim_fiyat: Number(k.birim_fiyat ?? 0),
      stoktan_duser_mi: Boolean(k.stoktan_duser_mi),
      musteri_envanterine_isler_mi: Boolean(k.musteri_envanterine_isler_mi),
      emanet_mi: Boolean(k.emanet_mi),
      geri_alinmasi_gerekir_mi: Boolean(k.geri_alinmasi_gerekir_mi),
      hedef_tarih: k.hedef_tarih ? String(k.hedef_tarih) : null,
      faturalanir_mi: Boolean(k.faturalanir_mi),
      onceki_kalem_id: k.onceki_kalem_id ? String(k.onceki_kalem_id) : null,
      notlar: k.notlar ? String(k.notlar) : null,
      }
    }),
  }
}
