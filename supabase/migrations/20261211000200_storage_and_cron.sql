insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values ('vouchers','vouchers',false,10485760,array['image/jpeg','image/png','image/webp']),
       ('ticket-attachments','ticket-attachments',false,10485760,array['image/jpeg','image/png','image/webp','application/pdf','text/plain'])
on conflict(id) do update set public=false,file_size_limit=10485760,allowed_mime_types=excluded.allowed_mime_types;

create policy "voucher owner or admin read" on storage.objects for select using(bucket_id='vouchers' and (public.is_admin() or (storage.foldername(name))[1]=auth.uid()::text));
create policy "voucher owner upload" on storage.objects for insert with check(bucket_id='vouchers' and (storage.foldername(name))[1]=auth.uid()::text);
create policy "ticket attachment owner or admin read" on storage.objects for select using(bucket_id='ticket-attachments' and (public.is_admin() or (storage.foldername(name))[1]=auth.uid()::text));
create policy "ticket attachment owner upload" on storage.objects for insert with check(bucket_id='ticket-attachments' and (storage.foldername(name))[1]=auth.uid()::text);
create policy "storage owner delete" on storage.objects for delete using(public.is_admin() or (storage.foldername(name))[1]=auth.uid()::text);

create extension if not exists pg_cron with schema pg_catalog;
select cron.schedule('odiseacloud-billing-daily','15 5 * * *',$$select public.refresh_billing_states();$$)
where not exists(select 1 from cron.job where jobname='odiseacloud-billing-daily');
