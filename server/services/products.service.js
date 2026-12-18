const skunexus = require("./skunexus.service");
const catalogService = require("./catalog.service");
const followUpsService = require("./followUps.service");
const inventoryAuditService = require("./inventoryAudit.service");
const shopifyAvailabilityStateService = require("./shopifyAvailabilityState.service");
const shopifyAvailabilityQueueService = require("./shopifyAvailabilityQueue.service");
const stockCheckEmailsService = require("./stockCheckEmails.service");
const stockCheckVisibilityService = require("./stockCheckVisibility.service");
const vendorAutoInventoryProductUpdatesService = require("./vendorAutoInventoryProductUpdates.service");
const vendorAutoInventorySettingsService = require("./vendorAutoInventorySettings.service");
const vendorSettingsService = require("./vendorSettings.service");

const enabledVendorStockQuantity = 999999;
const disabledVendorStockQuantity = 0;
const activeAssignedVendorProductStatus = 1;

function normalizeRequiredString(value, message) {
  const normalized = String(value || "").trim();

  if (!normalized) {
    const error = new Error(message);
    error.statusCode = 400;
    throw error;
  }

  return normalized;
}

async function queueShopifyAvailabilitySync(sku, source) {
  try {
    return await shopifyAvailabilityQueueService.enqueueAvailabilitySync({
      sku,
      source
    });
  } catch (error) {
    const queuedRevision = Number.parseInt(
      error?.availabilityQueueRecord?.revision,
      10
    );

    console.error("Unable to queue Shopify availability sync.", {
      error,
      sku,
      source
    });

    try {
      const shopify = await catalogService.syncShopifyAvailabilityForSkus(
        [sku],
        { source: `queue-publish-fallback:${source}` }
      );

      if (Number(shopify?.failed || 0) > 0) {
        throw new Error(
          `${shopify.failed} Shopify availability fallback update(s) failed.`
        );
      }

      if (Number.isFinite(queuedRevision) && queuedRevision > 0) {
        await shopifyAvailabilityQueueService.removeAvailabilitySync(sku, {
          revision: queuedRevision
        });
      }

      return {
        fallback: true,
        shopify
      };
    } catch (fallbackError) {
      console.error("Unable to run Shopify availability queue fallback.", {
        error: fallbackError,
        sku,
        source
      });
      return null;
    }
  }
}

function cleanPayload(payload) {
  return Object.fromEntries(
    Object.entries(payload).filter(([, value]) => value !== undefined)
  );
}

function optionalNumber(value) {
  if (value === null || value === undefined || value === "") {
    return undefined;
  }

  const numberValue = Number(value);

  return Number.isFinite(numberValue) ? numberValue : undefined;
}

function normalizeStockQuantity(value) {
  const quantity = Number(value);

  return Number.isFinite(quantity) && quantity > 0
    ? enabledVendorStockQuantity
    : disabledVendorStockQuantity;
}

function normalizeProductCost(value) {
  if (value === null || value === undefined || String(value).trim() === "") {
    const error = new Error("Vendor product cost is required.");
    error.statusCode = 400;
    throw error;
  }

  const productCost = Number(value);

  if (!Number.isFinite(productCost) || productCost < 0) {
    const error = new Error("Vendor product cost must be zero or greater.");
    error.statusCode = 400;
    throw error;
  }

  return productCost;
}

