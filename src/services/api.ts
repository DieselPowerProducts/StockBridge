import type {
  NotificationsResponse,
  AppVersionStatus,
  AuthSession,
  AuthUser,
  BackordersResponse,
  BrandsResponse,
  BrandProductsResponse,
  EmailTemplate,
  InventoryAuditResponse,
  InventorySheetImport,
  InventorySheetImportDetails,
  InventorySheetData,
  InventorySheetImportsResponse,
  Note,
  NotesBootstrapResponse,
  PackingListReport,
  PriceAuditConfirmation,
  PriceAuditDenial,
  PriceAuditResponse,
  ProductDetails,
  ProductsResponse,
  ShopifyAvailabilityResponse,
  ShopifyAvailabilityModifier,
  ShopifyAvailabilitySyncResponse,
  ShopifyAvailabilityStatus,
  StockCheckBrandResponse,
  StockCheckSort,
  VendorAutoInventorySettings,
  AutoInventoryVendorsResponse,
  VendorContact,
  VendorDetails,
  VendorProductsResponse,
  VendorsResponse
} from "../types";

export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

async function request<T>(url: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    credentials: "same-origin",
    ...options
  });

  if (!response.ok) {
    let message = `Request failed: ${response.status}`;

    try {
      const body = (await response.json()) as { message?: string };

      if (body.message) {
        message = body.message;
      }
    } catch (err) {
      // Keep the status-based message when the response is not JSON.
    }

    throw new ApiError(message, response.status);
  }

  return response.json() as Promise<T>;
}

export async function getCurrentUser(): Promise<AuthSession> {
  try {
    return await request<AuthSession>("/auth/me");
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      return { user: null };
    }

    throw err;
  }
}

export function signInWithGoogle(credential: string) {
  return request<{ user: AuthUser }>("/auth/google", {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ credential })
  });
}

export function signOut() {
  return request<{ ok: boolean }>("/auth/logout", {
    method: "POST"
  });
}

export function getAppVersion() {
  return request<AppVersionStatus>("/status/version");
}

export function getBrands({ page = 1, limit = 30, search = "" } = {}) {
  const params = new URLSearchParams({ page: String(page), limit: String(limit), search });
  return request<BrandsResponse>(`/brands?${params}`);
}

export function getBrandProducts({ brand, page = 1, limit = 30, search = "" }: {
  brand: string;
  page?: number;
  limit?: number;
  search?: string;
}) {
  const params = new URLSearchParams({ brand, page: String(page), limit: String(limit), search });
  return request<BrandProductsResponse>(`/brands/products?${params}`);
}

export function createPackingListReport(input: {
  purchaseOrders: string[];
}) {
  return request<PackingListReport>("/packing-lists/report", {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify(input)
  });
}

export function getUsers() {
  return request<AuthUser[]>("/users");
}

export function getNotifications({
  limit,
  sort,
  unreadOnly = false
}: {
  limit?: number;
  sort?: "newest";
  unreadOnly?: boolean;
} = {}) {
  const params = new URLSearchParams();

  if (limit) {
    params.set("limit", String(limit));
  }

  if (unreadOnly) {
    params.set("unreadOnly", "1");
  }

  if (sort) {
    params.set("sort", sort);
  }

  const query = params.toString();

  return request<NotificationsResponse>(
    query ? `/notifications?${query}` : "/notifications"
  );
}

export function markNotificationRead(id: string) {
  return request<{ updated: number }>(
    `/notifications/${encodeURIComponent(id)}/read`,
    {
      method: "POST"
    }
  );
}

export function getBackorders({
  page,
  limit,
  search
}: {
  page: number;
  limit: number;
  search: string;
}) {
  const params = new URLSearchParams({
    page: String(page),
    limit: String(limit),
    search
  });

  return request<BackordersResponse>(`/backorders?${params.toString()}`);
}

