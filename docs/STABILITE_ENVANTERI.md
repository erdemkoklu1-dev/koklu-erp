# Fatura Import Stabilite Envanteri

> Faz 0 durum tespiti — kod değişikliği yapılmadan toplanmıştır.
> Kaynak: `GOREV.md` (Fatura Import Kalıcı Çözüm + Genel Stabilite, P0).
> Tarih: 2026-12-19. Baz commit: `61d9a64`.

## 1. Repo durumu

| Konu | Durum |
| --- | --- |
| Aktif branch (tespit anı) | `fix/aggregate-data-loss-and-invoice-parse` |
| Upstream | `origin/fix/aggregate-data-loss-and-invoice-parse`, **9 commit ahead (push edilmemiş)** |
| `main` | `66b2144`, `origin/main`'in **2 commit gerisinde** |
| Çalışma ağacı | `GOREV.md`, `.claude/settings.local.json` değişik; `GOREV_onceki_TSE.md`, `.next-stale-20260805-kg-fix/`, `supabase/.temp/` untracked |
| Yeni branch | `fix/fatura-import-stabilite` (bu görev için `61d9a64` üzerinden açıldı) |

Push edilmemiş 9 commit: `61d9a64`, `c92544e`, `9a69d4b`, `ad7243b`, `66b2144`,
`af1df65`, `a7d5c83`, `7fb6ebf`, `1716009`.

### `C:\Projects\koklu-erp-main-hotfix` bulgusu

Ayrı bir clone **değil** — aynı deponun **git worktree**'si:

```
gitdir: C:/Projects/koklu-erp/.git/worktrees/koklu-erp-main-hotfix
```

- Branch: `main`, HEAD `66b2144`, çalışma ağacı **temiz**.
- `git log` çıktısı ana repodaki `main` ile birebir aynı; **ana repoda olmayan tek bir
  commit veya değişiklik içermiyor**.
- Sonuç: birleştirilecek bir şey yok. (Görev gereği otomatik birleştirme yapılmadı.)

İkinci bir worktree daha var: `.claude/worktrees/fatura-kdv-adres-fix`
(branch `worktree-fatura-kdv-adres-fix`, `272fba4`). `git log HEAD..worktree-fatura-kdv-adres-fix`
**boş** → içindeki tüm commit'ler zaten HEAD'de. Git bu worktree'yi `prunable`
işaretlemiş (dizin mevcut değil).

## 2. Kalite kapıları — başlangıç durumu

| Kapı | Komut | Sonuç |
| --- | --- | --- |
| Typecheck | `npm run typecheck` | **PASS** (0 hata) |
| Lint | `npm run lint` | **FAIL** — 519 problem (440 error, 79 warning) |
| Test | `npm test` | **PASS** — 375 test / 79 suite, 0 fail |
| Build | `npm run build` | **PASS** (exit 0) |
| DB tip drift | `npm run db:types:drift` | **PASS** — drift yok (72 tablo, 9 enum) |
| DB tip check | `npm run db:types:check` | **BLOKE (bilinçli)** — 4 tablonun CREATE TABLE migration'ı yok |

Lint hatalarının ezici çoğunluğu `@typescript-eslint/no-explicit-any` ve
`react-hooks/set-state-in-effect`; fatura import hattına özgü değil, repo geneline
yayılmış mevcut borç. Bu görevde dokunulan dosyalarda lint temiz tutulacak, genel
borç Faz 4'te "açık iş" olarak raporlanacak.

`db:types:check` bloke nedeni: `customers`, `devices`, `service_forms`,
`service_form_items` tablolarının CREATE TABLE migration'ı repoda yok; script
kolonları tahmin etmeyi reddediyor. Kapatma yolu staging Gate 0 veya eksik
migration'ların eklenmesi — ikisi de prod DB'ye dokunmayı gerektirdiği için bu
görevin kapsamı dışında.

