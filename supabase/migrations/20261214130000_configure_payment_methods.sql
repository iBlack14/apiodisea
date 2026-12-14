-- Datos de cobro confirmados por el propietario de OdiseaCloud.

insert into public.payment_methods (
  code,
  display_name,
  account_holder,
  destination_number,
  bank_name,
  cci,
  instructions,
  manual_verification,
  enabled
)
values
  ('YAPE', 'Yape', 'Alonso Yoset Huancas Cruz', '953576234', null, null, '', true, true),
  ('PLIN', 'Plin', 'Alonso Yoset Huancas Cruz', '953576234', null, null, '', true, true)
on conflict (code) do update set
  display_name = excluded.display_name,
  account_holder = excluded.account_holder,
  destination_number = excluded.destination_number,
  bank_name = excluded.bank_name,
  cci = excluded.cci,
  instructions = excluded.instructions,
  manual_verification = excluded.manual_verification,
  enabled = excluded.enabled,
  updated_at = now();

-- No publicar transferencia bancaria hasta contar con banco, cuenta y CCI.
update public.payment_methods
set enabled = false,
    updated_at = now()
where code = 'BANK_TRANSFER';

