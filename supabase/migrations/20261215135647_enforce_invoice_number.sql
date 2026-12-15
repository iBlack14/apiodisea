alter table public.invoices
  add constraint invoices_invoice_number_not_blank
  check (invoice_number ~ '[^[:space:]]') not valid;

update public.invoices
set invoice_number = 'FAC-' || id::text
where invoice_number is null or invoice_number !~ '[^[:space:]]';

alter table public.invoices
  alter column invoice_number set not null,
  validate constraint invoices_invoice_number_not_blank;
