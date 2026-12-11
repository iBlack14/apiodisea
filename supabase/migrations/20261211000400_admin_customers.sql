-- Campos y métricas necesarios para Clientes Admin.
alter table public.profiles
  add column if not exists discount_percent numeric(5,2) not null default 0
    check (discount_percent >= 0 and discount_percent <= 100);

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