function formatCsvValue(value) {
  const normalized = String(value ?? "");

  if (/[",\r\n]/.test(normalized)) {
    return `"${normalized.replace(/"/g, '""')}"`;
  }

  return normalized;
}

function graphqlString(value) {
  return JSON.stringify(String(value || ""));
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function fetchSkuNexusVendorProductAssignment({
  vendorId,
  productId,
  productSku
}) {
  const data = await skunexus.query(`
    query V1Queries {
      vendorProduct {
        grid(
          filter: {
            vendor_id: { operator: eq, value: [${graphqlString(vendorId)}] }
            product: { sku: { operator: eq, value: [${graphqlString(productSku)}] } }
          }
          limit: { size: 25, page: 1 }
        ) {
          rows {
            id
            vendor_id
            product_id
            sku
            label
            quantity
            status
            price
          }
        }
      }
    }
  `);

  return (data?.vendorProduct?.grid?.rows || []).find(
    (row) =>
      String(row?.vendor_id || "") === vendorId &&
      String(row?.product_id || "") === productId
  );
}

async function waitForSkuNexusVendorProductAssignment({
  vendorId,
  productId,
  productSku
}) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const vendorProduct = await fetchSkuNexusVendorProductAssignment({
      vendorId,
      productId,
      productSku
    });

    if (vendorProduct) {
      return vendorProduct;
    }

    await delay(750);
  }

  return null;
}

async function createSkuNexusVendorProduct({
  vendorId,
  productId,
  productSku,
  builtToOrder = false
}) {
  const csvRows = [
    ["product_id", "sku", "quantity", "price", "status"],
    [
      productId,
      productSku,
      builtToOrder ? disabledVendorStockQuantity : enabledVendorStockQuantity,
      0,
      activeAssignedVendorProductStatus
    ]
  ];
  const csv = `${csvRows
    .map((row) => row.map(formatCsvValue).join(","))
    .join("\n")}\n`;

  const result = await skunexus.multipart(
    `/vendors/${encodeURIComponent(vendorId)}/products-import`,
    {
      files: [
        {
          fieldName: "csv",
          filename: "stockbridge-vendor-product.csv",
          contentType: "text/csv",
          content: csv
        }
      ]
    }
  );
  const vendorProduct = await waitForSkuNexusVendorProductAssignment({
    vendorId,
    productId,
    productSku
  });

  if (!vendorProduct) {
    const importedCount = Number(result?.imported_count || 0);
    const error = new Error(
      importedCount > 0
        ? "SKU Nexus accepted the vendor import, but the vendor assignment was not available after refresh."
        : "SKU Nexus did not import this vendor assignment."
    );
    error.statusCode = 502;
    throw error;
  }

  return vendorProduct;
}

async function listProducts(queryParams) {
  return catalogService.listProducts(queryParams);
}

async function listStockCheckProducts(queryParams) {
  return catalogService.listStockCheckProducts(queryParams);
}

async function setProductStockCheckHidden({ sku, hidden }) {
  const safeSku = normalizeRequiredString(sku, 'Product SKU is required.');
  await catalogService.getProductDetails(safeSku);
  const result = await stockCheckVisibilityService.setHidden(safeSku, hidden);
  catalogService.clearCaches();
  return result;
}

async function listStockCheckVendorGroups(queryParams) {
  return catalogService.listStockCheckVendorGroups(queryParams);
}

async function getProductDetails(sku) {
  return catalogService.getProductDetails(sku);
}

async function refreshProductDetails(sku, options = {}) {
  await catalogService.refreshProductBySku(sku, {
    includeWarehouse: options.includeWarehouse !== false
  });
  await catalogService.ensureBackorderFollowUpForSku(sku);
  const details = await catalogService.getProductDetails(sku);

  await queueShopifyAvailabilitySync(
    details.sku || sku,
    "product-details-refresh"
  );

  return details;
}

