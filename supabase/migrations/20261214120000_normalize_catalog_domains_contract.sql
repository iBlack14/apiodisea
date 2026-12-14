-- Normaliza los valores que alimentan los DTOs públicos del catálogo, servicios y dominios.
-- Mantiene un único ciclo de facturación canónico en billing_cycles[0].

update public.products
set
  name = coalesce(nullif(btrim(name), ''), 'Producto'),
  description = coalesce(description, ''),
  category = case when upper(coalesce(category, '')) = 'HOSTING' then 'SHARED_HOSTING' else coalesce(nullif(btrim(category), ''), 'GENERAL') end,
  price = coalesce(price, 0),
  currency = coalesce(nullif(btrim(currency), ''), 'PEN'),
  billing_cycles = jsonb_build_array(
    case upper(coalesce(nullif(metadata->>'billingCycle', ''), billing_cycles->>0, 'MONTHLY'))
      when 'YEARLY' then 'ANNUAL'
      when 'ANNUALLY' then 'ANNUAL'
      when 'ANNUAL' then 'ANNUAL'
      when 'QUARTERLY' then 'QUARTERLY'
      else 'MONTHLY'
    end
  ),
  metadata = jsonb_set(
    coalesce(metadata, '{}'::jsonb),
    '{billingCycle}',
    to_jsonb(case upper(coalesce(nullif(metadata->>'billingCycle', ''), billing_cycles->>0, 'MONTHLY'))
      when 'YEARLY' then 'ANNUAL'
      when 'ANNUALLY' then 'ANNUAL'
      when 'ANNUAL' then 'ANNUAL'
      when 'QUARTERLY' then 'QUARTERLY'
      else 'MONTHLY'
    end),
    true
  ),
  updated_at = now();

update public.services
set
  name = coalesce(nullif(btrim(name), ''), 'Servicio'),
  billing_cycle = case upper(coalesce(nullif(btrim(billing_cycle), ''), 'MONTHLY'))
    when 'YEARLY' then 'ANNUAL'
    when 'ANNUALLY' then 'ANNUAL'
    when 'ANNUAL' then 'ANNUAL'
    when 'QUARTERLY' then 'QUARTERLY'
    else 'MONTHLY'
  end,
  updated_at = now();

update public.domains
set domain_name = coalesce(nullif(btrim(domain_name), ''), 'unknown-' || id::text);

alter table public.products
  drop constraint if exists products_billing_cycles_nonempty;
alter table public.products
  add constraint products_billing_cycles_nonempty
  check (jsonb_typeof(billing_cycles) = 'array' and jsonb_array_length(billing_cycles) > 0);

