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