async function assignProductVendor({ sku, vendorId }) {
  const safeSku = normalizeRequiredString(sku, "Product SKU is required.");
  const safeVendorId = normalizeRequiredString(vendorId, "Vendor ID is required.");
  await shopifyAvailabilityStateService.assertNotDiscontinued(safeSku);

  const [, vendorSettings] = await Promise.all([
    catalogService.getVendorDetails(safeVendorId),
    vendorSettingsService.getVendorSettings(safeVendorId)
  ]);
  await catalogService.refreshProductBySku(safeSku, {
    includeWarehouse: false
  });

  const refreshedProduct = await catalogService.getCatalogProductBySku(safeSku);

  if (!refreshedProduct) {
    const error = new Error("Product not found.");
    error.statusCode = 404;
    throw error;
  }

  let assignedVendorProduct =
    await catalogService.getCatalogVendorProductByVendorAndSku(
      safeVendorId,
      safeSku
    );

  if (!assignedVendorProduct) {
    const productSku = refreshedProduct.sku || safeSku;

    assignedVendorProduct = await createSkuNexusVendorProduct({
      vendorId: safeVendorId,
      productId: refreshedProduct.id,
      productSku,
      builtToOrder: vendorSettings.builtToOrder
    });
  }

  if (!vendorSettings.builtToOrder) {
    await setVendorProductQuantity({
      vendorId: safeVendorId,
      vendorProductId: assignedVendorProduct.id,
      quantity: enabledVendorStockQuantity,
      vendorProduct: assignedVendorProduct
    });
  }

  await catalogService.refreshProductBySku(safeSku, {
    includeWarehouse: false
  });

  if (vendorSettings.builtToOrder && !assignedVendorProduct.built_to_order_disabled) {
    await catalogService.clearBuiltToOrderNoEtas({ sku: safeSku });
  }
  let details = await catalogService.getProductDetails(safeSku);
  let assignedVendor = (details.vendors || []).find(
    (vendor) => vendor.id === safeVendorId
  );

  if (!assignedVendor) {
    const error = new Error(
      "SKU Nexus did not return the assigned vendor after refresh."
    );
    error.statusCode = 502;
    throw error;
  }

  if (!vendorSettings.builtToOrder && Number(assignedVendor.quantity || 0) <= 0) {
    await catalogService.updateCatalogVendorProductQuantity(
      assignedVendor.vendorProductId,
      enabledVendorStockQuantity
    );
    clearProductCaches();
    details = await catalogService.getProductDetails(safeSku);
    assignedVendor = (details.vendors || []).find(
      (vendor) => vendor.id === safeVendorId
    );
  }

  await queueShopifyAvailabilitySync(
    details.sku || safeSku,
    "vendor-assignment"
  );

  return details;
}

async function setProductFollowUp({ sku, followUpDate, followUpNoEta }) {
  await shopifyAvailabilityStateService.assertNotDiscontinued(sku);
  const wantsNoEta = ["1", "true", "yes", "on"].includes(String(followUpNoEta || "").trim().toLowerCase());
  if (wantsNoEta) {
    const details = await catalogService.getProductDetails(sku);
    if (details.vendors.some((vendor) => vendor.stockSource === "vendor" && vendor.builtToOrder)) {
      const error = new Error("Turn off BTO for this product's built-to-order vendors before selecting No ETA.");
      error.statusCode = 409;
      throw error;
    }
  }
  const previous = !wantsNoEta && followUpDate
    ? await followUpsService.getFollowUpInfoForSku(sku)
    : null;
  const result = await followUpsService.setFollowUp({
    sku,
    followUpDate,
    followUpNoEta
  });
  if (previous?.followUpNoEta && !result.followUpNoEta) {
    await shopifyAvailabilityStateService.restoreBuiltToOrderAfterNoEta([result.sku || sku]);
  }

  await inventoryAuditService.clearInventoryAuditsForSku(result.sku || sku);
  await stockCheckEmailsService.clearVendorEmailsForSku(result.sku || sku);
  clearProductCaches();
  await queueShopifyAvailabilitySync(
    result.sku || sku,
    "follow-up-update"
  );
  const parentKitSkus = await catalogService.getParentKitSkusForSku(result.sku || sku);
  for (const parentSku of parentKitSkus) {
    await queueShopifyAvailabilitySync(parentSku, "kit-child-follow-up-update");
  }

  return result;
}

