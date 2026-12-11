create table if not exists public.credit_notes (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references public.invoices(id),
  user_id uuid not null references public.profiles(id),
  note_number text not null unique,
  reason text not null,
  amount numeric(12,2) not null check(amount > 0),
  created_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now()
);
alter table public.credit_notes enable row level security;
create policy "credit notes admin manage" on public.credit_notes for all using(public.is_admin()) with check(public.is_admin());
create policy "credit notes owner read" on public.credit_notes for select using(user_id=auth.uid() or public.is_admin());
create index if not exists credit_notes_invoice_idx on public.credit_notes(invoice_id);
