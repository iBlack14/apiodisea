# OdiseaCloud API

API TypeScript sobre Supabase Edge Functions y Hono. La URL pública después del despliegue tiene la forma `https://<project-ref>.supabase.co/functions/v1/api/v1/`.

> **No publicar aún como API de producción.** Este primer corte deja varias operaciones protegidas con `501`; la idempotencia actual tiene caché a nivel de aplicación y debe moverse a las mismas transacciones SQL antes de procesar cobros en concurrencia.

## Despliegue

1. Instala Supabase CLI y vincula el proyecto con `supabase login` y `supabase link --project-ref <project-ref>`.
2. Copia `.env.example` como referencia. Configura los valores en Supabase Dashboard → Project Settings → API y Edge Functions → Secrets. Nunca incluyas `SUPABASE_SERVICE_ROLE_KEY` en la aplicación Android.
3. Ejecuta `supabase db push` para aplicar el esquema, RLS, buckets privados y cron diario.
4. Publica la función con `supabase functions deploy api --no-verify-jwt` (la función valida el Bearer en cada ruta protegida).
5. Define el usuario inicial como propietario desde SQL Editor en Supabase Dashboard:

```sql
update public.profiles
set role = 'OWNER'
where email = lower('correo-del-propietario@ejemplo.com');
```

La promoción debe ejecutarse desde el SQL Editor del proyecto y con acceso de administrador. Los usuarios nuevos reciben `CLIENT` por trigger y el endpoint de perfil no acepta cambios de rol.

## Contrato y seguridad

- Las rutas usan el prefijo `/v1`; JSON se emite en camelCase, las listas son arrays directos y los errores tienen `message`, `error` y `statusCode`.
- Los métodos de escritura sensibles requieren `Idempotency-Key`. Órdenes, renovaciones, pagos manuales y revisiones usan RPC SQL; antes de producción, integra la reserva/caché de la clave en esas mismas transacciones para cubrir solicitudes simultáneas.
- Todas las tablas tienen RLS. La clave de servicio se usa solo en operaciones internas/admin; la autorización admin se comprueba en la función.
- Los buckets `vouchers` y `ticket-attachments` son privados, limitados a 10 MB y restringidos por MIME. Usa URLs firmadas cortas para entregar archivos.
- El cron `odiseacloud-billing-daily` ejecuta `refresh_billing_states()` diariamente. Revisa que la extensión `pg_cron` esté disponible en el plan/proyecto.
- Registrar dominios, activar hosting, MFA TOTP, PDF, reembolsos y acciones externas requieren credenciales/integraciones reales. La disponibilidad de dominio responde `checkedWithRegistrar: false` hasta configurar un registrador.

## Estado de implementación

La base incluye schema, RLS, datos de configuración, trigger de perfiles, altas/login/refresh/recuperación, dashboard de cliente y administración, catálogo, órdenes, renovaciones, pagos manuales, revisión atómica y rutina de vencimientos. Las rutas que aún requieren RPC o proveedor externo responden `501` de forma explícita; revisa `supabase/functions/api/index.ts` antes de publicar a clientes finales y completa las operaciones de tickets, facturas PDF, sesiones, MFA, CRUD administrativo, reembolsos, notas de crédito y mutaciones DNS.
