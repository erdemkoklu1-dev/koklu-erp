-- ════════════════════════════════════════════════════════════════════════
--  GELEN (ALIŞ) FATURA ATOMİK İÇE AKTARMA — ONAY BEKLEYEN TASLAK
-- ════════════════════════════════════════════════════════════════════════
--
-- DURUM: UYGULANMADI. Bu dosya `supabase/migrations/` altında DEĞİLDİR ve
-- otomatik olarak çalıştırılmaz. Görev kuralı gereği production veritabanında
-- migration yapılmadı; uygulanması için kullanıcı onayı gerekir.
--
-- ── NEDEN GEREKLİ ───────────────────────────────────────────────────────────
-- Giden (satış) fatura kaydı `public.invoice_import_atomic` RPC'si üzerinden
-- tek transaction'da yazılıyor (bkz. supabase/migrations/20260804000100).
-- Gelen (alış) fatura kaydı ise `src/app/api/gelen-pdf-save/route.ts` içinde
-- uygulama kodundan, iki ayrı INSERT ile yazılıyor:
--
--     1) invoices       (fatura başlığı)
--     2) invoice_items  (kalemler)
--
-- Araya giren bir hata durumunda rollback, route içindeki
-- `supabase.from('invoices').delete().in('id', createdInvoiceIds)` çağrısıyla
-- **uygulama tarafında** yapılıyor. Bu, gerçek bir transaction değildir:
-- süreç o anda ölürse (Vercel timeout, deploy, OOM) kalemsiz fatura kalır.
--
-- Giden tarafın RPC'si gelen fatura için KULLANILAMAZ: `p_customer` zorunlu ve
-- `invoice_type` sabit 'satis'; gelen faturada karşı taraf müşteri değil
-- tedarikçidir ve `customers` tablosuna kayıt açılmamalıdır.
--
-- ── NE YAPAR ────────────────────────────────────────────────────────────────
-- Fatura başlığını ve kalemlerini tek transaction'da yazar. Tedarikçi kaydı
-- OLUŞTURMAZ (gelen faturada tedarikçi `invoices.supplier_name` / `supplier_tax_no`
-- alanlarında taşınıyor; `tedarikciler` tablosu manuel yönetiliyor).
--
-- Doğrulamalar uygulama tarafındaki `validateSaveRow` ile aynı kümedir:
-- fatura no, tarih, tutar, en az bir geçerli kalem ve şube zorunludur.
--
-- ── UYGULAMA ADIMI ──────────────────────────────────────────────────────────
-- 1. Bu dosyayı `supabase/migrations/<timestamp>_incoming_invoice_import_atomic.sql`
--    olarak taşıyın.
-- 2. `npm run db:types:drift` ile drift kontrolü yapın.
-- 3. `src/app/api/gelen-pdf-save/route.ts` içindeki iki INSERT'i
--    `supabase.rpc('incoming_invoice_import_atomic', …)` ile değiştirin.
-- 4. Staging'de doğrulayın; production'a ancak ondan sonra alın.
-- ════════════════════════════════════════════════════════════════════════