async function setProductBuiltToOrderLeadTime({ sku, buildToOrderLeadTime }) {
  const safeSku = normalizeRequiredString(sku, "Product SKU is required.");
  await shopifyAvailabilityStateService.assertNotDiscontinued(safeSku);
  const savedLeadTime =
    await shopifyAvailabilityStateService.setBuildToOrderLeadTime({
      sku: safeSku,
      buildToOrderLeadTime
    });

  clearProductCaches();
  await queueShopifyAvailabilitySync(safeSku, "build-to-order-lead-time");

  return {
    sku: safeSku,
    buildToOrderLeadTime: savedLeadTime
  };
}

async function setProductVendorStock({
  sku,
  vendorId,
  vendorProductId,
  enabled
}) {
  const safeSku = normalizeRequiredString(sku, "Product SKU is required.");
  const safeVendorId = normalizeRequiredString(vendorId, "Vendor ID is required.");
  const safeVendorProductId = normalizeRequiredString(
    vendorProductId,
    "Vendor product ID is required."
  );

  if (typeof enabled !== "boolean") {
    const error = new Error("Enabled must be true or false.");
    error.statusCode = 400;
    throw error;
  }

  const [product, vendorProduct, vendorSettings] = await Promise.all([
    catalogService.getCatalogProductBySku(safeSku),
    catalogService.getCatalogVendorProductById(safeVendorProductId),
    vendorSettingsService.getVendorSettings(safeVendorId)
  ]);

  if (!product) {
    const error = new Error("Product not found.");
    error.statusCode = 404;
    throw error;
  }

  if (!vendorProduct) {
    const error = new Error("Vendor product not found.");
    error.statusCode = 404;
    throw error;
  }

  if (
    vendorProduct.vendor_id !== safeVendorId ||
    vendorProduct.product_id !== product.id
  ) {
    const error = new Error("Vendor product does not match this product.");
    error.statusCode = 409;
    throw error;
  }

  if (vendorSettings.builtToOrder && !vendorProduct.built_to_order_disabled) {
    const error = new Error(
      "Built-to-order vendors cannot have manual stock overrides."
    );
    error.statusCode = 409;
    throw error;
  }

  const quantity = enabled
    ? enabledVendorStockQuantity
    : disabledVendorStockQuantity;
  const result = await setVendorProductQuantity({
    vendorId: safeVendorId,
    vendorProductId: safeVendorProductId,
    quantity,
    vendorProduct
  });
  await catalogService.ensureBackorderFollowUpForSku(product.sku || safeSku);

  return {
    ...result,
    sku: product.sku || safeSku,
    enabled
  };
}

async function setProductVendorDetails({
  sku,
  vendorId,
  vendorProductId,
  vendorSku,
  productCost
}) {
  const safeSku = normalizeRequiredString(sku, "Product SKU is required.");
  await shopifyAvailabilityStateService.assertNotDiscontinued(safeSku);
  const safeVendorId = normalizeRequiredString(vendorId, "Vendor ID is required.");
  const safeVendorProductId = normalizeRequiredString(
    vendorProductId,
    "Vendor product ID is required."
  );
  const safeVendorSku = normalizeRequiredString(
    vendorSku,
    "Vendor SKU is required."
  );
  const safeProductCost = normalizeProductCost(productCost);
  const [product, vendorProduct] = await Promise.all([
    catalogService.getCatalogProductBySku(safeSku),
    catalogService.getCatalogVendorProductById(safeVendorProductId)
  ]);

  if (!product) {
    const error = new Error("Product not found.");
    error.statusCode = 404;
    throw error;
  }

  if (!vendorProduct) {
    const error = new Error("Vendor product not found.");
    error.statusCode = 404;
    throw error;
  }

  if (
    vendorProduct.vendor_id !== safeVendorId ||
    vendorProduct.product_id !== product.id
  ) {
    const error = new Error("Vendor product does not match this product.");
    error.statusCode = 409;
    throw error;
  }

  const payload = cleanPayload({
    product_id: vendorProduct.product_id,
    sku: safeVendorSku,
    label: vendorProduct.label || safeVendorSku,
    quantity: optionalNumber(vendorProduct.quantity) ?? disabledVendorStockQuantity,
    price: safeProductCost,
    status: optionalNumber(vendorProduct.status)
  });

  await skunexus.rest(
    `/vendors/${encodeURIComponent(safeVendorId)}/products/${encodeURIComponent(
      safeVendorProductId
    )}`,
    {
      method: "PUT",
      body: payload
    }
  );

  try {
    await catalogService.updateCatalogVendorProductDetails(safeVendorProductId, {
      vendorSku: safeVendorSku,
      productCost: safeProductCost
    });
  } catch (error) {
    console.error(
      "Unable to update the local catalog after a successful SKU Nexus vendor details update.",
      error
    );
  }
  clearProductCaches();

  return {
    sku: product.sku || safeSku,
    vendorId: safeVendorId,
    vendorProductId: safeVendorProductId,
    vendorSku: safeVendorSku,
    productCost: safeProductCost
  };
}