export function getProducts({
  page,
  limit,
  search
}: {
  page: number;
  limit: number;
  search: string;
}) {
  const params = new URLSearchParams({
    page: String(page),
    limit: String(limit),
    search
  });

  return request<ProductsResponse>(`/products?${params.toString()}`);
}

export function getStockCheckProducts({
  page,
  limit,
  search,
  sort,
  referenceDate,
  bypassCache = false
}: {
  page: number;
  limit: number;
  search: string;
  sort: StockCheckSort;
  referenceDate: string;
  bypassCache?: boolean;
}) {
  const params = new URLSearchParams({
    page: String(page),
    limit: String(limit),
    search,
    sort,
    referenceDate
  });

  if (bypassCache) {
    params.set("bypassCache", "1");
  }

  return request<ProductsResponse>(`/products/stock-check?${params.toString()}`);
}

export function getStockCheckBrandGroups(bypassCache = false) {
  const query = bypassCache ? "?bypassCache=1" : "";
  return request<StockCheckBrandResponse>(`/products/stock-check/brands${query}`);
}

export function updateProductStockCheckHidden(sku: string, hidden: boolean) {
  return request<{ sku: string; hiddenFromStockCheck: boolean }>(
    "/products/stock-check/hidden",
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sku, hidden })
    }
  );
}

export function sendBulkVendorStockCheckEmail(input: {
  vendorId: string;
  skus: string[];
  fromDate: string;
  toDate: string;
  includeUndated: boolean;
  to: string;
  subject: string;
  message: string;
}) {
  return request<{ messageId: string; accepted: string[]; skus: string[] }>(
    "/email/vendor-stock-check/bulk",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input)
    }
  );
}

export function getProductDetails(sku: string) {
  const params = new URLSearchParams({
    sku
  });

  return request<ProductDetails>(`/products/details?${params.toString()}`);
}

export function refreshProductDetails(
  sku: string,
  options: { includeWarehouse?: boolean } = {}
) {
  const body: { sku: string; includeWarehouse?: boolean } = { sku };

  if (typeof options.includeWarehouse === "boolean") {
    body.includeWarehouse = options.includeWarehouse;
  }

  return request<ProductDetails>("/products/details/refresh", {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body)
  });
}

export function updateProductFollowUp({
  followUpDate,
  followUpNoEta,
  sku
}: {
  followUpDate: string;
  followUpNoEta?: boolean;
  sku: string;
}) {
  return request<{
    sku: string;
    followUpDate: string;
    followUpNoEta: boolean;
  }>("/products/follow-up", {
    method: "PUT",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ followUpDate, followUpNoEta, sku })
  });
}

export function updateProductBuiltToOrderLeadTime({
  buildToOrderLeadTime,
  sku
}: {
  buildToOrderLeadTime: string;
  sku: string;
}) {
  return request<{
    sku: string;
    buildToOrderLeadTime: string;
  }>("/products/built-to-order-lead-time", {
    method: "PUT",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ buildToOrderLeadTime, sku })
  });
}

export function updateProductVendorStock({
  sku,
  vendorId,
  vendorProductId,
  enabled
}: {
  sku: string;
  vendorId: string;
  vendorProductId: string;
  enabled: boolean;
}) {
  return request<{
    sku: string;
    vendorId: string;
    vendorProductId: string;
    quantity: number;
    enabled: boolean;
  }>("/products/vendor-stock", {
    method: "PUT",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ sku, vendorId, vendorProductId, enabled })
  });
}

export function updateProductVendorBuiltToOrder(input: {
  sku: string;
  vendorId: string;
  vendorProductId: string;
  enabled: boolean;
}) {
  return request<ProductDetails>("/products/vendor-bto", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input)
  });
}