Ek drift uyarıları (Faz 4 girdisi):
- Dinamik tenant migration listelerinde geçen ama repoda karşılığı olmayan **12 tablo**:
  `backup_history`, `calisanlar`, `gelir_gider_hareketleri`, `hammadde_stok_girisler`,
  `hatirlatmalar`, `maas_hareketleri`, `musteri_cari_belgeler`, `on_kayit_kalemler`,
  `proforma_kalemleri`, `sabit_giderler`, `urun_stok_hareketleri`, `vergi_takvimleri`.
  Bu adlara `firma_id` **sessizce eklenmemiş**.

## 3. `GOREV_onceki_TSE.md` PASS koşulları — şu anki durum

TSE görevinin kesin PASS koşulu "15/15 fatura ve 89/89 kalem **alan bazında**
semantik oracle testini geçiyor" idi. **Bu test repoda yok.**

Kanıt (grep):

```
$ grep -rn "private-fixtures" --include=*.ts --include=*.mjs . --exclude-dir=node_modules
./scripts/verify-private-july-archive.ts:31: ... 'tests/private-fixtures/GidenArşivTemmuz.zip'
```

- Private corpus'a dokunan **tek** dosya `scripts/verify-private-july-archive.ts` ve o da
  **giden** arşivi (`GidenArşivTemmuz.zip`) hedefliyor.
- Gelen corpus `tests/private-fixtures/gelen-faturalar-2026-07-ilk15gun.zip` mevcut
  (2,2 MB) ama **hiçbir test veya script onu okumuyor**.
- `npm test` içindeki 375 testin hiçbiri gerçek gelen fatura corpus'unu çalıştırmıyor;
  TSE faturalarına dair assertion'lar `tests/incoming-invoice-reliability.test.ts` ve
  `tests/product-capacity-normalization.test.ts` içindeki sentetik/fixture tabanlı
  örneklerle sınırlı.

**Sonuç: TSE görevinin PASS koşulu şu anda doğrulanabilir değil.** 375 test geçiyor
olması 15/15 fatura + 89/89 kalem semantik doğruluğunu kanıtlamıyor. Alan bazlı
oracle Faz 3'te yazılacak ve gerçek sonuç orada raporlanacak.

## 4. Fatura parse / save route envanteri

Her satırın "çağıran" sütunu grep ile doğrulandı
(`grep -rn "api/<route>" src tests scripts`).

| Route | Çağıran | Durum |
| --- | --- | --- |
| `POST /api/v1/invoices/parse` | `cari-hesap/fatura-import/page.tsx:604` (giden), `cari-hesap/faturalar/new/page.tsx:344`, `tests/api-envelope.test.ts` | **Kanonik parse endpoint'i** |
| `POST /api/gelen-pdf-parse` | `cari-hesap/fatura-import/page.tsx:1778,1803` (gelen) | Canlı; `parseInvoiceBatch` üzerinden kanonik hatta delege ediyor, yanıt şekli legacy (`{ invoices }`) |
| `POST /api/pdf-fatura-parse` | `invoice-import/page.tsx:186` | Canlı; aynı şekilde kanonik hatta delege ediyor |
| `POST /api/parse-invoice` | `invoice-import/page.tsx:223` | Canlı (müşteri içe aktarma akışı) |
| `POST /api/parse-fatura` | **Yalnız test** (`tests/invoice-parse-route.test.ts:32`) | Üretim çağıranı yok; kanonik hatta delege eden adaptör |
| `POST /api/gelen-pdf-save` | `cari-hesap/fatura-import/page.tsx:2091` | Canlı; **atomic-service kullanmıyor**, kendi manuel rollback'i var |
| `POST /api/pdf-fatura-save` | `cari-hesap/fatura-import/page.tsx:753` | Canlı; `lib/invoice-import/atomic-service.ts` kullanıyor |
| `GET /api/gelen-supplier-match-source` | `cari-hesap/fatura-import/page.tsx:1820` | Canlı |
| `POST /api/check-duplicate-invoice` | `cari-hesap/faturalar/new/page.tsx:293` | Canlı |
| `/api/invoices`, `/api/invoices/[id]` | fatura CRUD | Canlı (import hattı dışı) |
| `POST /api/efatura-import` | **yok** | **ÖLÜ** — grep hiçbir çağıran bulamadı |
| `POST /api/gelen-fatura-import` | **yok** | **ÖLÜ** — grep hiçbir çağıran bulamadı |
| `POST /api/pdf-debug` | **yok** | **ÖLÜ** (bilinçli debug endpoint'i; Faz 1'de ham metin incelemesi için gerekli) |

