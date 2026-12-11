-- Compatibilidad del módulo de tickets con la app Android.
alter type public.ticket_status add value if not exists 'AWAITING_CLIENT';
alter type public.ticket_status add value if not exists 'AWAITING_SUPPORT';

alter table public.tickets
  add column if not exists code text,
  add column if not exists assigned_agent_name text,
  add column if not exists related_entity_type text,
  add column if not exists related_entity_id uuid,
  add column if not exists related_entity_label text,
  add column if not exists first_response_minutes integer;

alter table public.profiles
  add column if not exists discount_percent numeric(5,2) not null default 0
    check (discount_percent >= 0 and discount_percent <= 100);

update public.tickets
set code = 'TCK-' || upper(substr(replace(id::text, '-', ''), 1, 8))
where code is null;

alter table public.tickets
  alter column code set default ('TCK-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8))),
  alter column code set not null,
  alter column category set default 'Soporte técnico';

update public.tickets set category = 'Soporte técnico' where category is null;
alter table public.tickets alter column category set not null;
create unique index if not exists tickets_code_unique on public.tickets(code);

create index if not exists tickets_priority_idx on public.tickets(priority);
create index if not exists ticket_messages_ticket_created_idx on public.ticket_messages(ticket_id, created_at);
create index if not exists ticket_attachments_message_idx on public.ticket_attachments(message_id);

create or replace function public.admin_dashboard() returns jsonb
language sql security definer set search_path=public as $$
  select jsonb_build_object(
    'currency','PEN',
    'monthlyRevenue',coalesce((select sum(verified_amount) from public.payments where status='PAID' and created_at>=date_trunc('month',now())),0),
    'annualRevenue',coalesce((select sum(verified_amount) from public.payments where status='PAID' and created_at>=date_trunc('year',now())),0),
    'mrr',coalesce((select sum(p.price) from public.services s join public.products p on p.id=s.product_id where s.status='ACTIVE' and s.billing_cycle='MONTHLY'),0),
    'registeredCustomers',(select count(*) from public.profiles where role='CLIENT'),
    'activeCustomers',(select count(distinct user_id) from public.services where status='ACTIVE'),
    'contractedServices',(select count(*) from public.services),
    'registeredDomains',(select count(*) from public.domains),
    'activeHosting',(select count(*) from public.services where status='ACTIVE'),
    'pendingInvoicesCount',(select count(*) from public.invoices where status in ('PENDING','IN_REVIEW','PARTIAL','OVERDUE')),
    'pendingInvoicesAmount',coalesce((select sum(balance_due) from public.invoices where status in ('PENDING','IN_REVIEW','PARTIAL','OVERDUE')),0),
    'paymentsReceivedCount',(select count(*) from public.payments where status='PAID'),
    'pendingManualPaymentsCount',(select count(*) from public.payments where status='IN_REVIEW'),
    'expiringSoonCount',(select count(*) from public.services where status='EXPIRING_SOON'),
    'overdueServicesCount',(select count(*) from public.services where status in ('OVERDUE','GRACE_PERIOD','SUSPENDED')),
    'openTicketsCount',(select count(*) from public.tickets where status <> 'CLOSED'),
    'revenueSeries','[]'::jsonb
  )
$$;
