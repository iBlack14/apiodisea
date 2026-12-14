-- Catálogo inicial de OdiseaCloud, levantado desde https://odiseacloud.com/servicios/
-- Los precios publicados son precios de lanzamiento/referenciales en PEN.
-- Los servicios sin tarifa pública quedan inactivos para evitar órdenes con precio inventado.

insert into public.products (name, description, category, price, currency, billing_cycles, active, metadata)
select v.name, v.description, v.category, v.price, 'PEN', jsonb_build_array(v.billing_cycle), v.active,
  jsonb_build_object(
    'sourceUrl', 'https://odiseacloud.com/servicios/',
    'sourceLabel', 'Catálogo oficial OdiseaCloud 2026',
    'pricingType', v.pricing_type,
    'promoPrice', v.promo_price,
    'billingCycle', v.billing_cycle,
    'quoteOnly', not v.active,
    'sourceCheckedAt', '2026-12-14'
  )
from (values
  ('Diseño y creación de páginas web en Perú', 'Landing pages y páginas corporativas responsivas, con formulario, WhatsApp y SEO técnico básico.', 'WEB_DEVELOPMENT', 656.00::numeric, 669.00::numeric, 'ONE_TIME', 'PROMOTIONAL', true),
  ('Tiendas virtuales y eCommerce', 'Tienda virtual con catálogo, carrito, checkout, pagos, inventario y pedidos.', 'ECOMMERCE', 1278.00::numeric, null::numeric, 'ONE_TIME', 'PROMOTIONAL', true),
  ('Reestructuración y rediseño web', 'Modernización estética, tecnológica y funcional de un sitio web existente.', 'WEB_DEVELOPMENT', 1401.00::numeric, null::numeric, 'ONE_TIME', 'FROM', true),
  ('Sistemas web personalizados', 'Aplicaciones y paneles administrativos diseñados para los procesos del negocio.', 'CUSTOM_SOFTWARE', 3325.00::numeric, null::numeric, 'ONE_TIME', 'FROM', true),
  ('Aulas virtuales y eLearning', 'Campus virtual con LMS, videoconferencias, evaluaciones y certificados QR.', 'EDUCATION', 1850.00::numeric, 1890.00::numeric, 'ANNUAL', 'PROMOTIONAL_FROM', true),
  ('Automatización de procesos e integración de CRM', 'Conexión de formularios, ventas, correo y tienda virtual para reducir tareas manuales.', 'AUTOMATION', 0.00::numeric, null::numeric, 'MONTHLY', 'QUOTE', false),
  ('Hosting web de alto rendimiento', 'Hosting empresarial con cPanel, SSD NVMe, SSL gratuito y soporte técnico.', 'SHARED_HOSTING', 377.00::numeric, null::numeric, 'ANNUAL', 'PROMOTIONAL', true),
  ('Correo corporativo profesional', 'Buzones con dominio propio, SPF, DKIM, DMARC e IMAP/SMTP seguro.', 'BUSINESS_EMAIL', 47.00::numeric, null::numeric, 'ANNUAL', 'PROMOTIONAL', true),
  ('Registro y gestión de dominios', 'Registro, renovación y administración técnica de dominios .com, .pe, .org y otras extensiones.', 'DOMAIN', 110.00::numeric, null::numeric, 'ANNUAL', 'FROM', true),
  ('Servidores VPS y Cloud', 'Servidor privado virtual Linux con recursos dedicados, configuración y seguridad base.', 'VPS', 47.00::numeric, 50.00::numeric, 'MONTHLY', 'PROMOTIONAL_FROM', true),
  ('Mantenimiento web continuo', 'Actualizaciones, resolución de incidencias y soporte técnico prioritario.', 'MAINTENANCE', 0.00::numeric, null::numeric, 'MONTHLY', 'QUOTE', false),
  ('Seguridad web y desinfección', 'Protección de accesos, limpieza de malware y auditoría de vulnerabilidades autorizada.', 'SECURITY', 0.00::numeric, null::numeric, 'ONE_TIME', 'QUOTE', false),
  ('Migración de páginas web', 'Traslado de sitios, tiendas y bases de datos a un nuevo hosting.', 'MIGRATION', 0.00::numeric, null::numeric, 'ONE_TIME', 'QUOTE', false),
  ('Optimización de velocidad y Core Web Vitals', 'Mejoras de carga, compresión y rendimiento móvil.', 'PERFORMANCE', 0.00::numeric, null::numeric, 'ONE_TIME', 'QUOTE', false),
  ('SEO técnico y posicionamiento web', 'Auditoría, estructura técnica, metadatos, sitemap y mejoras de indexación.', 'SEO', 760.00::numeric, null::numeric, 'MONTHLY', 'PROMOTIONAL_FROM', true)
) as v(name, description, category, price, promo_price, billing_cycle, pricing_type, active)
where not exists (
  select 1 from public.products p where lower(p.name) = lower(v.name)
);