Ölü route kanıtı:

```
$ grep -rn "api/efatura-import"      src tests scripts   → (boş)
$ grep -rn "api/gelen-fatura-import" src tests scripts   → (boş)
$ grep -rn "api/pdf-debug"           src tests scripts   → (boş)
```

`efatura-import` ve `gelen-fatura-import`, Excel/CSV satır listesinden fatura üreten
eski akışlar (`alici_adi` + `tutar` + `senaryo` → KDV'yi %20 varsayıp hesaplıyor).
Kalem taşımıyorlar ve hiçbir UI'dan tetiklenmiyorlar.

## 5. Parser kütüphane envanteri

| Dosya | Boyut | Rol | Tüketenler |
| --- | --- | --- | --- |
| `lib/parsePdfBuffer.ts` | 1862 satır | **Legacy** PDF metin parser'ı; hâlâ hattın altında | `gelen-pdf-parse`, `pdf-fatura-parse`, `pdf-debug`, `invoice-parse/{pdf-adapter,legacy-adapter,server-batch,incoming-layout-lines,preview-to-form}`, 2 test, `verify-private-july-archive.ts` |
| `lib/invoice-ai-parser.ts` | — | AI boşluk doldurucu + `detectBranch` | `gelen-pdf-parse`, `pdf-fatura-parse`, `fatura-import/page.tsx` (`detectBranch`) |
| `lib/gelen-fatura-parser-v2/*` | 6 dosya | Gelen fatura yardımcıları (tarih, para, ürün normalizasyonu, satıcı sınıflandırma, kalite) | `parsePdfBuffer`, `gelen-pdf-save`, `fatura-import/page.tsx`, 2 test |
| `lib/invoice-parse/*` | 14 dosya | **Yeni kanonik hat** (`pipeline.ts` = UBL-XML → PDF metin → kontrollü hata) | `v1/invoices/parse`, `parse-fatura`, `gelen-pdf-parse`, `pdf-fatura-parse`, `faturalar/new`, 5 test |
| `lib/invoice-import/atomic-service.ts` | — | Atomik kayıt servisi | **yalnız** `pdf-fatura-save` + 1 test |
| `lib/invoice-import/customer-payload.ts` | — | Müşteri payload'ı | `pdf-fatura-save` |
| `lib/gelen-fatura-supplier-matching.ts` | — | Tedarikçi eşleştirme | `fatura-import/page.tsx`, `gelen-pdf-save`, `gelen-supplier-match-source` |

`src/lib/invoice-parse/` ve `src/lib/invoice-import/` altındaki **hiçbir dosya ölü değil**;
her biri en az bir route, sayfa veya testten erişilebilir.

## 6. İki import UI'ı — hangisi canlı?

**İkisi de canlı ve farklı işler yapıyor.** Görev dosyasındaki "biri ölüyse kaldır"
varsayımı doğrulanmadı:

| Sayfa | Satır | Menü girişi | İş |
| --- | --- | --- | --- |
| `app/(dashboard)/cari-hesap/fatura-import/page.tsx` | 2889 | `Sidebar.tsx:53` → "Fatura Yükle" (`invoice_import`), ayrıca `CariHesapTabs.tsx:20` ve `gelen-faturalar/page.tsx:153` | Giden + gelen fatura import'u, **aynı dosyada iki ayrı kopya mantık** |
| `app/(dashboard)/invoice-import/page.tsx` | 814 | `Sidebar.tsx:52` → "Müşteri İçe Aktar" (`customer_import`), ayrıca `customers/page.tsx:150` | Faturadan **müşteri** içe aktarma; `pdf-fatura-parse` + `parse-invoice` kullanıyor |

Yani ölü bir UI yok; gerçek sorun `fatura-import/page.tsx`'in tek dosyada 2889 satır
olması ve giden/gelen durum mantığının **iki ayrı kopya** halinde yaşaması.

## 7. Faz 1 kök neden doğrulaması (kod kanıtı)

`app/(dashboard)/cari-hesap/fatura-import/page.tsx` üzerinde doğrulandı:

1. **Gerçek hata eziliyor** — satır 2016-2024: satır zaten `parseStatus:'critical_error'`
   iken şube bulunamazsa `message` şube metniyle üzerine yazılıyor; `hata` alanına
   yalnız şube mesajı düşüyor. Tarih/kalem eksikliği kullanıcıya hiç görünmüyor.
2. **Şube seçimi critical_error satırını güncellemiyor** — `applyGlobalSube` (2134) ve
   satır içi şube select'i (2593) `parseStatus === 'critical_error'` ise yalnız `sube_id`
   yazıp çıkıyor.
3. **Hata satırında kontrol render edilmiyor** — kategori select'i `!isHata && !isDup`
   (2561), şube select'i `!isDup && !isHata` (2585) koşuluyla gizleniyor; ekranda "—".
4. **Düzenle modalı kurtaramıyor (kalıcı kilit)** — modal kaydı (2411) `hasRequired`
   sağlansa bile `applyIncomingCategory` çağırıyor; o fonksiyon (1534-1536)
   `parseStatus === 'critical_error'` ise **erken dönüyor**. Modal ayrıca tarih ve şube
   eksikliğini hiç kontrol etmiyor (`hasRequired` = ad + fatura no + tutar + kalem).
5. **Sayaç kartları tutarsız** — "Tedarikçi Mevcut" (2237) `supplierMatchStatus`'a
   bakıyor, `importStatus`'a değil; engelli satır da sayılıyor. Bir satır hem
   "eklenecek" hem "parse hatası" sayılabiliyor.
6. **Şube yanlış kaynaktan** — 2012: `inv.tedarikci_il` → `detectBranch`. Gelen faturada
   bu **tedarikçinin** ili; Köklü'nün hangi biriminin aldığı değil.
7. **Giden tarafta aynı hata sınıfı** — `applyGlobalSube` (799-802) yalnız `sube_id`
   yazıyor, `rowStatus`'u hiç güncellemiyor → "Şube seçiniz" hatası şube seçilse bile
   kalıcı. `saveEdit` (826) tarih ve şube eksikliğini kontrol etmiyor.
8. **Sunucu doğrulaması eksik** — `api/gelen-pdf-save/route.ts` tarih, tutar ve fatura
   no için **hiçbir kontrol yapmıyor**; fatura no yoksa dosya adından üretiyor
   (`PDF-<dosyaadı>`). `invoice_items` insert hatası yutuluyor (yalnız `console.error`).

## 8. Açık işler (Faz 4 girdisi)

| # | Konu | Önem |
| --- | --- | --- |
| A1 | Repo geneli 440 lint error (çoğu `no-explicit-any`) | orta |
| A2 | `db:types:check` bloke — 4 tablonun CREATE TABLE migration'ı yok | yüksek |
| A3 | Tenant migration'da sessizce atlanan 12 tablo adı (`firma_id` yok) | yüksek |
| A4 | `gelen-pdf-save` atomic-service kullanmıyor, kendi rollback'i var | yüksek |
| A5 | `gelen-pdf-save` içinde `invoice_items` insert hatası yutuluyor | yüksek |
| A6 | Gelen corpus (`gelen-faturalar-2026-07-ilk15gun.zip`) hiçbir testte kullanılmıyor | yüksek |
| A7 | Ölü route'lar: `efatura-import`, `gelen-fatura-import` | düşük |
| A8 | `fatura-import/page.tsx` 2889 satır, giden/gelen mantığı iki kopya | orta |

---

# Faz 4 — Genel Stabilite Taraması

> Tarih: 2026-12-20. Tarama Faz 3 sonrası (`ba2e091`) commit üzerinde yapıldı.

## 9. Kalite kapıları (Faz 4.1)

| Kapı | Sonuç | Not |
| --- | --- | --- |
| `npm run typecheck` | **PASS** (0 hata) | |
| `npm test` | **PASS** — 475 test / 106 suite | Faz 0'da 375 idi; +100 test eklendi |
| `npm run build` | **PASS** | bkz. §13 A12 disk notu |
| `npm run db:types:drift` | **PASS** — drift yok (72 tablo, 9 enum) | |
| `npm run corpus:gelen` | **PASS** — 15/15 fatura, 89/89 kalem, oracle 2/2, 0 alan hatası | private fixture gerekir |
| `npm run corpus:giden` | **PASS** — 20/20 fatura, 0 hata | private fixture gerekir |
| `npm run lint` | **FAIL** — 421 error / 73 warning | §13 açık iş A1 |
| `npm run db:types:check` | **BLOKE (bilinçli)** | §13 açık iş A2 |

Lint, Faz 0'daki 440 error'dan 421'e indi. Fark, bu görevde dokunulan dosyalardaki
temizlikten geliyor; **dokunulan hiçbir dosyada lint hatası bırakılmadı**:

```
$ npx eslint "src/app/(dashboard)/cari-hesap/fatura-import" src/lib/invoice-import \
             src/lib/invoice-parse src/lib/gelen-fatura-parser-v2 scripts tests
→ 0 sorun
```

## 10. Supabase şema uyumu (Faz 4.2)

### Tablo adları

- Kodda `.from()` ile kullanılan **69 tablo** generated tiplerle karşılaştırıldı.
  Yalnız ikisi tip yüzeyinde yok: `device_types` (gerçek kullanım,
  `devices/new/page.tsx:101`) ve `service_form_photos` (yalnızca yorum satırında,
  `service-forms/[id]/delete-action.ts:29`). İkisi de A2'nin kapsamında.
- **`faturalar` / `gelen_faturalar` tutarsızlığı YOK**: kodda bu adlarla hiçbir
  sorgu yapılmıyor, her yerde `invoices` + `invoice_type` filtresi kullanılıyor.
  `lib/backup/config.ts` içindeki `faturalar`/`gelen_faturalar` adları **export
  anahtarıdır**, tablo adı değil:
  `{ key: 'faturalar', table: 'invoices', filters: [{ column: 'invoice_type', value: 'satis' }] }`.
- **`payments` / `odemeler` tutarsızlığı YOK**: 9 çağrı yerinin tamamı `payments`.

### Olmayan kolona `.order()` / `.eq()`

Tarama 73 bulgu üretti; **hepsi** `customers`, `devices`, `service_forms`,
`service_form_items` tablolarında. Bu dört tablonun generated tipi EKSİK
(CREATE TABLE migration'ı repoda yok — A2), bu yüzden bulgular gerçek hata
değil, **doğrulanamazlık**tır. Tipi tam olan 68 tablodan **hiçbirinde** olmayan
kolona `order`/`eq` yok.

### RLS DELETE kapsaması

RLS açık 64 tablonun 48'inde DELETE'i kapsayan politika var (`FOR ALL` veya
`FOR DELETE`; `FOR` yazmayan politika PostgreSQL'de `FOR ALL` sayılır).
Kapsaması olmayan **17 tablo**:

`aggregate_idempotency`, `backup_jobs`, `backup_logs`, `backup_restores`,
`backup_settings`, `firmalar`, `giris_kayitlari`, `invoice_brokers`,
`kullanici_profiller`, `kullanici_rolleri`, `kullanici_sube_yetkileri`,
`modul_izinleri`, `rol_yetkileri`, `roller`, `service_form_items`,
`tenant_remediation_findings`, `teslimat_takip_kapatma`

Bunlardan uygulamanın gerçekten DELETE ettiği **yalnız ikisi** var:
`kullanici_rolleri` ve `kullanici_sube_yetkileri` (`api/yonetim/users*`). Her iki
route da `createServiceClient()` kullanıyor; **service role RLS'i baypas eder**,
dolayısıyla işlevsel bir kırılma yok. Kalanlar append-only denetim/yedek
tabloları. Bu bir derinlemesine-savunma eksiği olarak A9'a yazıldı; politika
eklemek prod migration gerektirdiği için bu görevde yapılmadı.

## 11. Sessiz yutulan Supabase hataları (Faz 4.3)

Tarama, yazma işlemlerinde (`insert`/`update`/`upsert`/`delete`) **96 bulgu**
üretti (90 "error hiç alınmıyor", 6 "alınıp kontrol edilmiyor").
Yüksek önemli olanlar **düzeltildi**:

| Dosya | Sorun | Etki | Durum |
| --- | --- | --- | --- |
| `api/yonetim/users/route.ts` | Rol ve şube yetkisi insert hatası yutuluyordu | Kullanıcı oluşuyor, API 200 dönüyor, fakat **rolsüz/yetkisiz** kalıyordu | düzeltildi (hata → auth + profil geri alınır) |
| `api/yonetim/users/[id]/route.ts` | Rol/şube sil+ekle akışında hiçbir hata kontrol edilmiyordu | Güncelleme sonrası kullanıcı rolsüz kalabiliyor, API yine `{ ok: true }` dönüyordu | düzeltildi |
| `api/yonetim/role-permissions/route.ts` | `rol_yetkileri` upsert hatası yutuluyordu | İzinler iki tabloda tutuluyor; ikincisi eski kalıp ekran "kaydedildi" diyordu | düzeltildi |
| `api/fabrika/uretim-emirleri/[id]/durum/route.ts` | Hammadde düşümü, üretim hareketi ve depo hareketi hatalarının hiçbiri kontrol edilmiyordu | Üretim "tamamlandı" işaretleniyor ama **stok düşmemiş** olabiliyordu | düzeltildi |
| `api/fabrika/urun-stok/route.ts` | `depo_hareketleri` insert hatası yutuluyordu | Stok güncelleniyor, hareket geçmişi yazılmıyordu → envanter ile geçmiş ayrışıyordu | düzeltildi |
| `lib/teslimatlar.ts` (3 yer) | `on_kayit_olusturuldu` işaret güncellemesi hatası yutuluyordu | İşaret yazılmazsa aynı teslimat ikinci kez aktarılıp **mükerrer ön kayıt** oluşuyordu | düzeltildi |
| `lib/teslimatlar.ts` | `teslimat_durum_gecmisi` insert hatası yutuluyordu | Durum geçmişi sessizce kayboluyordu | düzeltildi |
| `api/gelen-pdf-save` | `invoice_items` insert hatası yalnız loglanıyordu | **Kalemsiz fatura** kaydediliyordu | Faz 1'de düzeltildi (throw → rollback) |
| `api/gelen-pdf-save`, `api/pdf-fatura-save` | Rollback hatası görünmezdi | Geri alma başarısız olursa yarım kayıtlar izsiz kalıyordu | düzeltildi (açık `ROLLBACK BAŞARISIZ` logu) |

Kalan ~85 bulgu düşük/orta önemde (denetim logu insert'leri:
`giris_kayitlari`, `hatirlatma_kayitlari`; `tenant-create` kurulum akışı).
A10'a yazıldı.

## 12. Bilinen açık işlerin güncel durumu (Faz 4.4)

| Konu | Durum | Kanıt |
| --- | --- | --- |
| Anasayfa KPI kartları | **doğrulandı** | `(dashboard)/dashboard/page.tsx` — müşteri, yeni müşteri, servis formu, bekleyen servis, teslimat, müşteri talebi, planlı iş, teknik rapor ve cihaz sayaçlarının tamamı gerçek sorgu; hepsi `applyTenantScope` + `applyBranchScope` ile kapsamlanmış. Sabit/placeholder değer yok. |
| Gelir/Gider sayfasının faturalara bağlı olmaması | **doğrulandı — bağlı** | `cari-hesap/gelir-gider/page.tsx` 7 ayrı `from('invoices')` sorgusu + `fixed_expenses`. |
| Giriş kayıtları temizleme cron'u | **doğrulandı** | `api/cron/cleanup-logs` 15 günden eski `giris_kayitlari` kayıtlarını siliyor; `vercel.json` içinde `0 3 * * *` tanımlı; GET `CRON_SECRET` ile, POST admin oturumu ile korunuyor; silme hatası kontrol ediliyor. |
| Yedekleme (`service_form_items`) | **doğrulandı** | `lib/backup/config.ts` export tablosu, `backup/dry-run/route.ts` RESTORABLE_TABLES, `backup/restore-service-forms/route.ts` parent-missing / duplicate ayrımıyla geri yükleme. |

## 13. Açık iş listesi (güncel)

| # | Konu | Önem | Durum |
| --- | --- | --- | --- |
| A1 | Repo geneli 421 lint error — 371'i `@typescript-eslint/no-explicit-any` | orta | **açık**. Dokunulan dosyalarda 0. Kapatma: modül modül `any` daraltması; tek seferde yapılacak iş değil. |
| A2 | `db:types:check` bloke — `customers`, `devices`, `service_forms`, `service_form_items` CREATE TABLE migration'ı yok | yüksek | **açık**. §10'daki 73 "olmayan kolon" bulgusunun tamamı bunun sonucu. Kapatma: eksik migration'ları ekleyin veya staging Gate 0'dan schema-only tanım alın. |
| A3 | Tenant migration'da sessizce atlanan 12 tablo adı (`firma_id` eklenmemiş) | yüksek | **açık**. `npm run db:types:drift` uyarısı. |
| A4 | `gelen-pdf-save` atomik RPC kullanmıyor | yüksek | **taslak hazır** — `db/incoming_invoice_import_atomic_draft.sql`, onay bekliyor. Uygulama tarafı rollback'i artık görünür hata basıyor. |
| A5 | `gelen-pdf-save` `invoice_items` hatasını yutuyor | yüksek | **düzeltildi** (Faz 1) |
| A6 | Gelen corpus hiçbir testte kullanılmıyor | yüksek | **düzeltildi** (Faz 3 — `tests/private-corpus.test.ts`, `npm run corpus:gelen`) |
| A7 | Ölü route'lar | düşük | **düzeltildi** (Faz 2 — 4 route silindi, `pdf-debug` production'da 404) |
| A8 | `fatura-import/page.tsx` 2889 satır, mantık iki kopya | orta | **düzeltildi** (Faz 2 — 64 satır + 9 modül, tek `computeRowState`) |
| A9 | 17 tabloda RLS DELETE politikası yok | orta | **açık**. İşlevsel kırılma yok (service role baypas ediyor); derinlemesine savunma eksiği. Prod migration gerektiriyor. |
| A10 | ~85 düşük/orta önemli sessiz Supabase hatası (denetim logları, `tenant-create`) | orta | **açık**. Yüksek önemliler §11'de düzeltildi. |
| A11 | `react-hooks/purity` 13, `set-state-in-effect` 14, `exhaustive-deps` 25 uyarısı | orta | **açık**. Dokunulan dosyalardakiler düzeltildi; `VergiClient.tsx` içindeki koşullu `useState` (`rules-of-hooks` ihlali) **düzeltildi** — mod değişiminde React "Rendered fewer hooks than expected" ile patlayabilirdi. |
| A12 | **Geliştirme makinesinde disk dolu** (`C:` %100) | yüksek | **açık — kullanıcı eylemi gerekir**. Tarama sırasında `sort: No space left on device` alındı; `.next` (201 MB) silinerek yer açıldı. Proje dizini dışında temizlik gerekiyor. |