export function updateProductVendorDetails({
  sku,
  vendorId,
  vendorProductId,
  vendorSku,
  productCost
}: {
  sku: string;
  vendorId: string;
  vendorProductId: string;
  vendorSku: string;
  productCost: number;
}) {
  return request<{
    sku: string;
    vendorId: string;
    vendorProductId: string;
    vendorSku: string;
    productCost: number;
  }>("/products/vendor-details", {
    method: "PUT",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      sku,
      vendorId,
      vendorProductId,
      vendorSku,
      productCost
    })
  });
}

export function assignProductVendor({
  sku,
  vendorId
}: {
  sku: string;
  vendorId: string;
}) {
  return request<ProductDetails>("/products/vendors", {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ sku, vendorId })
  });
}

export function getPriceAudits({
  page,
  limit,
  search
}: {
  page: number;
  limit: number;
  search: string;
}) {
  const params = new URLSearchParams({
    page: String(page),
    limit: String(limit),
    search
  });

  return request<PriceAuditResponse>(`/price-audit?${params.toString()}`);
}

export function updateProductVendorAutoInventory({
  sku,
  vendorId,
  vendorProductId,
  enabled
}: {
  sku: string;
  vendorId: string;
  vendorProductId: string;
  enabled: boolean;
}) {
  return request<ProductDetails>("/products/vendor-auto-inventory", {
    method: "PUT",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ sku, vendorId, vendorProductId, enabled })
  });
}

export function getInventoryAudits({
  page,
  limit,
  search
}: {
  page: number;
  limit: number;
  search: string;
}) {
  const params = new URLSearchParams({
    page: String(page),
    limit: String(limit),
    search
  });

  return request<InventoryAuditResponse>(
    `/audits/inventory?${params.toString()}`
  );
}

export function deleteInventoryAudit(auditId: string) {
  return request<{ auditId: string; deleted: number }>(
    `/audits/inventory/${encodeURIComponent(auditId)}`,
    { method: "DELETE" }
  );
}

export function getInventorySheetImports({
  page,
  limit,
  search,
  view
}: {
  page: number;
  limit: number;
  search: string;
  view: "pending" | "history" | "all";
}) {
  const params = new URLSearchParams({
    page: String(page),
    limit: String(limit),
    search,
    view
  });

  return request<InventorySheetImportsResponse>(
    `/inventory-sheet-imports?${params.toString()}`
  );
}

export function getInventorySheetImport(
  importId: string,
  rowPage = 1,
  rowLimit = 100
) {
  const params = new URLSearchParams({
    rowPage: String(rowPage),
    rowLimit: String(rowLimit)
  });

  return request<InventorySheetImportDetails>(
    `/inventory-sheet-imports/${encodeURIComponent(importId)}?${params.toString()}`
  );
}

export function getInventorySheetImportPreview(importId: string) {
  return request<{ availableHeaders: string[]; previewRows: string[][] }>(
    `/inventory-sheet-imports/${encodeURIComponent(importId)}/preview`
  );
}

export function getInventorySheetImportFileUrl(importId: string) {
  return `/inventory-sheet-imports/${encodeURIComponent(importId)}/file`;
}

export function getInventorySheetData({
  importId,
  page,
  limit,
  search
}: {
  importId: string;
  page: number;
  limit: number;
  search: string;
}) {
  const params = new URLSearchParams({
    page: String(page),
    limit: String(limit),
    search
  });

  return request<InventorySheetData>(
    `/inventory-sheet-imports/${encodeURIComponent(importId)}/sheet?${params.toString()}`
  );
}

export function addInventorySheetMissingSkuException(
  importId: string,
  missingSku: { vendorProductId: string; productSku: string }
) {
  return request<{
    audit: InventorySheetImport;
    autoApply: boolean;
    missingSku: InventorySheetImportDetails["missingSkus"][number];
    queued: boolean;
  }>(
    `/inventory-sheet-imports/${encodeURIComponent(importId)}/missing-sku-exception`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(missingSku)
    }
  );
}