async function setProductVendorAutoInventory({
  sku,
  vendorId,
  vendorProductId,
  enabled
}) {
  const safeSku = normalizeRequiredString(sku, "Product SKU is required.");
  await shopifyAvailabilityStateService.assertNotDiscontinued(safeSku);
  const safeVendorId = normalizeRequiredString(vendorId, "Vendor ID is required.");
  const safeVendorProductId = normalizeRequiredString(
    vendorProductId,
    "Vendor product ID is required."
  );

  if (typeof enabled !== "boolean") {
    const error = new Error("Enabled must be true or false.");
    error.statusCode = 400;
    throw error;
  }

  const [product, vendorProduct] = await Promise.all([
    catalogService.getCatalogProductBySku(safeSku),
    catalogService.getCatalogVendorProductById(safeVendorProductId)
  ]);

  if (!product) {
    const error = new Error("Product not found.");
    error.statusCode = 404;
    throw error;
  }

  if (!vendorProduct) {
    const error = new Error("Vendor product not found.");
    error.statusCode = 404;
    throw error;
  }

  if (
    vendorProduct.vendor_id !== safeVendorId ||
    vendorProduct.product_id !== product.id
  ) {
    const error = new Error("Vendor product does not match this product.");
    error.statusCode = 409;
    throw error;
  }

  await vendorAutoInventorySettingsService.setSkuException(
    safeVendorId,
    [
      product.sku || safeSku,
      vendorProduct.product_sku,
      vendorProduct.sku,
      vendorProduct.label
    ],
    !enabled
  );

  await vendorAutoInventorySettingsService.setMissingSheetSkuException(
    safeVendorId,
    [
      product.sku || safeSku,
      vendorProduct.product_sku,
      vendorProduct.sku,
      vendorProduct.label
    ],
    false
  );

  if (!enabled) {
    await vendorAutoInventoryProductUpdatesService.deleteUpdatesForVendorProductIds([
      safeVendorProductId
    ]);
  }

  clearProductCaches();

  return catalogService.getProductDetails(product.sku || safeSku);
}

