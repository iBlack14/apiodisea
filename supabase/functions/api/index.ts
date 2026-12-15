import { Hono } from "jsr:@hono/hono@^4.6.0";
import { createClient, type SupabaseClient, type User } from "jsr:@supabase/supabase-js@^2.49.0";

type Role = "CLIENT" | "ADMIN" | "OWNER";
type Env = { Variables: { db: SupabaseClient; user: User; profile: Record<string, unknown> } };
const app = new Hono<Env>().basePath("/v1");
const url = Deno.env.get("SUPABASE_URL")!;
const anon = Deno.env.get("SUPABASE_ANON_KEY")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
if (!url || !anon || !serviceKey) throw new Error("Faltan variables de entorno de Supabase");
const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

class ApiError extends Error { constructor(public status: number, public kind: string, message: string) { super(message); } }
const fail = (status: number, kind: string, message: string): never => { throw new ApiError(status, kind, message); };
app.onError((error, c) => {
  if (error instanceof ApiError) {
    if (error.status === 429) c.header("Retry-After", "60");
    return c.json({ message: error.message, error: error.kind, statusCode: error.status }, error.status as 400);
  }
  console.error("api_error", error);
  return c.json({ message: "Ocurrió un error interno.", error: "InternalServerError", statusCode: 500 }, 500);
});
app.notFound((c) => c.json({ message: "Ruta no encontrada.", error: "NotFound", statusCode: 404 }, 404));
app.use("*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  c.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  c.header("X-Content-Type-Options", "nosniff");
  await next();
  if (c.res.headers.get("content-type")?.includes("application/json")) {
    const payload = await c.res.clone().json().catch(() => undefined);
    if (payload !== undefined) {
      const headers = new Headers(c.res.headers); headers.delete("content-length");
      c.res = new Response(JSON.stringify(toCamel(payload)), { status: c.res.status, headers });
    }
  }
});
function toCamel(value: any): any {
  if (Array.isArray(value)) return value.map(toCamel);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => [key.replace(/_([a-z])/g, (_, c) => c.toUpperCase()), toCamel(child)]));
  return value;
}
function billingAddressValue(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}
function profileUserDto(p: any) {
  return { id: p.id, fullName: p.full_name ?? "", email: p.email ?? "", role: p.role ?? "CLIENT", phone: p.phone ?? null, companyName: p.company_name ?? null, ruc: p.ruc ?? null, billingAddress: billingAddressValue(p.billing_address), emailVerified: p.email_verified ?? false, mfaEnabled: p.mfa_enabled ?? false, status: p.status || "ACTIVE", permissions: p.role === "CLIENT" ? ["client"] : ["client", "admin"] };
}
const publicAuthPaths = new Set(["/auth/register", "/auth/login", "/auth/refresh", "/auth/forgot-password", "/auth/reset-password", "/auth/verify-email/resend", "/auth/mfa/verify"]);
app.use("/auth/*", async (c, next) => {
  const routePath = c.req.path.replace(/^\/v1/, "");
  if (publicAuthPaths.has(routePath)) { await next(); return; }
  const token = c.req.header("Authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) fail(401, "Unauthorized", "Se requiere un token Bearer válido.");
  const db = createClient(url, anon, { global: { headers: { Authorization: `Bearer ${token}` } }, auth: { persistSession: false } });
  const { data: { user }, error } = await db.auth.getUser(token);
  if (error || !user) fail(401, "Unauthorized", "La sesión no es válida o ha expirado.");
  const { data: profile, error: pError } = await db.from("profiles").select("*").eq("id", user.id).single();
  if (pError || !profile) fail(403, "Forbidden", "No se encontró el perfil del usuario.");
  c.set("db", db); c.set("user", user); c.set("profile", profile);
  await next();
});
app.use("/client/*", async (c, next) => { await auth(c); await next(); });
app.use("/billing/*", async (c, next) => { if (c.req.path.includes("/invoices/")) await auth(c); await next(); });
app.use("/tickets/*", async (c, next) => { await auth(c); await next(); });
app.use("/notifications/*", async (c, next) => { await auth(c); await next(); });
app.use("/admin/*", async (c, next) => { await auth(c); const role = c.get("profile").role as Role; if (!["ADMIN", "OWNER"].includes(role)) fail(403, "Forbidden", "No tienes permisos para acceder a esta función."); await next(); });
async function auth(c: any) {
  if (c.get("user")) return;
  const token = c.req.header("Authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) fail(401, "Unauthorized", "Se requiere autenticación.");
  const db = createClient(url, anon, { global: { headers: { Authorization: `Bearer ${token}` } }, auth: { persistSession: false } });
  const { data: { user }, error } = await db.auth.getUser(token);
  if (error || !user) fail(401, "Unauthorized", "La sesión no es válida o ha expirado.");
  const { data: profile } = await db.from("profiles").select("*").eq("id", user.id).single();
  if (!profile) fail(403, "Forbidden", "No se encontró el perfil del usuario.");
  c.set("db", db); c.set("user", user); c.set("profile", profile);
}
function customerIdFor(c: any): string {
  const profile = c.get("profile") ?? {};
  return String(profile.customerId ?? profile.customer_id ?? c.get("user")?.id ?? "");
}
function body(c: any) { return c.req.json().catch(() => fail(400, "BadRequest", "El cuerpo JSON no es válido.")); }
function result<T>(data: T, error: unknown, message = "No se pudo completar la operación."): T {
  if (error) { console.error("supabase_error", error); fail(500, "DatabaseError", message); } return data;
}
async function idem(c: any, operation: string, fn: () => Promise<unknown>) {
  const key = c.req.header("Idempotency-Key");
  if (!key || key.length > 200) fail(400, "BadRequest", "Se requiere Idempotency-Key (máximo 200 caracteres).");
  const uid = c.get("user")?.id ?? "anonymous";
  const { data: old } = await admin.from("idempotency_keys").select("response,status_code").eq("user_id", uid).eq("key", key).eq("operation", operation).maybeSingle();
  if (old) return { cached: old.response, statusCode: old.status_code };
  const response = await fn();
  const { error } = await admin.from("idempotency_keys").insert({ user_id: uid, key, operation, response, status_code: 200 });
  if (error) fail(409, "Conflict", "La clave de idempotencia ya está en uso.");
  return { cached: response, statusCode: 200 };
}
function sendIdem(c: any, value: any) { return c.json(value.cached, value.statusCode); }

// Authentication: Supabase Auth owns password, refresh-token and email flows.
app.post("/auth/register", async (c) => {
  const b = await body(c); if (!b.fullName || !b.email || !b.password || (b.ruc && !/^\d{11}$/.test(b.ruc))) fail(422, "ValidationError", "Verifica nombre, correo, contraseña y RUC (11 dígitos).");
  const { data, error } = await admin.auth.admin.createUser({ email: b.email, password: b.password, email_confirm: false, user_metadata: { full_name: b.fullName, phone: b.phone ?? null, company_name: b.companyName ?? null, ruc: b.ruc ?? null, role: "CLIENT" } });
  if (error || !data.user) fail(400, "RegistrationError", "No se pudo registrar el usuario.");
  return c.json({ id: data.user.id, email: data.user.email, emailVerificationRequired: true }, 201);
});
app.post("/auth/login", async (c) => { const b = await body(c); const { data, error } = await admin.auth.signInWithPassword({ email: b.email, password: b.password }); if (error || !data.user) fail(401, "Unauthorized", "Correo o contraseña incorrectos."); const { data: p } = await admin.from("profiles").select("id,full_name,email,role,phone,company_name,ruc,email_verified,mfa_enabled,status").eq("id", data.user.id).single(); const u = p ?? { id: data.user.id, email: data.user.email, role: "CLIENT" }; return c.json({ accessToken: data.session?.access_token, refreshToken: data.session?.refresh_token, mfaRequired: false, mfaChallengeToken: null, emailVerificationRequired: !data.user.email_confirmed_at, user: u }); });
app.post("/auth/refresh", async (c) => { const b = await body(c); const { data, error } = await admin.auth.refreshSession({ refresh_token: b.refreshToken }); if (error || !data.session) fail(401, "Unauthorized", "El token de actualización no es válido."); return c.json({ accessToken: data.session.access_token, refreshToken: data.session.refresh_token }); });
app.post("/auth/forgot-password", async (c) => { const b = await body(c); await admin.auth.resetPasswordForEmail(b.email); return c.json({ message: "Si el correo está registrado, recibirás instrucciones." }); });
app.post("/auth/reset-password", async (c) => { const b = await body(c); const { data, error } = await admin.auth.verifyOtp({ email: b.email, token: b.code, type: "recovery" }); if (error || !data.user) fail(400, "ValidationError", "El código de recuperación no es válido."); const { error: updateError } = await admin.auth.admin.updateUserById(data.user.id, { password: b.newPassword }); if (updateError) fail(400, "ValidationError", "No se pudo actualizar la contraseña."); return c.json({ message: "Contraseña actualizada." }); });
app.post("/auth/verify-email/resend", async (c) => { const b = await body(c); await admin.auth.resend({ type: "signup", email: b.email }); return c.json({ message: "Si corresponde, enviaremos un nuevo correo de verificación." }); });
app.post("/auth/logout", async (c) => { await auth(c); await c.get("db").auth.signOut(); return c.json({ message: "Sesión cerrada." }); });
app.post("/auth/logout-all", async (c) => { await auth(c); await c.get("db").auth.signOut({ scope: "global" }); return c.json({ message: "Todas las sesiones fueron cerradas." }); });
app.get("/auth/me", async (c) => { await auth(c); return c.json(profileUserDto(c.get("profile"))); });
app.patch("/auth/profile", async (c) => { await auth(c); const b = await body(c); if ("role" in b) fail(403, "Forbidden", "No está permitido cambiar el rol del perfil."); if (b.ruc && !/^\d{11}$/.test(b.ruc)) fail(422, "ValidationError", "El RUC debe tener 11 dígitos."); const patch: Record<string, unknown> = {}; for (const [k, col] of Object.entries({ fullName: "full_name", phone: "phone", companyName: "company_name", ruc: "ruc" })) if (k in b) patch[col] = b[k]; if ("billingAddress" in b) patch.billing_address = billingAddressValue(b.billingAddress); const { data, error } = await c.get("db").from("profiles").update(patch).eq("id", c.get("user").id).select("*").single(); if (error) fail(422, "ProfileError", "No se pudo actualizar el perfil."); return c.json(profileUserDto(data)); });
app.post("/auth/change-password", async (c) => { await auth(c); const b = await body(c); const { error: verifyError } = await admin.auth.signInWithPassword({ email: c.get("user").email!, password: b.currentPassword }); if (verifyError) fail(401, "Unauthorized", "La contraseña actual es incorrecta."); const { error } = await admin.auth.admin.updateUserById(c.get("user").id, { password: b.newPassword }); if (error) fail(422, "ValidationError", "No se pudo cambiar la contraseña."); return c.json({ message: "Contraseña actualizada." }); });
app.get("/auth/notification-preferences", async (c) => { await auth(c); const { data, error } = await c.get("db").from("notification_preferences").select("*").eq("user_id", c.get("user").id).maybeSingle(); return c.json(result(data ?? {}, error)); });
app.put("/auth/notification-preferences", async (c) => { await auth(c); const b = await body(c); const { data, error } = await c.get("db").from("notification_preferences").upsert({ user_id: c.get("user").id, ...b }).select("*").single(); return c.json(result(data, error)); });
app.get("/auth/sessions", async () => fail(501, "NotImplemented", "La consulta de sesiones requiere un proveedor de sesiones configurado."));
app.delete("/auth/sessions/:sessionId", async () => fail(501, "NotImplemented", "La revocación individual de sesiones no está disponible con el proveedor actual."));
app.post("/auth/mfa/verify", async () => fail(501, "NotImplemented", "Configura MFA TOTP en Supabase Auth para habilitar este flujo."));

// Direct JSON arrays are returned for collection endpoints. Supabase RLS scopes client rows.
app.get("/catalog/products", async (c) => { let q = admin.from("products").select("*").eq("active", true); if (c.req.query("category")) q = q.eq("category", c.req.query("category")); if (c.req.query("search")) q = q.ilike("name", `%${c.req.query("search")}%`); const { data, error } = await q; if (error) fail(500, "DatabaseError", "No se pudo cargar el catálogo."); return c.json((data ?? []).map(productDto)); });
app.get("/admin/products", async (c) => { await auth(c); let q = admin.from("products").select("*").order("created_at", { ascending: false }); if (c.req.query("search")) q = q.ilike("name", `%${c.req.query("search")}%`); const { data, error } = await q; if (error) fail(500, "DatabaseError", "No se pudo cargar el catálogo."); return c.json((data ?? []).map(productDto)); });
app.post("/admin/products", async (c) => { await auth(c); const b = await body(c); if (typeof b.name !== "string" || !b.name.trim() || typeof b.category !== "string" || !b.category.trim()) fail(422, "ValidationError", "name y category son obligatorios."); const price = Number(b.price ?? 0); if (!Number.isFinite(price) || price < 0) fail(422, "ValidationError", "price debe ser un número no negativo."); const billingCycle = normalizeBillingCycle(b.billingCycle); const metadata = { promoPrice: b.promoPrice ?? null, billingCycle, renewalCycle: b.renewalCycle ?? null, features: Array.isArray(b.features) ? b.features : [], limitsSummary: b.limitsSummary ?? null, providerName: b.providerName ?? null, conditions: b.conditions ?? null, requiresDomain: Boolean(b.requiresDomain ?? false), automationType: b.automationType ?? null }; const { data, error } = await admin.from("products").insert({ name: b.name.trim(), category: normalizeCategory(b.category), description: b.description ?? "", price, currency: b.currency || "PEN", billing_cycles: [billingCycle], active: b.status !== "INACTIVE" && b.available !== false, metadata }).select("*").single(); if (error) fail(422, "ProductError", "No se pudo crear el producto."); return c.json(productDto(data), 201); });
app.put("/admin/products/:id", async (c) => { await auth(c); const b = await body(c); const patch: Record<string, unknown> = {}; if ("name" in b) patch.name = b.name; if ("category" in b) patch.category = normalizeCategory(b.category); if ("description" in b) patch.description = b.description ?? ""; if ("price" in b) { const price = Number(b.price); if (!Number.isFinite(price) || price < 0) fail(422, "ValidationError", "price debe ser un número no negativo."); patch.price = price; } if ("currency" in b) patch.currency = b.currency || "PEN"; if ("status" in b || "available" in b) patch.active = b.status ? b.status !== "INACTIVE" : Boolean(b.available); const metadata = { promoPrice: b.promoPrice ?? null, billingCycle: normalizeBillingCycle(b.billingCycle), renewalCycle: b.renewalCycle ?? null, features: Array.isArray(b.features) ? b.features : [], limitsSummary: b.limitsSummary ?? null, providerName: b.providerName ?? null, conditions: b.conditions ?? null, requiresDomain: Boolean(b.requiresDomain ?? false), automationType: b.automationType ?? null }; patch.billing_cycles = [metadata.billingCycle]; patch.metadata = metadata; const { data, error } = await admin.from("products").update(patch).eq("id", c.req.param("id")).select("*").maybeSingle(); if (error || !data) fail(404, "NotFound", "No se encontró el producto."); return c.json(productDto(data)); });
app.get("/domains/availability", async (c) => { const domain = c.req.query("domain"); if (!domain) fail(400, "BadRequest", "Indica el dominio que deseas consultar."); return c.json({ domain, available: null, checkedWithRegistrar: false, currency: "PEN", message: "No hay un registrador configurado para consultar disponibilidad." }); });
app.get("/billing/payment-methods", async (c) => { const { data, error } = await admin.from("payment_methods").select("code,display_name,account_holder,destination_number,cci,bank_name,instructions,enabled").eq("enabled", true); if (error) fail(500, "DatabaseError", "No se pudieron cargar los métodos de pago."); return c.json((data ?? []).map(paymentMethodDto)); });
const ticketStatuses = ["OPEN", "IN_PROGRESS", "ANSWERED", "AWAITING_CLIENT", "AWAITING_SUPPORT", "CLOSED"];
const ticketPriorities = ["LOW", "MEDIUM", "HIGH", "URGENT"];
const ticketCategories = ["Soporte técnico", "Facturación", "Dominios y DNS", "VPS", "Ventas"];
const relatedEntityTypes = ["SERVICE", "DOMAIN", "INVOICE", "PAYMENT"];
const isUuid = (value: unknown) => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const isAdmin = (c: any) => ["ADMIN", "OWNER"].includes(c.get("profile")?.role);

async function ticketForActor(c: any, id: string) {
  const { data, error } = await admin.from("tickets").select("*").eq("id", id).maybeSingle();
  if (error) fail(500, "DatabaseError", "No se pudo consultar el ticket.");
  if (!data || (!isAdmin(c) && data.user_id !== c.get("user").id)) fail(404, "NotFound", "No se encontró el ticket o no tienes acceso.");
  return data;
}

async function attachmentDto(row: any) {
  const { data } = await admin.storage.from("ticket-attachments").createSignedUrl(row.storage_path, 3600);
  return { id: row.id, fileName: row.storage_path.split("/").pop() ?? row.storage_path, mimeType: row.content_type ?? null, url: data?.signedUrl ?? null };
}

async function ticketDto(c: any, ticket: any, includeMessages = true) {
  const { data: customer } = await admin.from("profiles").select("full_name").eq("id", ticket.user_id).maybeSingle();
  let messages: any[] = [];
  if (includeMessages) {
    const { data: rows, error } = await admin.from("ticket_messages").select("*").eq("ticket_id", ticket.id).order("created_at", { ascending: true });
    if (error) fail(500, "DatabaseError", "No se pudieron cargar los mensajes del ticket.");
    messages = await Promise.all((rows ?? []).map(async (row: any) => {
      const { data: author } = await admin.from("profiles").select("full_name,role").eq("id", row.user_id).maybeSingle();
      const { data: attachments } = await admin.from("ticket_attachments").select("*").eq("message_id", row.id).order("created_at", { ascending: true });
      return { id: row.id, authorName: author?.full_name ?? "Usuario", authorRole: author?.role ?? "CLIENT", body: row.message, createdAt: row.created_at, attachments: await Promise.all((attachments ?? []).map(attachmentDto)) };
    }));
  }
  return {
    id: ticket.id,
    code: ticket.code,
    subject: ticket.subject,
    category: ticket.category,
    priority: ticket.priority,
    status: ticket.status,
    createdAt: ticket.created_at,
    updatedAt: ticket.updated_at,
    customerId: ticket.user_id ?? null,
    customerName: customer?.full_name ?? null,
    assignedAgentName: ticket.assigned_agent_name ?? null,
    relatedEntityType: ticket.related_entity_type ?? null,
    relatedEntityLabel: ticket.related_entity_label ?? null,
    firstResponseMinutes: ticket.first_response_minutes ?? null,
    messages,
  };
}

async function messageDto(row: any) {
  const { data: author } = await admin.from("profiles").select("full_name,role").eq("id", row.user_id).maybeSingle();
  const { data: attachments } = await admin.from("ticket_attachments").select("*").eq("message_id", row.id).order("created_at", { ascending: true });
  return { id: row.id, authorName: author?.full_name ?? "Usuario", authorRole: author?.role ?? "CLIENT", body: row.message, createdAt: row.created_at, attachments: await Promise.all((attachments ?? []).map(attachmentDto)) };
}

function paymentMethodDto(row: any) {
  return {
    code: String(row.code),
    displayName: String(row.display_name ?? row.code),
    accountHolder: row.account_holder ?? null,
    destinationNumber: row.destination_number ?? null,
    bankName: row.bank_name ?? null,
    cci: row.cci ?? null,
    instructions: row.instructions ?? null,
    enabled: Boolean(row.enabled),
  };
}

async function paymentDto(row: any, methodLabel?: string | null) {
  let label = methodLabel ?? null;
  if (!label && row.method_code) {
    const { data } = await admin.from("payment_methods").select("display_name").eq("code", row.method_code).maybeSingle();
    label = data?.display_name ?? null;
  }
  return {
    id: String(row.id),
    invoiceId: String(row.invoice_id),
    methodCode: row.method_code ?? null,
    methodLabel: label ?? row.method_code ?? "",
    amount: numberOrFallback(row.verified_amount ?? row.amount, 0),
    status: String(row.status ?? "IN_REVIEW"),
    submittedAt: isoOrFallback(row.created_at, new Date().toISOString()),
    operationReference: row.operation_reference ?? null,
    notes: row.notes ?? null,
    voucherPath: row.voucher_path ?? null,
    verifiedAmount: row.verified_amount == null ? null : numberOrFallback(row.verified_amount, 0),
    reviewedAt: row.reviewed_at ? isoOrFallback(row.reviewed_at, row.reviewed_at) : null,
    rejectionReason: row.rejection_reason ?? null,
  };
}

function invoiceNumberFor(row: { id: string; invoice_number?: string | null }): string {
  return row.invoice_number?.trim() ? row.invoice_number : `FAC-${row.id}`;
}

function invoiceSummaryDto(row: any) {
  const issueDate = isoOrFallback(row.issue_date, row.created_at);
  const total = numberOrFallback(row.total, 0);
  const paidAmount = numberOrFallback(row.paid_amount, 0);
  return {
    id: String(row.id),
    number: invoiceNumberFor(row),
    issueDate,
    dueDate: isoOrFallback(row.due_date, issueDate),
    total,
    paidAmount,
    balanceDue: numberOrFallback(row.balance_due, Math.max(total - paidAmount, 0)),
    currency: textOrFallback(row.currency, "PEN"),
    status: textOrFallback(row.status, "PENDING"),
  };
}

async function paymentMethodLabels(payments: { method_code?: string | null }[]) {
  const methods = [...new Set(payments.map((payment) => payment.method_code).filter((code): code is string => Boolean(code?.trim())))];
  if (!methods.length) return new Map<string, string>();
  const { data, error } = await admin.from("payment_methods").select("code,display_name").in("code", methods);
  if (error) console.error("payment_methods_query_error", error);
  return new Map<string, string>((data ?? []).map((method) => [method.code, method.display_name]));
}

async function invoiceDto(row: any) {
  const [{ data: items, error: itemsError }, { data: payments, error: paymentsError }, { data: customer }] = await Promise.all([
    admin.from("invoice_items").select("id,description,quantity,unit_price,total,service_id").eq("invoice_id", row.id).order("id", { ascending: true }),
    admin.from("payments").select("*").eq("invoice_id", row.id).order("created_at", { ascending: false }),
    admin.from("profiles").select("full_name,ruc").eq("id", row.user_id).maybeSingle(),
  ]);
  if (itemsError || paymentsError) {
    console.error("invoice_detail_query_error", { invoiceId: row.id, itemsError, paymentsError });
    fail(500, "DatabaseError", "No se pudo cargar el detalle de la factura.");
  }
  const labels = await paymentMethodLabels(payments ?? []);
  return {
    ...invoiceSummaryDto(row),
    subtotal: numberOrFallback(row.subtotal, 0),
    taxAmount: numberOrFallback(row.tax_amount, 0),
    taxRatePercent: numberOrFallback(row.tax_rate_percent, 18),
    status: ["PENDING", "IN_REVIEW", "PAID", "PARTIAL", "OVERDUE", "CANCELLED"].includes(String(row.status)) ? String(row.status) : "CANCELLED",
    allowPartialPayment: Boolean(row.allow_partial_payment ?? false),
    customerName: customer?.full_name ?? null,
    customerRuc: customer?.ruc ?? null,
    notes: row.billing_data?.notes ?? null,
    items: (items ?? []).map((item: any) => ({ id: String(item.id), description: String(item.description ?? ""), quantity: Math.max(1, Math.trunc(numberOrFallback(item.quantity, 1))), unitPrice: numberOrFallback(item.unit_price, 0), total: numberOrFallback(item.total, 0), serviceId: item.service_id ?? null })),
    payments: await Promise.all((payments ?? []).map((payment: any) => paymentDto(payment, labels.get(payment.method_code) ?? null))),
  };
}

function isoOrFallback(value: unknown, fallback: unknown) {
  for (const candidate of [value, fallback]) {
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    const timestamp = Date.parse(candidate);
    if (!Number.isFinite(timestamp)) continue;
    return /^\d{4}-\d{2}-\d{2}$/.test(candidate) ? `${candidate}T00:00:00.000Z` : new Date(timestamp).toISOString();
  }
  return new Date().toISOString();
}

function textOrFallback(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

function serviceDto(row: any) {
  const product = row.product ?? {};
  const status = textOrFallback(row.status, "PENDING_ACTIVATION");
  const category = normalizeCategory(textOrFallback(row.category, product.category));
  const billingCycle = normalizeBillingCycle(row.billing_cycle || row.billingCycle || "MONTHLY");
  const autoRenewEnabled = Boolean(row.auto_renew ?? row.autoRenewEnabled ?? false);
  const active = !["CANCELLED", "EXPIRED"].includes(status);
  return {
    id: String(row.id ?? crypto.randomUUID()),
    name: textOrFallback(row.name, textOrFallback(product.name, "Servicio")),
    category,
    status,
    billingCycle,
    renewalPrice: numberOrFallback(row.renewal_price ?? row.renewalPrice, numberOrFallback(product.price, 0)),
    currency: String(row.currency || product.currency || "PEN"),
    contractedAt: isoOrFallback(row.contracted_at, row.created_at),
    nextDueDate: isoOrFallback(row.next_due_date, row.created_at),
    features: Array.isArray(row.features) ? row.features : [],
    usageMetrics: Array.isArray(row.usage_metrics) ? row.usage_metrics : [],
    renewalHistory: Array.isArray(row.renewal_history) ? row.renewal_history : [],
    autoRenewEnabled,
    autoRenewEligible: Boolean(row.auto_renew_eligible ?? active),
    canRenew: Boolean(row.can_renew ?? active),
    canUpgrade: Boolean(row.can_upgrade ?? active),
    canCancel: Boolean(row.can_cancel ?? active),
  };
}
function productDto(row: any) {
  const metadata = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
  const cycles = Array.isArray(row.billing_cycles) ? row.billing_cycles : [];
  const rawCycle = metadata.billingCycle || cycles[0] || "MONTHLY";
  const billingCycle = normalizeBillingCycle(rawCycle);
  const category = normalizeCategory(row.category);
  const available = row.available ?? row.active ?? true;
  return {
    id: String(row.id ?? crypto.randomUUID()), name: String(row.name ?? ""), category,
    description: String(row.description ?? ""), price: numberOrFallback(row.price, 0), promoPrice: metadata.promoPrice == null ? null : numberOrFallback(metadata.promoPrice, 0),
    currency: String(row.currency || "PEN"), billingCycle, renewalCycle: metadata.renewalCycle ?? null,
    features: Array.isArray(metadata.features) ? metadata.features : [], limitsSummary: metadata.limitsSummary ?? null, providerName: metadata.providerName ?? null,
    conditions: metadata.conditions ?? null, requiresDomain: Boolean(metadata.requiresDomain ?? false), available: Boolean(available),
    status: available ? "ACTIVE" : "INACTIVE", automationType: metadata.automationType ?? null,
  };
}
function normalizeBillingCycle(value: unknown) {
  const cycle = String(value || "MONTHLY").toUpperCase().replace(/[^A-Z]/g, "");
  if (["ANNUAL", "ANNUALLY", "YEARLY"].includes(cycle)) return "ANNUAL";
  if (cycle === "QUARTERLY") return "QUARTERLY";
  return "MONTHLY";
}
function normalizeCategory(value: unknown) {
  const category = String(value || "GENERAL").trim().toUpperCase();
  return category === "HOSTING" ? "SHARED_HOSTING" : category || "GENERAL";
}
function numberOrFallback(value: unknown, fallback: number) {
  if (value == null || (typeof value === "string" && !value.trim())) return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}
async function domainDto(row: any) {
  const { data: dnsRecords, error } = await admin.from("dns_records").select("*").eq("domain_id", row.id).order("created_at", { ascending: true });
  if (error) fail(500, "DatabaseError", "No se pudieron cargar los registros DNS.");
  const registrarConnected = Boolean(row.registrar_connected ?? row.registrarConnected ?? false);
  const nameservers = Array.isArray(row.nameservers) ? row.nameservers : (Array.isArray(row.config?.nameservers) ? row.config.nameservers : []);
  return {
    id: String(row.id ?? crypto.randomUUID()), name: String(row.name ?? row.domain_name ?? row.domain ?? ""),
    status: String(row.status || "ACTIVE"), registeredAt: isoOrFallback(row.registered_at, row.created_at),
    expiresAt: isoOrFallback(row.expires_at, row.next_due_date ?? row.created_at), transferLocked: Boolean(row.transfer_locked ?? true),
    autoRenewEnabled: Boolean(row.auto_renew_enabled ?? row.auto_renew ?? false), renewalPrice: numberOrFallback(row.renewal_price, 0),
    currency: String(row.currency || "PEN"), nameservers, dnsRecords: dnsRecords ?? [], registrarConnected,
    canManageDns: registrarConnected && Boolean(row.can_manage_dns ?? row.dns_managed ?? false), canRenew: registrarConnected && Boolean(row.can_renew ?? true),
    canToggleLock: registrarConnected && Boolean(row.can_toggle_lock ?? true), canTransfer: registrarConnected && Boolean(row.can_transfer ?? true),
  };
}
function providerDto(row: any) {
  const config = row.config && typeof row.config === "object" ? row.config : {};
  const entries = Object.entries(config) as [string, unknown][];
  const secret = entries.find(([key, value]) => /key|secret|token|password|credential/i.test(key) && typeof value === "string" && value);
  const endpoint = entries.find(([key, value]) => /url|endpoint|host/i.test(key) && typeof value === "string" && value)?.[1];
  const type = String(config.type || (String(row.code || "").toUpperCase().includes("DOMAIN") ? "DOMAIN_REGISTRAR" : String(row.code || "WHM_CPANEL").toUpperCase()));
  const connected = Boolean(row.enabled && secret);
  return { id: String(row.id ?? crypto.randomUUID()), name: String(row.display_name || row.code || "Proveedor"), type, connected, maskedCredential: secret ? `••••${String(secret[1]).slice(-4)}` : null, lastSyncAt: config.lastSyncAt ?? null, endpointHost: endpoint ? (() => { try { return new URL(String(endpoint)).host; } catch { return String(endpoint); } })() : null, allowedActions: Array.isArray(config.allowedActions) ? config.allowedActions : [], statusMessage: connected ? "Conectado" : "Sin credenciales configuradas" };
}

const settingsDefaults = {
  companyName: "OdiseaCloud", contactEmail: "", whatsappNumber: "", defaultCurrency: "PEN", taxName: "IGV", taxRatePercent: 18,
  invoicePrefix: "F001", electronicBillingEnabled: false, reminderDays: [30, 15, 7, 3, 1, 0], defaultGracePeriodDays: 7,
  suspensionPolicyText: "", allowPartialPayments: false, paymentMethods: [], emailTemplatesCount: 0, whatsappBusinessEnabled: false, fcmConfiguredOnServer: false,
};
function settingValue(rows: any[], key: string, fallback: any) { const row = rows.find((item) => item.key === key); return row && row.value !== null && row.value !== undefined ? row.value : fallback; }
async function settingsDto() {
  const [{ data: rows, error }, { data: paymentMethods, error: paymentError }] = await Promise.all([
    admin.from("settings").select("key,value"),
    admin.from("payment_methods").select("code,display_name,account_holder,destination_number,cci,bank_name,instructions,manual_verification,enabled").eq("enabled", true),
  ]);
  if (error || paymentError) fail(500, "DatabaseError", "No se pudo cargar la configuración.");
  return {
    companyName: String(settingValue(rows ?? [], "companyName", settingsDefaults.companyName) || ""),
    contactEmail: String(settingValue(rows ?? [], "contactEmail", "") || ""),
    whatsappNumber: String(settingValue(rows ?? [], "whatsappNumber", "") || ""),
    defaultCurrency: String(settingValue(rows ?? [], "defaultCurrency", "PEN") || "PEN"),
    taxName: String(settingValue(rows ?? [], "taxName", "IGV") || "IGV"),
    taxRatePercent: Number(settingValue(rows ?? [], "taxRatePercent", 18) ?? 18),
    invoicePrefix: String(settingValue(rows ?? [], "invoicePrefix", "F001") || "F001"),
    electronicBillingEnabled: Boolean(settingValue(rows ?? [], "electronicBillingEnabled", false)),
    reminderDays: Array.isArray(settingValue(rows ?? [], "reminderDays", settingsDefaults.reminderDays)) ? settingValue(rows ?? [], "reminderDays", settingsDefaults.reminderDays) : [],
    defaultGracePeriodDays: Number(settingValue(rows ?? [], "defaultGracePeriodDays", 7) ?? 7),
    suspensionPolicyText: String(settingValue(rows ?? [], "suspensionPolicyText", "") || ""),
    allowPartialPayments: Boolean(settingValue(rows ?? [], "allowPartialPayments", false)),
    paymentMethods: (paymentMethods ?? []).map(paymentMethodDto),
    emailTemplatesCount: Number(settingValue(rows ?? [], "emailTemplatesCount", 0) ?? 0),
    whatsappBusinessEnabled: Boolean(settingValue(rows ?? [], "whatsappBusinessEnabled", false)),
    fcmConfiguredOnServer: Boolean(settingValue(rows ?? [], "fcmConfiguredOnServer", false)),
  };
}

 app.get("/client/dashboard", async (c) => { await auth(c); const uid = c.get("user").id; const db = c.get("db"); const [services, domains, invoices, tickets, notifications, payments] = await Promise.all([db.from("services").select("*,product:products(name,category,price,currency,active)").eq("user_id", uid), db.from("domains").select("*").eq("user_id", uid), db.from("invoices").select("id,total,balance_due,status,due_date").eq("user_id", uid).in("status", ["PENDING", "IN_REVIEW", "PARTIAL", "OVERDUE"]), db.from("tickets").select("id", { count: "exact", head: true }).eq("user_id", uid).neq("status", "CLOSED"), db.from("notifications").select("id", { count: "exact", head: true }).eq("user_id", uid).eq("read", false), db.from("payments").select("id,amount,status,created_at").eq("user_id", uid).eq("status", "PAID").order("created_at", { ascending: false }).limit(5)]); const s = services.data ?? []; const d = domains.data ?? []; const i = invoices.data ?? []; const renewals = [...s.filter(x => x.next_due_date).map(serviceDto), ...(await Promise.all(d.filter(x => x.next_due_date).map(async (x) => { const domain = await domainDto(x); return { id: domain.id, name: domain.name, category: "DOMAIN", status: domain.status, billingCycle: "ANNUAL", renewalPrice: domain.renewalPrice, currency: domain.currency, contractedAt: domain.registeredAt, nextDueDate: domain.expiresAt, features: [], usageMetrics: [], renewalHistory: [], autoRenewEnabled: domain.autoRenewEnabled, autoRenewEligible: domain.canRenew, canRenew: domain.canRenew, canUpgrade: false, canCancel: false }; })) )].slice(0, 5); return c.json({ activeServicesCount: s.filter(x => x.status === "ACTIVE").length, totalServicesCount: s.length, domainsCount: d.length, activeHostingCount: s.filter(x => normalizeCategory((x.product as any)?.category) === "SHARED_HOSTING" && x.status === "ACTIVE").length, pendingInvoicesCount: i.length, pendingInvoicesTotal: i.reduce((a, x) => a + Number(x.balance_due ?? 0), 0), currency: "PEN", openTicketsCount: tickets.count ?? 0, unreadNotificationsCount: notifications.count ?? 0, upcomingRenewals: renewals, recentPayments: payments.data ?? [] }); });
function listRoute(path: string, table: string, owner: string | null = "user_id", opts: { select?: string; search?: string; status?: string } = {}) { app.get(path, async (c) => { await auth(c); let q = c.get("db").from(table).select(opts.select ?? "*"); if (owner) q = q.eq(owner, c.get("user").id); if (opts.status && c.req.query("status")) q = q.eq(opts.status, c.req.query("status")); if (opts.search && c.req.query("search")) q = q.ilike(opts.search, `%${c.req.query("search")}%`); const { data, error } = await q; return c.json(result(data ?? [], error)); }); }
async function invoiceList(c: any, ownerId: string | null) { await auth(c); const scopedOwnerId = ownerId === "current" ? c.get("user").id : ownerId; let q = admin.from("invoices").select("*").order("created_at", { ascending: false }); if (scopedOwnerId) q = q.eq("user_id", scopedOwnerId); if (c.req.query("status")) q = q.eq("status", c.req.query("status")); const { data, error } = await q; if (error) fail(500, "DatabaseError", "No se pudieron cargar las facturas."); return Promise.all((data ?? []).map(invoiceDto)); }
async function paymentList(c: any, ownerId: string | null) { await auth(c); const scopedOwnerId = ownerId === "current" ? c.get("user").id : ownerId; let q = admin.from("payments").select("*").order("created_at", { ascending: false }); if (scopedOwnerId) q = q.eq("user_id", scopedOwnerId); if (c.req.query("status")) q = q.eq("status", c.req.query("status")); const { data, error } = await q; if (error) fail(500, "DatabaseError", "No se pudieron cargar los pagos."); return Promise.all((data ?? []).map((row: any) => paymentDto(row))); }
 app.get("/client/domains", async (c) => { await auth(c); let q = admin.from("domains").select("*").eq("user_id", c.get("user").id); if (c.req.query("search")) q = q.ilike("domain_name", `%${c.req.query("search")}%`); const { data, error } = await q; if (error) fail(500, "DatabaseError", "No se pudieron cargar los dominios."); return c.json(await Promise.all((data ?? []).map(domainDto))); });
 app.get("/client/invoices", async (c) => c.json(await invoiceList(c, "current")));
 app.get("/client/payments", async (c) => c.json(await paymentList(c, "current")));
 listRoute("/notifications", "notifications");
 app.get("/admin/payments", async (c) => c.json(await paymentList(c, null)));
 app.get("/admin/invoices", async (c) => c.json(await invoiceList(c, null)));
 app.get("/client/services", async (c) => { await auth(c); let q = admin.from("services").select("*,product:products(name,category,price,currency,active)").eq("user_id", c.get("user").id).order("created_at", { ascending: false }); if (c.req.query("status")) q = q.eq("status", c.req.query("status")); if (c.req.query("search")) q = q.ilike("name", `%${c.req.query("search")}%`); const { data, error } = await q; if (error) fail(500, "DatabaseError", "No se pudieron cargar los servicios."); return c.json((data ?? []).map(serviceDto)); });
 app.get("/admin/renewals", async (c) => { await auth(c); let q = admin.from("renewals").select("*,service:services(*,product:products(name,category,price,currency,active))").order("created_at", { ascending: false }); if (c.req.query("status")) q = q.eq("status", c.req.query("status")); const { data, error } = await q; if (error) fail(500, "DatabaseError", "No se pudieron cargar las renovaciones."); return c.json((data ?? []).map((row: any) => ({ ...serviceDto(row.service ?? {}), renewalId: row.id, invoiceId: row.invoice_id ?? null, renewalStatus: row.status || "PENDING", dueDate: isoOrFallback(row.due_date, row.service?.next_due_date) }))); });
 async function adminServiceMutation(c: any, status: string, renew = false) { await auth(c); const { data: service, error } = await admin.from("services").select("*,product:products(name,category,price,currency,active)").eq("id", c.req.param("id")).maybeSingle(); if (error || !service) fail(404, "NotFound", "No se encontró el servicio."); const cycle = String(service.billing_cycle || "MONTHLY").toUpperCase(); let nextDue = service.next_due_date ? new Date(`${service.next_due_date}T00:00:00Z`) : new Date(); if (renew) { if (["YEARLY", "ANNUAL", "ANNUALLY"].includes(cycle)) nextDue.setUTCFullYear(nextDue.getUTCFullYear() + 1); else nextDue.setUTCMonth(nextDue.getUTCMonth() + 1); } const patch: Record<string, unknown> = { status, updated_at: new Date().toISOString() }; if (renew) patch.next_due_date = nextDue.toISOString().slice(0, 10); const { data, error: updateError } = await admin.from("services").update(patch).eq("id", service.id).select("*,product:products(name,category,price,currency,active)").single(); if (updateError) fail(422, "ServiceError", "No se pudo actualizar el servicio."); return c.json(serviceDto(data)); }
 app.post("/admin/services/:id/renew", async (c) => adminServiceMutation(c, "ACTIVE", true));
 app.post("/admin/services/:id/suspend", async (c) => adminServiceMutation(c, "SUSPENDED"));
 app.post("/admin/services/:id/reactivate", async (c) => adminServiceMutation(c, "ACTIVE"));
app.get("/client/tickets", async (c) => { await auth(c); let q = admin.from("tickets").select("*").eq("user_id", c.get("user").id).order("created_at", { ascending: false }); if (c.req.query("status")) q = q.eq("status", c.req.query("status")); const { data, error } = await q; if (error) fail(500, "DatabaseError", "No se pudieron cargar los tickets."); return c.json(await Promise.all((data ?? []).map((ticket) => ticketDto(c, ticket, false)))); });
app.get("/admin/tickets", async (c) => { await auth(c); let q = admin.from("tickets").select("*").order("created_at", { ascending: false }); if (c.req.query("status")) q = q.eq("status", c.req.query("status")); if (c.req.query("priority")) q = q.eq("priority", c.req.query("priority")); const { data, error } = await q; if (error) fail(500, "DatabaseError", "No se pudieron cargar los tickets."); return c.json(await Promise.all((data ?? []).map((ticket) => ticketDto(c, ticket, false)))); });
function getRoute(path: string, table: string) { app.get(path, async (c) => { await auth(c); const { data, error } = await c.get("db").from(table).select("*").eq("id", c.req.param("id")).maybeSingle(); if (!data) fail(404, "NotFound", "No se encontró el registro solicitado."); return c.json(result(data, error)); }); }
 app.get("/client/services/:id", async (c) => { await auth(c); const { data, error } = await admin.from("services").select("*,product:products(name,category,price,currency,active)").eq("id", c.req.param("id")).eq("user_id", c.get("user").id).maybeSingle(); if (error || !data) fail(404, "NotFound", "No se encontró el servicio o no tienes acceso."); return c.json(serviceDto(data)); });
  app.get("/client/domains/:id", async (c) => { await auth(c); const { data, error } = await admin.from("domains").select("*").eq("id", c.req.param("id")).eq("user_id", c.get("user").id).maybeSingle(); if (error || !data) fail(404, "NotFound", "No se encontró el dominio o no tienes acceso."); return c.json(await domainDto(data)); });
  app.get("/client/invoices/:id", async (c) => { await auth(c); const customerId = customerIdFor(c); const { data, error } = await admin.from("invoices").select("*").eq("id", c.req.param("id")).maybeSingle(); if (error) { console.error("invoice_lookup_error", { invoiceId: c.req.param("id"), customerId, error }); fail(500, "DatabaseError", "No se pudo consultar la factura."); } if (!data || data.user_id !== customerId) fail(404, "NotFound", "No se encontró la factura o no tienes acceso."); return c.json(await invoiceDto(data)); });
app.get("/tickets/:id", async (c) => { await auth(c); const ticket = await ticketForActor(c, c.req.param("id")); return c.json(await ticketDto(c, ticket, true)); });
app.post("/client/tickets", async (c) => { await auth(c); const b = await body(c); if (typeof b.subject !== "string" || !b.subject.trim() || typeof b.message !== "string" || !b.message.trim()) fail(422, "ValidationError", "El asunto y el mensaje son obligatorios."); if (!ticketCategories.includes(b.category)) fail(422, "ValidationError", "La categoría del ticket no es válida."); if (!ticketPriorities.includes(b.priority ?? "MEDIUM")) fail(422, "ValidationError", "La prioridad del ticket no es válida."); if (b.relatedEntityType != null && !relatedEntityTypes.includes(b.relatedEntityType)) fail(422, "ValidationError", "El tipo de entidad relacionada no es válido."); if (b.relatedEntityId != null && !isUuid(b.relatedEntityId)) fail(422, "ValidationError", "El ID de entidad relacionada no es válido."); const db = c.get("db"); const { data: ticket, error } = await db.from("tickets").insert({ user_id: c.get("user").id, subject: b.subject.trim(), category: b.category, priority: b.priority ?? "MEDIUM", related_entity_type: b.relatedEntityType ?? null, related_entity_id: b.relatedEntityId ?? null }).select("*").single(); if (error) fail(422, "TicketError", "No se pudo crear el ticket."); const { error: msgError } = await db.from("ticket_messages").insert({ ticket_id: ticket.id, user_id: c.get("user").id, message: b.message.trim() }); if (msgError) { await admin.from("tickets").delete().eq("id", ticket.id); fail(500, "TicketError", "No se pudo guardar el mensaje inicial."); } return c.json(await ticketDto(c, ticket, true), 201); });
app.post("/tickets/:id/messages", async (c) => { await auth(c); const ticket = await ticketForActor(c, c.req.param("id")); const b = await body(c); const text = typeof b.body === "string" ? b.body : b.message; if (typeof text !== "string" || !text.trim()) fail(422, "ValidationError", "El cuerpo del mensaje no puede estar vacío."); const { data, error } = await admin.from("ticket_messages").insert({ ticket_id: ticket.id, user_id: c.get("user").id, message: text.trim(), internal: false }).select("*").single(); if (error) fail(422, "TicketMessageError", "No se pudo guardar el mensaje."); const nextStatus = isAdmin(c) ? "ANSWERED" : "AWAITING_SUPPORT"; await admin.from("tickets").update({ status: nextStatus, updated_at: new Date().toISOString() }).eq("id", ticket.id); return c.json(await messageDto(data), 201); });
app.post("/tickets/:id/attachments", async (c) => { await auth(c); const ticket = await ticketForActor(c, c.req.param("id")); const form = await c.req.formData(); const file = form.get("file"); if (!(file instanceof File)) fail(422, "ValidationError", "El campo file es obligatorio."); const allowed = ["image/jpeg", "image/png", "image/webp", "application/pdf", "text/plain"]; if (file.size > 10 * 1024 * 1024 || !allowed.includes(file.type)) fail(422, "ValidationError", "El archivo debe ser válido y no superar 10 MB."); const { data: lastMessage } = await admin.from("ticket_messages").select("id").eq("ticket_id", ticket.id).order("created_at", { ascending: false }).limit(1).maybeSingle(); const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_"); const path = `${ticket.user_id}/${ticket.id}/${crypto.randomUUID()}-${safeName}`; const { error: uploadError } = await admin.storage.from("ticket-attachments").upload(path, file, { contentType: file.type, upsert: false }); if (uploadError) fail(500, "StorageError", "No se pudo guardar el adjunto."); const { data: attachment, error } = await admin.from("ticket_attachments").insert({ ticket_id: ticket.id, message_id: lastMessage?.id ?? null, user_id: c.get("user").id, storage_path: path, content_type: file.type, size_bytes: file.size }).select("*").single(); if (error) { await admin.storage.from("ticket-attachments").remove([path]); fail(500, "StorageError", "No se pudo registrar el adjunto."); } await admin.from("tickets").update({ updated_at: new Date().toISOString() }).eq("id", ticket.id); return c.json(await attachmentDto(attachment), 201); });
app.post("/tickets/:id/close", async (c) => { await auth(c); const ticket = await ticketForActor(c, c.req.param("id")); const { data, error } = await admin.from("tickets").update({ status: "CLOSED", updated_at: new Date().toISOString() }).eq("id", ticket.id).select("*").single(); if (error || !data) fail(404, "NotFound", "No se encontró el ticket o no tienes acceso."); return c.json(await ticketDto(c, data, true)); });
app.post("/tickets/:id/reopen", async (c) => { await auth(c); const ticket = await ticketForActor(c, c.req.param("id")); const { data, error } = await admin.from("tickets").update({ status: "OPEN", updated_at: new Date().toISOString() }).eq("id", ticket.id).select("*").single(); if (error || !data) fail(404, "NotFound", "No se encontró el ticket o no tienes acceso."); return c.json(await ticketDto(c, data, true)); });
app.patch("/admin/tickets/:id", async (c) => { await auth(c); const ticket = await ticketForActor(c, c.req.param("id")); const b = await body(c); const patch: Record<string, unknown> = {}; if (b.status !== undefined && b.status !== null) { if (!ticketStatuses.includes(b.status)) fail(422, "ValidationError", "El estado del ticket no es válido."); patch.status = b.status; } if (b.priority !== undefined && b.priority !== null) { if (!ticketPriorities.includes(b.priority)) fail(422, "ValidationError", "La prioridad del ticket no es válida."); patch.priority = b.priority; } if (Object.prototype.hasOwnProperty.call(b, "assignedAgentName")) patch.assigned_agent_name = b.assignedAgentName; if (!Object.keys(patch).length) fail(422, "ValidationError", "No se indicó ningún campo para actualizar."); patch.updated_at = new Date().toISOString(); const { data, error } = await admin.from("tickets").update(patch).eq("id", ticket.id).select("*").single(); if (error) fail(422, "TicketError", "No se pudo actualizar el ticket."); return c.json(await ticketDto(c, data, true)); });
app.post("/notifications/:id/read", async (c) => { await auth(c); const { data, error } = await c.get("db").from("notifications").update({ read: true }).eq("id", c.req.param("id")).select("*").maybeSingle(); if (error || !data) fail(404, "NotFound", "No se encontró la notificación."); return c.json(data); });
app.post("/notifications/read-all", async (c) => { await auth(c); const { error } = await c.get("db").from("notifications").update({ read: true }).eq("user_id", c.get("user").id).eq("read", false); if (error) fail(500, "DatabaseError", "No se pudieron actualizar las notificaciones."); return c.json({ message: "Notificaciones marcadas como leídas." }); });
app.post("/client/orders", async (c) => { await auth(c); const b = await body(c); return sendIdem(c, await idem(c, "client.orders", async () => { const { data, error } = await c.get("db").rpc("create_order", { p_items: b.items, p_billing_ruc: b.billingRuc ?? null, p_billing_company: b.billingCompany ?? null, p_notes: b.notes ?? null }); if (error || !data?.invoiceId) fail(422, "OrderError", "No se pudo generar la orden y factura."); const customerId = customerIdFor(c); const { data: invoice, error: invoiceError } = await admin.from("invoices").select("id,invoice_number,total,currency,status,user_id").eq("id", data.invoiceId).maybeSingle(); if (invoiceError || !invoice || invoice.user_id !== customerId) { console.error("created_invoice_verification_error", { rpcResponse: data, customerId, invoiceError, invoice }); fail(500, "OrderError", "La orden se creó, pero no se pudo verificar la factura."); } return { orderId: String(data.orderId ?? invoice.order_id ?? ""), invoiceId: String(invoice.id), invoiceNumber: String(invoice.invoice_number), total: numberOrFallback(invoice.total, 0), currency: String(invoice.currency || "PEN"), status: String(invoice.status || "PENDING") }; })); });
app.post("/client/services/:id/renew", async (c) => { await auth(c); return sendIdem(c, await idem(c, "client.service.renew", async () => { const { data, error } = await c.get("db").rpc("renew_service", { p_service_id: c.req.param("id") }); if (error) fail(422, "RenewalError", "No se pudo solicitar la renovación."); return data; })); });
app.get("/client/invoices/:id/pdf", async (c) => { await auth(c); const { data, error } = await c.get("db").from("invoices").select("id").eq("id", c.req.param("id")).single(); if (error || !data) fail(404, "NotFound", "No se encontró la factura."); fail(501, "NotImplemented", "La generación PDF requiere habilitar el generador de documentos."); });
app.post("/client/invoices/:id/manual-payment", async (c) => { await auth(c); const form = await c.req.formData(); const file = form.get("voucher"); if (!(file instanceof File) || file.size > 10 * 1024 * 1024 || !["image/jpeg", "image/png", "image/webp"].includes(file.type)) fail(422, "ValidationError", "Adjunta un comprobante JPG, PNG o WEBP de hasta 10 MB."); return sendIdem(c, await idem(c, "client.manual-payment", async () => { const uid = c.get("user").id; const path = `${uid}/${crypto.randomUUID()}-${file.name.replace(/[^a-zA-Z0-9._-]/g, "_")}`; const { error: upError } = await admin.storage.from("vouchers").upload(path, file, { contentType: file.type, upsert: false }); if (upError) fail(500, "StorageError", "No se pudo guardar el comprobante."); const { data, error } = await c.get("db").rpc("submit_manual_payment", { p_invoice_id: c.req.param("id"), p_method_code: form.get("methodCode"), p_amount: Number(form.get("amount")), p_operation_reference: form.get("operationReference"), p_notes: form.get("notes"), p_voucher_path: path }); if (error || !data?.paymentId) fail(422, "PaymentError", "No se pudo registrar el pago para revisión."); const { data: payment, error: paymentError } = await admin.from("payments").select("*").eq("id", data.paymentId).single(); if (paymentError || !payment) fail(500, "PaymentError", "El pago se registró, pero no se pudo cargar su respuesta."); return await paymentDto(payment); })); });
app.get("/admin/providers", async (c) => { await auth(c); const { data, error } = await admin.from("providers").select("id,code,display_name,enabled,config").order("display_name"); if (error) fail(500, "DatabaseError", "No se pudieron cargar los proveedores."); return c.json((data ?? []).map(providerDto)); });
app.post("/admin/providers/:id/actions", async (c) => { await auth(c); const { data, error } = await admin.from("providers").select("*").eq("id", c.req.param("id")).maybeSingle(); if (error || !data) fail(404, "NotFound", "No se encontró el proveedor."); const dto = providerDto(data); if (!dto.connected) fail(501, "ProviderNotConfigured", "El proveedor no tiene credenciales configuradas."); fail(501, "ExternalIntegrationRequired", "La acción requiere una integración externa configurada."); });
app.get("/admin/settings", async (c) => { await auth(c); return c.json(await settingsDto()); });
app.put("/admin/settings", async (c) => { await auth(c); const b = await body(c); const allowed = Object.keys(settingsDefaults); const rows = allowed.filter((key) => Object.prototype.hasOwnProperty.call(b, key)).map((key) => ({ key, value: b[key] ?? settingsDefaults[key as keyof typeof settingsDefaults], updated_by: c.get("user").id })); if (rows.length) { const { error } = await admin.from("settings").upsert(rows, { onConflict: "key" }); if (error) fail(422, "SettingsError", "No se pudo guardar la configuración."); } return c.json(await settingsDto()); });
app.get("/admin/audit-logs", async (c) => { await auth(c); const { data, error } = await admin.from("audit_logs").select("*").order("created_at", { ascending: false }).limit(200); return c.json(result(data ?? [], error)); });
app.get("/admin/dashboard", async (c) => { await auth(c); const { data, error } = await admin.rpc("admin_dashboard"); if (error) fail(500, "DatabaseError", "No se pudo cargar el panel administrativo."); return c.json(data); });
app.post("/admin/payments/:id/review", async (c) => { await auth(c); const b = await body(c); return sendIdem(c, await idem(c, "admin.payment.review", async () => { const { data, error } = await admin.rpc("review_manual_payment", { p_payment_id: c.req.param("id"), p_approved: !!b.approved, p_reason: b.reason ?? null, p_verified_amount: b.verifiedAmount ?? null, p_actor_id: c.get("user").id }); if (error) fail(422, "PaymentReviewError", "No se pudo revisar el pago."); return data; })); });
app.post("/admin/payments/:id/refund", async (c) => { await auth(c); const b = await body(c).catch(() => ({})); const { data: payment, error } = await admin.from("payments").select("*").eq("id", c.req.param("id")).maybeSingle(); if (error || !payment) fail(404, "NotFound", "No se encontró el pago."); const amount = Number(b.amount ?? payment.verified_amount ?? payment.amount); if (!Number.isFinite(amount) || amount <= 0 || amount > Number(payment.amount)) fail(422, "ValidationError", "El monto del reembolso no es válido."); const { data, error: updateError } = await admin.from("payments").update({ status: "REFUNDED", rejection_reason: b.reason ?? null, reviewed_at: new Date().toISOString(), reviewed_by: c.get("user").id }).eq("id", payment.id).select("*").single(); if (updateError) fail(422, "RefundError", "No se pudo registrar el reembolso."); await admin.from("invoices").update({ status: "REFUNDED" }).eq("id", payment.invoice_id); await admin.from("audit_logs").insert({ actor_id: c.get("user").id, action: "PAYMENT_REFUNDED", resource_type: "payment", resource_id: payment.id, old_data: { status: payment.status }, new_data: { status: "REFUNDED", amount, reason: b.reason ?? null } }); return c.json(toCamel(data)); });
app.post("/admin/invoices", async (c) => { await auth(c); const b = await body(c); if (!b.userId || !Array.isArray(b.items) || !b.items.length) fail(422, "ValidationError", "userId e items son obligatorios."); const { data: settings } = await admin.from("settings").select("value").eq("key", "invoicePrefix").maybeSingle(); const prefix = typeof settings?.value === "string" ? settings.value : "F001"; const taxRate = Number(b.taxRatePercent ?? 18); const items = b.items.map((item: any) => ({ description: String(item.description || "Concepto"), quantity: Number(item.quantity ?? 1), unitPrice: Number(item.unitPrice ?? 0), total: Number(item.total ?? Number(item.quantity ?? 1) * Number(item.unitPrice ?? 0)), serviceId: item.serviceId ?? null })); const subtotal = Number(b.subtotal ?? items.reduce((sum: number, item: any) => sum + item.total, 0)); const taxAmount = Number(b.taxAmount ?? Math.round(subtotal * taxRate) / 100); const total = Number(b.total ?? subtotal + taxAmount); const invoiceNumber = `${prefix}-${Date.now()}`; const { data: invoice, error } = await admin.from("invoices").insert({ user_id: b.userId, invoice_number: invoiceNumber, status: "PENDING", subtotal, tax_amount: taxAmount, tax_rate_percent: taxRate, total, currency: b.currency || "PEN", due_date: b.dueDate ?? null, billing_data: b.billingData ?? {} }).select("*").single(); if (error) fail(422, "InvoiceError", "No se pudo crear la factura."); const { error: itemError } = await admin.from("invoice_items").insert(items.map((item: any) => ({ invoice_id: invoice.id, description: item.description, quantity: item.quantity, unit_price: item.unitPrice, total: item.total, service_id: item.serviceId }))); if (itemError) fail(500, "InvoiceError", "La factura se creó, pero no se pudieron guardar sus items."); return c.json(await invoiceDto(invoice), 201); });
app.post("/admin/invoices/:id/credit-note", async (c) => { await auth(c); const b = await body(c); const { data: invoice, error } = await admin.from("invoices").select("*").eq("id", c.req.param("id")).maybeSingle(); if (error || !invoice) fail(404, "NotFound", "No se encontró la factura."); const amount = Number(b.amount ?? invoice.total); if (!Number.isFinite(amount) || amount <= 0 || amount > Number(invoice.total)) fail(422, "ValidationError", "El monto de la nota de crédito no es válido."); const note = { invoice_id: invoice.id, user_id: invoice.user_id, note_number: `NC-${Date.now()}`, reason: String(b.reason || "Nota de crédito"), amount, created_by: c.get("user").id }; const { data, error: noteError } = await admin.from("credit_notes").insert(note).select("*").single(); if (noteError) fail(422, "CreditNoteError", "No se pudo crear la nota de crédito."); await admin.from("audit_logs").insert({ actor_id: c.get("user").id, action: "CREDIT_NOTE_CREATED", resource_type: "invoice", resource_id: invoice.id, new_data: note }); return c.json(toCamel(data), 201); });

async function customerSummary(profile: any) {
  const [services, invoices] = await Promise.all([
    admin.from("services").select("id").eq("user_id", profile.id),
    admin.from("invoices").select("balance_due,status").eq("user_id", profile.id).in("status", ["PENDING", "IN_REVIEW", "PARTIAL", "OVERDUE"]),
  ]);
  if (services.error || invoices.error) fail(500, "DatabaseError", "No se pudo calcular el resumen del cliente.");
  return {
    id: String(profile.id),
    fullName: textOrFallback(profile.full_name, textOrFallback(profile.email, "Cliente")),
    email: textOrFallback(profile.email),
    phone: profile.phone ?? null,
    companyName: profile.company_name ?? null,
    ruc: profile.ruc ?? null,
    billingAddress: billingAddressValue(profile.billing_address),
    status: profile.status || "ACTIVE",
    servicesCount: (services.data ?? []).length,
    pendingBalance: (invoices.data ?? []).reduce((sum: number, invoice: any) => sum + Number(invoice.balance_due ?? 0), 0),
    currency: "PEN",
    discountPercent: Number(profile.discount_percent ?? 0),
    createdAt: profile.created_at ?? null,
  };
}

async function requireCustomer(id: string) {
  const { data, error } = await admin.from("profiles").select("*").eq("id", id).eq("role", "CLIENT").maybeSingle();
  if (error) fail(500, "DatabaseError", "No se pudo consultar el cliente.");
  if (!data) fail(404, "NotFound", "No se encontró el cliente.");
  return data;
}

app.get("/admin/customers", async (c) => {
  await auth(c);
  let q = admin.from("profiles").select("*").eq("role", "CLIENT").order("created_at", { ascending: false });
  if (c.req.query("status")) q = q.eq("status", c.req.query("status"));
  const { data, error } = await q;
  if (error) fail(500, "DatabaseError", "No se pudieron cargar los clientes.");
  const search = c.req.query("search")?.trim().toLowerCase();
  const rows = search ? (data ?? []).filter((p: any) => [p.full_name, p.email, p.company_name, p.ruc].some((v) => String(v ?? "").toLowerCase().includes(search))) : (data ?? []);
  return c.json(await Promise.all(rows.map(customerSummary)));
});

app.post("/admin/customers", async (c) => {
  await auth(c); const b = await body(c);
  if (typeof b.fullName !== "string" || !b.fullName.trim() || typeof b.email !== "string" || !b.email.trim() || typeof b.password !== "string" || b.password.length < 8) fail(422, "ValidationError", "fullName, email y una contraseña de al menos 8 caracteres son obligatorios.");
  if (b.ruc && !/^\d{11}$/.test(b.ruc)) fail(422, "ValidationError", "El RUC debe tener 11 dígitos.");
  const { data: created, error: authError } = await admin.auth.admin.createUser({ email: b.email.trim().toLowerCase(), password: b.password, email_confirm: true, user_metadata: { full_name: b.fullName.trim(), phone: b.phone ?? null, company_name: b.companyName ?? null, ruc: b.ruc ?? null } });
  if (authError || !created.user) fail(409, "CustomerError", "No se pudo crear el cliente; verifica si el correo ya está registrado.");
  const profilePatch = { full_name: b.fullName.trim(), email: created.user.email, phone: b.phone ?? null, company_name: b.companyName ?? null, ruc: b.ruc ?? null, billing_address: "billingAddress" in b ? billingAddressValue(b.billingAddress) : null, status: b.status === "SUSPENDED" ? "SUSPENDED" : "ACTIVE", discount_percent: Number(b.discountPercent ?? 0) };
  if (profilePatch.discount_percent < 0 || profilePatch.discount_percent > 100) fail(422, "ValidationError", "discountPercent debe estar entre 0 y 100.");
  await new Promise((resolve) => setTimeout(resolve, 250));
  const { data: profile, error: profileError } = await admin.from("profiles").update(profilePatch).eq("id", created.user.id).select("*").single();
  if (profileError || !profile) { await admin.auth.admin.deleteUser(created.user.id); fail(500, "CustomerError", "No se pudo crear el perfil del cliente."); }
  return c.json(await customerSummary(profile), 201);
});

app.put("/admin/customers/:id", async (c) => {
  await auth(c); const profile = await requireCustomer(c.req.param("id")); const b = await body(c); const patch: Record<string, unknown> = {};
  for (const [key, column] of Object.entries({ fullName: "full_name", phone: "phone", companyName: "company_name", ruc: "ruc" })) if (key in b) patch[column] = b[key];
  if ("billingAddress" in b) patch.billing_address = billingAddressValue(b.billingAddress);
  if ("status" in b && b.status !== null) { if (!["ACTIVE", "SUSPENDED"].includes(b.status)) fail(422, "ValidationError", "El estado del cliente no es válido."); patch.status = b.status; }
  if ("discountPercent" in b) { const value = Number(b.discountPercent); if (!Number.isFinite(value) || value < 0 || value > 100) fail(422, "ValidationError", "discountPercent debe estar entre 0 y 100."); patch.discount_percent = value; }
  if (b.ruc && !/^\d{11}$/.test(b.ruc)) fail(422, "ValidationError", "El RUC debe tener 11 dígitos.");
  if (b.email && b.email !== profile.email) { const { error } = await admin.auth.admin.updateUserById(profile.id, { email: b.email, email_confirm: true }); if (error) fail(422, "CustomerError", "No se pudo actualizar el correo."); patch.email = b.email; }
  if (!Object.keys(patch).length) return c.json(await customerSummary(profile));
  const { data, error } = await admin.from("profiles").update(patch).eq("id", profile.id).select("*").single(); if (error) fail(422, "CustomerError", "No se pudo actualizar el cliente."); return c.json(await customerSummary(data));
});

app.get("/admin/customers/:id", async (c) => {
  await auth(c);
  const profile = await requireCustomer(c.req.param("id"));
  const [services, invoices, payments, tickets, activity] = await Promise.all([
    admin.from("services").select("*,product:products(name,category,price,currency,active)").eq("user_id", profile.id).order("created_at", { ascending: false }),
    admin.from("invoices").select("*").eq("user_id", profile.id).order("created_at", { ascending: false }),
    admin.from("payments").select("*").eq("user_id", profile.id).order("created_at", { ascending: false }),
    admin.from("tickets").select("*").eq("user_id", profile.id).order("created_at", { ascending: false }),
    admin.from("audit_logs").select("*").eq("resource_id", profile.id).order("created_at", { ascending: false }),
  ]);
  if ([services, invoices, payments, tickets, activity].some((x) => x.error)) fail(500, "DatabaseError", "No se pudo cargar el detalle del cliente.");
  const paymentRows = payments.data ?? [];
  const [summary, methodLabels] = await Promise.all([customerSummary(profile), paymentMethodLabels(paymentRows)]);
  return c.json({
    profile: summary,
    services: (services.data ?? []).map(serviceDto),
    invoices: (invoices.data ?? []).map((invoice) => ({ ...toCamel(invoice), ...invoiceSummaryDto(invoice) })),
    payments: paymentRows.map((payment) => {
      const methodCode = textOrFallback(payment.method_code, "UNKNOWN");
      return {
        ...toCamel(payment),
        id: String(payment.id),
        invoiceId: textOrFallback(payment.invoice_id),
        methodCode,
        methodLabel: textOrFallback(methodLabels.get(methodCode), textOrFallback(payment.method_code, "Método no registrado")),
        amount: numberOrFallback(payment.amount, 0),
        status: textOrFallback(payment.status, "IN_REVIEW"),
        submittedAt: isoOrFallback(payment.submitted_at, payment.created_at),
      };
    }),
    tickets: (tickets.data ?? []).map((ticket) => {
      const id = String(ticket.id);
      const createdAt = isoOrFallback(ticket.created_at, ticket.updated_at);
      return {
        ...toCamel(ticket),
        id,
        code: textOrFallback(ticket.code, `TCK-${id.replaceAll("-", "").slice(0, 8).toUpperCase()}`),
        subject: textOrFallback(ticket.subject, "Sin asunto"),
        category: textOrFallback(ticket.category, "Soporte técnico"),
        priority: textOrFallback(ticket.priority, "MEDIUM"),
        status: textOrFallback(ticket.status, "OPEN"),
        createdAt,
        updatedAt: isoOrFallback(ticket.updated_at, createdAt),
      };
    }),
    activity: (activity.data ?? []).map((event) => ({
      ...toCamel(event),
      id: String(event.id),
      action: textOrFallback(event.action, "UNKNOWN"),
      timestamp: isoOrFallback(event.timestamp, event.created_at),
    })),
  });
});

app.patch("/admin/customers/:id/status", async (c) => { await auth(c); const profile = await requireCustomer(c.req.param("id")); const b = await body(c); if (!["ACTIVE", "SUSPENDED"].includes(b.status)) fail(422, "ValidationError", "El estado debe ser ACTIVE o SUSPENDED."); const { data, error } = await admin.from("profiles").update({ status: b.status, updated_at: new Date().toISOString() }).eq("id", profile.id).select("*").single(); if (error) fail(422, "CustomerError", "No se pudo actualizar el estado."); await admin.from("audit_logs").insert({ actor_id: c.get("user").id, action: "CUSTOMER_STATUS_CHANGED", resource_type: "profile", resource_id: profile.id, old_data: { status: profile.status }, new_data: { status: b.status, reason: b.reason ?? null } }); return c.json(await customerSummary(data)); });

app.post("/admin/customers/:id/discount", async (c) => { await auth(c); const profile = await requireCustomer(c.req.param("id")); const b = await body(c); const value = Number(b.discountPercent); if (!Number.isFinite(value) || value < 0 || value > 100) fail(422, "ValidationError", "discountPercent debe estar entre 0 y 100."); const { data, error } = await admin.from("profiles").update({ discount_percent: value, updated_at: new Date().toISOString() }).eq("id", profile.id).select("*").single(); if (error) fail(422, "CustomerError", "No se pudo actualizar el descuento."); await admin.from("audit_logs").insert({ actor_id: c.get("user").id, action: "CUSTOMER_DISCOUNT_CHANGED", resource_type: "profile", resource_id: profile.id, old_data: { discountPercent: profile.discount_percent ?? 0 }, new_data: { discountPercent: value, reason: b.reason ?? null } }); return c.json(await customerSummary(data)); });

// Remaining mutations require their corresponding transactional RPC/provider integration.
app.all("*", (c) => fail(501, "NotImplemented", "Esta operación requiere configurar su integración transaccional antes de habilitarse."));
Deno.serve(app.fetch);