export function addAllInventorySheetMissingSkuExceptions(importId: string) {
  return request<{
    audit: InventorySheetImport;
    autoApply: boolean;
    reparsing?: boolean;
    resolvedCount: number;
    queued: boolean;
  }>(
    `/inventory-sheet-imports/${encodeURIComponent(importId)}/missing-sku-exceptions`,
    { method: "POST" }
  );
}

export function approveInventorySheetImport(importId: string) {
  return request<InventorySheetImport & { queued: boolean }>(
    `/inventory-sheet-imports/${encodeURIComponent(importId)}/approve`,
    { method: "POST" }
  );
}

export function rejectInventorySheetImport(importId: string) {
  return request<InventorySheetImport>(
    `/inventory-sheet-imports/${encodeURIComponent(importId)}/reject`,
    { method: "POST" }
  );
}

export function retryInventorySheetImport(importId: string) {
  return request<InventorySheetImport & { queued: boolean; retryMode: string }>(
    `/inventory-sheet-imports/${encodeURIComponent(importId)}/retry`,
    { method: "POST" }
  );
}

export function submitInventorySheetImport(importId: string) {
  return request<InventorySheetImport & { queued: boolean }>(
    `/inventory-sheet-imports/${encodeURIComponent(importId)}/submit`,
    { method: "POST" }
  );
}

export function updateInventorySheetImportMapping(
  importId: string,
  mapping: {
    skuHeader: string;
    inventoryHeader: string;
    subtractiveColumn: string;
    saveToVendor: boolean;
  }
) {
  return request<InventorySheetImport & { queued: boolean; retryMode: string }>(
    `/inventory-sheet-imports/${encodeURIComponent(importId)}/mapping`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(mapping)
    }
  );
}