async function setProductVendorMissingSheetException({
  sku,
  vendorId,
  vendorProductId
}) {
  const safeSku = normalizeRequiredString(sku, "Product SKU is required.");
  const safeVendorId = normalizeRequiredString(vendorId, "Vendor ID is required.");
  const safeVendorProductId = normalizeRequiredString(
    vendorProductId,
    "Vendor product ID is required."
  );
  const [product, vendorProduct] = await Promise.all([
    catalogService.getCatalogProductBySku(safeSku),
    catalogService.getCatalogVendorProductById(safeVendorProductId)
  ]);

  if (!product || !vendorProduct) {
    const error = new Error(product ? "Vendor product not found." : "Product not found.");
    error.statusCode = 404;
    throw error;
  }

  if (
    vendorProduct.vendor_id !== safeVendorId ||
    vendorProduct.product_id !== product.id
  ) {
    const error = new Error("Vendor product does not match this product.");
    error.statusCode = 409;
    throw error;
  }

  const skuValues = [
    product.sku || safeSku,
    vendorProduct.product_sku,
    vendorProduct.sku,
    vendorProduct.label
  ];
  await vendorAutoInventorySettingsService.setSkuException(
    safeVendorId,
    skuValues,
    false
  );
  await vendorAutoInventorySettingsService.setMissingSheetSkuException(
    safeVendorId,
    skuValues,
    true
  );
  await vendorAutoInventoryProductUpdatesService.deleteUpdatesForVendorProductIds([
    safeVendorProductId
  ]);
  clearProductCaches();
}

async function setProductVendorMissingSheetExceptions({ vendorId, missingSkus }) {
  const safeVendorId = normalizeRequiredString(vendorId, "Vendor ID is required.");
  const normalizedMissingSkus = (missingSkus || [])
    .map((missingSku) => ({
      vendorProductId: String(missingSku?.vendorProductId || "").trim(),
      productSku: String(missingSku?.productSku || "").trim(),
      vendorSku: String(missingSku?.vendorSku || "").trim()
    }))
    .filter((missingSku) => missingSku.vendorProductId && missingSku.productSku);

  if (normalizedMissingSkus.length === 0) {
    const error = new Error("At least one missing product SKU is required.");
    error.statusCode = 400;
    throw error;
  }

  await vendorAutoInventorySettingsService.setMissingSheetSkuExceptions(
    safeVendorId,
    normalizedMissingSkus.map((missingSku) => [
      missingSku.productSku,
      missingSku.vendorSku
    ]),
    true
  );
  await vendorAutoInventoryProductUpdatesService.deleteUpdatesForVendorProductIds(
    normalizedMissingSkus.map((missingSku) => missingSku.vendorProductId)
  );
  clearProductCaches();

  return normalizedMissingSkus.length;
}

async function setVendorProductQuantity({
  vendorId,
  vendorProductId,
  quantity,
  vendorProduct = null
}) {
  const safeVendorId = normalizeRequiredString(vendorId, "Vendor ID is required.");
  const safeVendorProductId = normalizeRequiredString(
    vendorProductId,
    "Vendor product ID is required."
  );
  const safeQuantity = normalizeStockQuantity(quantity);

  const [resolvedVendorProduct, vendorSettings] = await Promise.all([
    vendorProduct || catalogService.getCatalogVendorProductById(safeVendorProductId),
    vendorSettingsService.getVendorSettings(safeVendorId)
  ]);

  if (!resolvedVendorProduct) {
    const error = new Error("Vendor product not found.");
    error.statusCode = 404;
    throw error;
  }

  if (resolvedVendorProduct.vendor_id !== safeVendorId) {
    const error = new Error("Vendor product does not match this vendor.");
    error.statusCode = 409;
    throw error;
  }

  if (vendorSettings.builtToOrder && !resolvedVendorProduct.built_to_order_disabled) {
    const error = new Error(
      "Built-to-order vendors cannot have manual stock overrides."
    );
    error.statusCode = 409;
    throw error;
  }

  await shopifyAvailabilityStateService.assertNotDiscontinued(
    resolvedVendorProduct.product_sku || resolvedVendorProduct.sku
  );
  const productSku =
    resolvedVendorProduct.sku ||
    resolvedVendorProduct.product_sku ||
    resolvedVendorProduct.label ||
    "";
  const payload = cleanPayload({
    product_id: resolvedVendorProduct.product_id,
    sku: productSku,
    label: resolvedVendorProduct.label || productSku,
    quantity: safeQuantity,
    price: optionalNumber(resolvedVendorProduct.price),
    status: optionalNumber(resolvedVendorProduct.status)
  });

  await skunexus.rest(
    `/vendors/${encodeURIComponent(safeVendorId)}/products/${encodeURIComponent(
      safeVendorProductId
    )}`,
    {
      method: "PUT",
      body: payload
    }
  );

  try {
    const updatedVendorProduct =
      await catalogService.updateCatalogVendorProductQuantity(
        safeVendorProductId,
        safeQuantity
      );

    if (!updatedVendorProduct) {
      console.warn(
        "Catalog vendor product was not found after a successful SKU Nexus stock update.",
        {
          sku: productSku,
          vendorId: safeVendorId,
          vendorProductId: safeVendorProductId
        }
      );
    }
  } catch (error) {
    console.error(
      "Unable to update the local catalog vendor product after a successful SKU Nexus stock update.",
      error
    );
  }

  clearProductCaches();
  const updatedSku = resolvedVendorProduct.product_sku || productSku;
  await queueShopifyAvailabilitySync(
    updatedSku,
    "vendor-inventory-update"
  );
  const parentKitSkus = await catalogService.getParentKitSkusForSku(updatedSku);
  for (const parentSku of parentKitSkus) {
    await queueShopifyAvailabilitySync(parentSku, "kit-child-inventory-update");
  }

  return {
    sku: updatedSku,
    vendorId: safeVendorId,
    vendorProductId: safeVendorProductId,
    quantity: safeQuantity,
    enabled: safeQuantity > 0
  };
}