create or replace function public.incoming_invoice_import_atomic(
  p_firma_id uuid,
  p_invoice jsonb,
  p_items jsonb default '[]'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_invoice_no    text := nullif(trim(p_invoice->>'invoice_number'), '');
  v_invoice_date  date := nullif(p_invoice->>'invoice_date', '')::date;
  v_total         numeric := nullif(p_invoice->>'total_amount', '')::numeric;
  v_branch_id     uuid := nullif(p_invoice->>'sube_id', '')::uuid;
  v_invoice_id    uuid;
begin
  if p_invoice is null or jsonb_typeof(p_invoice) <> 'object'
     or p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception using errcode = '22023', message = 'Fatura ve kalem verisi geçersiz.';
  end if;

  -- Sunucu tarafı doğrulama: uygulamadaki `validateSaveRow` ile aynı küme.
  if v_invoice_no is null then
    raise exception using errcode = '22023', message = 'Fatura numarası zorunludur.';
  end if;
  if v_invoice_date is null then
    raise exception using errcode = '22023', message = 'Fatura tarihi zorunludur.';
  end if;
  if v_total is null or v_total <= 0 then
    raise exception using errcode = '22023', message = 'Ödenecek tutar zorunludur.';
  end if;
  if v_branch_id is null then
    raise exception using errcode = '22023', message = 'Şube seçimi zorunludur.';
  end if;
  if jsonb_array_length(p_items) = 0 then
    raise exception using errcode = '22023', message = 'Faturada en az bir geçerli kalem bulunmalıdır.';
  end if;
  if exists (
    select 1
      from jsonb_to_recordset(p_items) as x(description text, quantity numeric)
     where nullif(trim(x.description), '') is null or x.quantity is null or x.quantity <= 0
  ) then
    raise exception using errcode = '22023', message = 'Fatura kalemi açıklaması ve pozitif miktarı zorunludur.';
  end if;

  -- Şube gerçekten bu firmaya mı ait? (tenant sızıntısı koruması)
  if not exists (
    select 1 from public.subeler where id = v_branch_id and firma_id = p_firma_id
  ) then
    raise exception using errcode = '42501', message = 'Şube bu firmaya ait değil.';
  end if;

  -- Duplicate: aynı firma + alış + normalize fatura numarası.
  if exists (
    select 1
      from public.invoices
     where firma_id = p_firma_id
       and invoice_type = 'alis'
       and upper(regexp_replace(invoice_number, '[[:space:]]+', '', 'g'))
           = upper(regexp_replace(v_invoice_no, '[[:space:]]+', '', 'g'))
  ) then
    return jsonb_build_object('status', 'atilandi', 'invoice_id', null);
  end if;

  insert into public.invoices (
    invoice_number, invoice_type, supplier_name, supplier_tax_no,
    tedarikci_adres, tedarikci_il, invoice_date, due_date,
    subtotal, kdv_rate, kdv_amount, stopaj_rate, stopaj_amount,
    total_amount, paid_amount, status, description, notes,
    sube_id, firma_id
  )
  values (
    v_invoice_no,
    'alis',
    nullif(trim(p_invoice->>'supplier_name'), ''),
    nullif(trim(p_invoice->>'supplier_tax_no'), ''),
    nullif(trim(p_invoice->>'tedarikci_adres'), ''),
    nullif(trim(p_invoice->>'tedarikci_il'), ''),
    v_invoice_date,
    nullif(p_invoice->>'due_date', '')::date,
    coalesce(nullif(p_invoice->>'subtotal', '')::numeric, 0),
    coalesce(nullif(p_invoice->>'kdv_rate', '')::numeric, 20),
    coalesce(nullif(p_invoice->>'kdv_amount', '')::numeric, 0),
    0,
    0,
    v_total,
    0,
    'kesildi',
    nullif(trim(p_invoice->>'description'), ''),
    nullif(trim(p_invoice->>'notes'), ''),
    v_branch_id,
    p_firma_id
  )
  returning id into v_invoice_id;

  insert into public.invoice_items (
    invoice_id, line_order, description, quantity, unit,
    unit_price, discount_rate, discount_amount, kdv_rate, notes, firma_id
  )
  select
    v_invoice_id,
    coalesce(x.line_order, row_number() over ()),
    x.description,
    x.quantity,
    coalesce(nullif(trim(x.unit), ''), 'adet'),
    coalesce(x.unit_price, 0),
    coalesce(x.discount_rate, 0),
    coalesce(x.discount_amount, 0),
    coalesce(x.kdv_rate, 20),
    null,
    p_firma_id
  from jsonb_to_recordset(p_items) as x(
    line_order int,
    description text,
    quantity numeric,
    unit text,
    unit_price numeric,
    discount_rate numeric,
    discount_amount numeric,
    kdv_rate numeric
  );

  return jsonb_build_object('status', 'eklendi', 'invoice_id', v_invoice_id);
end;
$$;

-- Giden karşılığıyla aynı kısıt: yalnız service role çağırabilir.
revoke all on function public.incoming_invoice_import_atomic(uuid, jsonb, jsonb) from public;
revoke all on function public.incoming_invoice_import_atomic(uuid, jsonb, jsonb) from anon;
revoke all on function public.incoming_invoice_import_atomic(uuid, jsonb, jsonb) from authenticated;
grant execute on function public.incoming_invoice_import_atomic(uuid, jsonb, jsonb) to service_role;