export function updateInventorySheetImportRowSelection(
  importId: string,
  rowNumber: number,
  selected: boolean
) {
  return request<{
    audit: InventorySheetImport;
    row: InventorySheetImportDetails["rows"][number];
  }>(
    `/inventory-sheet-imports/${encodeURIComponent(importId)}/rows/${rowNumber}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ selected })
    }
  );
}

export function confirmPriceAudit(
  vendorProductId: string,
  newProductCost: number
) {
  return request<PriceAuditConfirmation>(
    `/price-audit/${encodeURIComponent(vendorProductId)}/confirm`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ newProductCost })
    }
  );
}

export function denyPriceAudit(vendorProductId: string) {
  return request<PriceAuditDenial>(
    `/price-audit/${encodeURIComponent(vendorProductId)}/deny`,
    { method: "POST" }
  );
}

export function discontinueProduct(sku: string) {
  return request<ProductDetails>("/shopify/products/discontinue", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sku })
  });
}

export function updateShopifyProductAvailability({
  availability,
  availabilityModifier,
  buildToOrderLeadTime,
  buildToOrderMessage,
  followUpDate,
  productName,
  sku
}: {
  availability: ShopifyAvailabilityStatus;
  availabilityModifier?: ShopifyAvailabilityModifier | "";
  buildToOrderLeadTime?: string;
  buildToOrderMessage?: string;
  followUpDate: string;
  productName?: string;
  sku: string;
}) {
  return request<ShopifyAvailabilityResponse>("/shopify/products/availability", {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      availability,
      availabilityModifier,
      buildToOrderLeadTime,
      buildToOrderMessage,
      followUpDate,
      productName,
      sku
    })
  });
}

export function syncShopifyAvailabilityState({
  cursor,
  first = 250
}: {
  cursor?: string;
  first?: number;
}) {
  return request<ShopifyAvailabilitySyncResponse>(
    "/shopify/products/availability/sync-state",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ cursor, first })
    }
  );
}

export function getVendorContacts(vendorId: string) {
  return request<VendorContact[]>(
    `/vendors/${encodeURIComponent(vendorId)}/contacts`
  );
}

export function setVendorDefaultContact({
  vendorId,
  contactId
}: {
  vendorId: string;
  contactId: string;
}) {
  return request<VendorContact>(
    `/vendors/${encodeURIComponent(vendorId)}/default-contact`,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ contactId })
    }
  );
}

export function getEmailTemplates() {
  return request<EmailTemplate[]>("/email/templates");
}

export function saveEmailTemplate({
  name,
  subject,
  body
}: {
  name: string;
  subject: string;
  body: string;
}) {
  return request<EmailTemplate>("/email/templates", {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ name, subject, body })
  });
}

export function sendVendorStockCheckEmail({
  sku,
  vendorId,
  vendorName,
  to,
  subject,
  body
}: {
  sku: string;
  vendorId: string;
  vendorName: string;
  to: string;
  subject: string;
  body: string;
}) {
  return request<{ messageId: string; accepted: string[]; sku: string }>(
    "/email/vendor-stock-check",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ sku, vendorId, vendorName, to, subject, body })
    }
  );
}

export function importBackorders(formData: FormData) {
  return request<{ message: string; imported: number }>("/import", {
    method: "POST",
    body: formData
  });
}

export function getNotes(sku: string) {
  return request<Note[]>(`/notes/${encodeURIComponent(sku)}`);
}

export function getNotesBootstrap(sku: string) {
  return request<NotesBootstrapResponse>(
    `/notes/${encodeURIComponent(sku)}/bootstrap`
  );
}

export function createNote({ sku, note }: { sku: string; note: string }) {
  return request<Note>("/notes", {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ sku, note })
  });
}

export function deleteNote(id: string) {
  return request<{ deleted: number }>(`/notes/${id}`, {
    method: "DELETE"
  });
}

export function updateNote(id: string, note: string) {
  return request<{ updated: number }>(`/notes/${id}`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ note })
  });
}

export function updateStatus(id: number, status: string) {
  return request<{ updated: number }>(`/status/${id}`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ status })
  });
}

export function getVendors({
  page,
  limit,
  search
}: {
  page: number;
  limit: number;
  search: string;
}) {
  const params = new URLSearchParams({
    page: String(page),
    limit: String(limit),
    search
  });

  return request<VendorsResponse>(`/vendors?${params.toString()}`);
}

export function getVendorProducts({
  vendorId,
  page,
  limit,
  search
}: {
  vendorId: string;
  page: number;
  limit: number;
  search: string;
}) {
  const params = new URLSearchParams({
    page: String(page),
    limit: String(limit),
    search
  });

  return request<VendorProductsResponse>(
    `/vendors/${encodeURIComponent(vendorId)}/products?${params.toString()}`
  );
}

export function updateVendorSettings({
  vendorId,
  builtToOrder,
  buildTime
}: {
  vendorId: string;
  builtToOrder: boolean;
  buildTime: string;
}) {
  return request<VendorDetails>(`/vendors/${encodeURIComponent(vendorId)}/settings`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ builtToOrder, buildTime })
  });
}

export function getVendorAutoInventorySettings(vendorId: string) {
  return request<VendorAutoInventorySettings>(
    `/vendors/${encodeURIComponent(vendorId)}/auto-inventory`
  );
}

export function getAutoInventoryVendors({
  page,
  limit,
  search
}: {
  page: number;
  limit: number;
  search: string;
}) {
  const params = new URLSearchParams({
    page: String(page),
    limit: String(limit),
    search
  });

  return request<AutoInventoryVendorsResponse>(
    `/vendors-auto-inventory?${params.toString()}`
  );
}

export function updateVendorAutoInventorySettings({
  vendorId,
  settings
}: {
  vendorId: string;
  settings: Omit<VendorAutoInventorySettings, "vendorId" | "lastImportedAt">;
}) {
  return request<VendorAutoInventorySettings & { senderScanStatus: "" | "queued" | "unavailable" }>(
    `/vendors/${encodeURIComponent(vendorId)}/auto-inventory`,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(settings)
    }
  );
}