function clearProductCaches() {
  catalogService.clearCaches();
}

async function setProductVendorBuiltToOrder({ sku, vendorId, vendorProductId, enabled }) {
  const safeSku = normalizeRequiredString(sku, "Product SKU is required.");
  const safeVendorId = normalizeRequiredString(vendorId, "Vendor ID is required.");
  const safeVendorProductId = normalizeRequiredString(vendorProductId, "Vendor product ID is required.");
  if (typeof enabled !== "boolean") {
    const error = new Error("Enabled must be true or false.");
    error.statusCode = 400;
    throw error;
  }
  const details = await catalogService.getProductDetails(safeSku);
  if (details.shopifyAvailabilityStatus === "discontinued") {
    throw Object.assign(new Error("This SKU is permanently discontinued."), { statusCode: 409 });
  }
  const vendor = details.vendors.find((item) =>
    item.stockSource === "vendor" && item.id === safeVendorId &&
    item.vendorProductId === safeVendorProductId
  );
  if (!vendor?.vendorBuiltToOrder) {
    const error = new Error("Choose an active built-to-order vendor assigned to this product.");
    error.statusCode = 409;
    throw error;
  }
  await catalogService.setVendorProductBuiltToOrder(safeVendorProductId, enabled);
  if (enabled) {
    await catalogService.clearBuiltToOrderNoEtas({ sku: details.sku });
    await shopifyAvailabilityStateService.restoreBuiltToOrderAfterNoEta([details.sku]);
  } else {
    await shopifyAvailabilityStateService.restoreBackorderAfterVendorBtoOff(details.sku);
  }
  clearProductCaches();
  await queueShopifyAvailabilitySync(details.sku, "vendor-product-bto");
  return catalogService.getProductDetails(safeSku);
}

module.exports = {
  setProductVendorBuiltToOrder,
  assignProductVendor,
  clearProductCaches,
  getProductDetails,
  listProducts,
  listStockCheckProducts,
  setProductStockCheckHidden,
  listStockCheckVendorGroups,
  refreshProductDetails,
  setProductBuiltToOrderLeadTime,
  setProductFollowUp,
  setProductVendorAutoInventory,
  setProductVendorMissingSheetException,
  setProductVendorMissingSheetExceptions,
  setProductVendorDetails,
  setProductVendorStock,
  setVendorProductQuantity,
  _test: {
    queueShopifyAvailabilitySync
  }
};
