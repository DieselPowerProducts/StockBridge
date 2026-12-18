const test = require("node:test");
const assert = require("node:assert/strict");
const skunexus = require("./skunexus.service");
const inventory = require("./skuNexusDiscontinuation.service");
const state = require("./shopifyAvailabilityState.service");
const shopify = require("./shopify.service");
const queue = require("./shopifyAvailabilityQueue.service");
const catalog = require("./catalog.service");

const sku = "BDS-55371+98224016(x2)";
const product = { sku, id: "product-1" };
const other = { sku: "BDS-5537198224016x2", id: "product-2" };
const po = {
  id: "po-1", label: "0078123", vendor_id: "vendor-2", state: "active",
  relatedOrder: null, allRelatedOrders: []
};
const stock = {
  id: "stock-1", product, location: { warehouse: { label: "DPP Warehouse" } },
  qty: "0", qty_available: 0
};

function grid(rows, totalSize = rows.length) {
  return { rows, totalSize };
}

function mockInventory(t, options = {}) {
  return t.mock.method(skunexus, "query", async (query) => {
    if (query.includes("DiscontinuationVendors")) {
      return {
        product: { grid: options.product || grid([product]) },
        vendorProduct: { grid: options.vendors || grid([
          { id: "vp1", vendor_id: "vendor-1", product_id: product.id, quantity: 999999 },
          { id: "vp2", vendor_id: "vendor-2", product_id: product.id, quantity: 0 }
        ]) }
      };
    }
    if (query.includes("DiscontinuationOrders")) {
      if (options.rejectVendorFilter && query.includes("vendor_id:")) {
        throw new Error("Field vendor_id is not defined by the purchase order filter.");
      }
      return { purchaseOrder: { grid: options.orders || grid([]) } };
    }
    if (query.includes("DiscontinuationLines")) {
      const purchaseOrder = {};
      for (const [, alias, id] of query.matchAll(/(item\d+): details\(id: "([^"]+)"/g)) {
        const lineItems = options.lines?.(id, query) || grid([{ id: "l1", product }]);
        purchaseOrder[alias] = { id, lineItems };
      }
      return { purchaseOrder };
    }
    if (query.includes("DiscontinuationWarehouse")) {
      return { stock: { stocksGrid: options.stock || grid([stock]) } };
    }
    assert.fail("Unexpected SKU Nexus request");
  });
}

test("checks all assigned vendors, active stock POs only, and physical Qty last", async (t) => {
  const calls = mockInventory(t, {
    orders: grid([
      { ...po, id: "customer", relatedOrder: { label: "101525" } },
      { ...po, id: "secondary", allRelatedOrders: [{ label: "101526" }] },
      { ...po, id: "closed", state: "closed" },
      { ...po, id: "wrongVendor", vendor_id: "vendor-3" },
      { ...po, id: "differentSku", label: "0078124" },
      { ...po, state: "Active", relatedOrder: { label: " " } }
    ]),
    lines: (id) => grid([{ id: "l1", product: id === po.id ? product : other }]),
    stock: grid([{ ...stock, qty: 5 }, { ...stock, id: "stock-2", qty: "55" }])
  });
  assert.deepEqual(await inventory.checkDiscontinuation(sku, product.id), {
    warehouseQty: 60, stockOrders: ["0078123"]
  });
  const queries = calls.mock.calls.map(({ arguments: [query] }) => query);
  assert.ok(queries[0].includes(sku));
  assert.match(queries[1], /vendor_id:.*"vendor-1","vendor-2"/);
  assert.match(queries[1], /state:.*"active"/);
  const batches = queries.filter((q) => q.includes("DiscontinuationLines"));
  assert.equal(batches.length, 1);
  assert.equal(batches[0].match(/details\(/g).length, 2);
  assert.match(queries.at(-1), /DPP Warehouse/);
  assert.doesNotMatch(queries.at(-1), /qty_available/);
});

test("a PO line beyond page one blocks an unassigned SKU with no warehouse rows", async (t) => {
  const requests = mockInventory(t, {
    vendors: grid([]), orders: grid([po]), stock: grid([]),
    lines: (_, query) => query.includes("page: 1")
      ? grid(Array.from({ length: 250 }, (_, i) => ({ id: String(i), product: other })), 251)
      : grid([{ id: "last", product }], 251)
  });
  assert.deepEqual(await inventory.checkDiscontinuation(sku, product.id), {
    warehouseQty: 0, stockOrders: ["0078123"]
  });
  assert.doesNotMatch(requests.mock.calls[1].arguments[0], /vendor_id:/);
});

test("a rejected vendor filter still checks active POs scoped to assigned vendors", async (t) => {
  mockInventory(t, {
    rejectVendorFilter: true,
    orders: grid([po, { ...po, id: "po-2", vendor_id: "other", label: "0078124" }])
  });
  assert.deepEqual((await inventory.checkDiscontinuation(sku, product.id)).stockOrders, [po.label]);
});

for (const [description, options] of [
  ["unknown product", { product: grid([]) }],
  ["changed product ID", { product: grid([{ sku, id: "replacement" }]) }],
  ["missing vendor response", { vendors: {} }],
  ["missing PO page", { orders: grid([], 2) }],
  ["missing Order Number field", { orders: grid([{ ...po, relatedOrder: undefined }]) }],
  ["unreadable line", { orders: grid([po]), lines: () => grid([{ id: "bad" }]) }],
  ["incomplete lines", { orders: grid([po]), lines: () => grid([], 1) }],
  ["missing Qty", { stock: grid([{ ...stock, qty: null }]) }],
  ["negative Qty", { stock: grid([{ ...stock, qty: -5 }]) }],
  ["duplicate stock rows", { stock: grid([stock, stock]) }],
  ["truncated warehouse result", { stock: {} }]
]) {
  test(`fails closed on ${description}`, async (t) => {
    mockInventory(t, options);
    await assert.rejects(inventory.checkDiscontinuation(sku, product.id));
  });
}

function workflow(t) {
  const neon = require("../db/neon");
  const path = require.resolve("./productDiscontinuation.service");
  const previous = require.cache[path];
  const queries = [];
  const sql = async (s, ...args) => {
    const query = s.join("?");
    queries.push({ query, args });
    if (query.includes("INSERT INTO pending")) return [{ sku }];
    if (query.includes("RETURNING sku, product_id")) return [{ sku, product_id: product.id }];
    if (query.includes("SELECT sku FROM pending")) return [{ sku }];
    return [];
  };
  t.mock.method(neon, "getSql", () => sql);
  t.mock.method(catalog, "getCatalogProductBySku", async () => product);
  t.mock.method(catalog, "getProductDetails", async () => product);
  t.mock.method(catalog, "getParentKitSkusForSku", async () => ["KIT"]);
  t.mock.method(state, "isDiscontinued", async () => false);
  const save = t.mock.method(state, "setAvailabilityStatuses", async () => []);
  const clear = t.mock.method(queue, "removeAvailabilitySync", async () => {});
  const parent = t.mock.method(queue, "enqueueAvailabilitySync", async () => {});
  const write = t.mock.method(shopify, "discontinueProductAvailability", async () => {});
  delete require.cache[path];
  const service = require(path);
  t.after(() => { require.cache[path] = previous; });
  return { service, queries, write, save, clear, parent };
}

test("a stock order closes into 60 on hand, then sells down to zero two months later", async (t) => {
  const { service, queries, write, save, clear, parent } = workflow(t);
  const results = [
    { warehouseQty: 0, stockOrders: ["0078123"] },
    { warehouseQty: 60, stockOrders: [] },
    { warehouseQty: 0, stockOrders: [] }
  ];
  t.mock.method(inventory, "checkDiscontinuation", async () => {
    assert.ok(queries.some(({ query }) => query.includes("INSERT INTO pending")));
    return results.shift();
  });
  await service.requestDiscontinuation(sku);
  assert.equal(write.mock.callCount(), 0);
  assert.equal(await service.processDiscontinuation(sku, "2026-09-01"), "pending");
  assert.equal(write.mock.callCount(), 0);
  assert.equal(save.mock.callCount(), 0);
  assert.equal(clear.mock.callCount(), 0);
  assert.equal(await service.processDiscontinuation(sku, "2026-11-01"), "discontinued");
  assert.equal(write.mock.callCount(), 1);
  assert.deepEqual(write.mock.calls[0].arguments, [sku]);
  assert.deepEqual(save.mock.calls[0].arguments[0], [{ sku, availability: "discontinued" }]);
  assert.deepEqual(clear.mock.calls[0].arguments, [sku]);
  assert.equal(parent.mock.calls[0].arguments[0].sku, "KIT");
  assert.match(queries.at(-1).query, /DELETE FROM pending/);
});

test("zero on hand and no stock orders discontinues immediately even with vendor quantity", async (t) => {
  const { service, write } = workflow(t);
  mockInventory(t);
  await service.requestDiscontinuation(sku);
  assert.equal(write.mock.callCount(), 1);
});

test("failed inventory reads and failed Shopify verification remain pending for nightly retry", async (t) => {
  const { service, write, save, queries } = workflow(t);
  t.mock.method(console, "error", () => {});
  const check = t.mock.method(inventory, "checkDiscontinuation", async () => { throw new Error("timeout"); });
  assert.equal(await service.processDiscontinuation(sku), "failed");
  assert.equal(write.mock.callCount(), 0);
  check.mock.mockImplementation(async () => ({ warehouseQty: 0, stockOrders: [] }));
  write.mock.mockImplementation(async () => { throw new Error("read-back mismatch"); });
  assert.equal(await service.processDiscontinuation(sku, "2026-11-01"), "failed");
  assert.equal(save.mock.callCount(), 0);
  assert.equal(queries.some(({ query }) => query.includes("DELETE FROM pending")), false);
  const publish = t.mock.method(require("./shopifyAvailabilityEvents.service"),
    "publishDiscontinuationCheck", async () => {});
  const result = await service.scheduleNightlyChecks();
  assert.deepEqual(publish.mock.calls[0].arguments[0], { sku, night: result.night });
});

test("terminal state wins over vendor stock and cannot make a kit available", () => {
  const kit = { id: "kit", sku: "KIT", is_kit: true, relatedProduct: [{ sku, qty: 1 }] };
  const products = new Map([[sku, { ...product, qty_available: 60 }], ["KIT", kit]]);
  const vendors = catalog._test.buildProductVendorAvailability([]);
  const statuses = new Map([[sku, "discontinued"]]);
  const availability = (key) => catalog._test.getEffectiveAvailability(
    key, products, vendors, new Map(), new Set(), statuses
  );
  assert.equal(availability(sku), "Discontinued");
  assert.equal(availability("KIT"), "Backorder");
  assert.equal(catalog._test.getEffectiveQtyAvailable(
    sku, products, new Map(), new Set(), vendors, statuses
  ), 0);
  assert.equal(catalog._test.mapProductAvailabilityToShopifyStatus(
    { availability: "Available" }, "discontinued"
  ), "discontinued");
});

test("stock changes stop before SKU Nexus or Shopify when a SKU is locked", async (t) => {
  const products = require("./products.service");
  const blocked = t.mock.method(state, "assertNotDiscontinued", async () => {
    throw Object.assign(new Error("Permanently discontinued"), { statusCode: 409 });
  });
  const write = t.mock.method(skunexus, "rest", async () => {});
  const fetch = t.mock.method(global, "fetch", async () => {});
  t.mock.method(require("./vendorSettings.service"), "getVendorSettings", async () => ({}));
  await assert.rejects(products.setVendorProductQuantity({
    vendorId: "v", vendorProductId: "vp", quantity: 999999,
    vendorProduct: { vendor_id: "v", product_sku: sku, sku: "different-vendor-sku" }
  }), { statusCode: 409 });
  await assert.rejects(shopify.updateProductAvailability({ sku, availability: "in_stock" }), { statusCode: 409 });
  assert.deepEqual(blocked.mock.calls.map((call) => call.arguments[0]), [sku, sku]);
  assert.equal(write.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("the nightly cron requires the cron secret and publishes only pending SKUs", async (t) => {
  const original = process.env.CRON_SECRET;
  process.env.CRON_SECRET = "test-cron";
  t.after(() => {
    if (original === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = original;
  });
  workflow(t);
  const publish = t.mock.method(require("./shopifyAvailabilityEvents.service"),
    "publishDiscontinuationCheck", async () => {});
  const cron = require("../../api/cron/product-discontinuations");
  const res = { status(code) { this.code = code; return this; }, json(data) { this.data = data; } };
  await cron({ method: "GET", headers: {} }, res);
  assert.equal(res.code, 401);
  assert.equal(publish.mock.callCount(), 0);
  await cron({ method: "GET", headers: { authorization: "Bearer test-cron" } }, res);
  assert.equal(res.code, 200);
  assert.equal(res.data.queued, 1);
  assert.deepEqual(publish.mock.calls[0].arguments[0], { sku, night: res.data.night });
  const config = require("../../vercel.json");
  assert.equal(config.crons.find((job) => job.path === "/api/cron/product-discontinuations").schedule, "10 9 * * *");
});

function mockShopify(t, handle) {
  const env = {
    SHOPIFY_CLIENT_ID2: "client-test",
    SHOPIFY_CLIENT_SECRET2: "secret-test",
    SHOPIFY_STORE_DOMAIN: "test.myshopify.com"
  };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  t.mock.method(global, "fetch", async (url, init) => {
    if (url.endsWith("/admin/oauth/access_token")) {
      return Response.json({ access_token: "token", expires_in: 3600 });
    }
    const { query, variables } = JSON.parse(init.body);
    return Response.json({ data: handle(query, variables) });
  });
}

test("only the availability field changes on exact Shopify SKU matches across pages", async (t) => {
  const writes = [];
  mockShopify(t, (query, variables) => {
    if (query.includes("DiscontinuationVariants")) {
      assert.ok(variables.query.includes(sku.toUpperCase()));
      return { productVariants: {
        nodes: variables.after ? [{ id: "v2", sku, productAvailability: null }] : [
          { id: "v1", sku: sku.toLowerCase(), productAvailability: { value: "In Stock", compareDigest: "hash" } },
          { id: "other", sku: other.sku, productAvailability: null }
        ],
        pageInfo: { hasNextPage: !variables.after, endCursor: "next" }
      } };
    }
    if (query.includes("SetProductMetafields")) {
      writes.push(...variables.metafields);
      return { metafieldsSet: { metafields: variables.metafields, userErrors: [] } };
    }
    assert.match(query, /VariantAvailabilityMetafields/);
    return { nodes: variables.variantIds.map((id) => ({ id, productAvailability: { value: "Discontinued" } })) };
  });
  await shopify.discontinueProductAvailability(sku);
  assert.deepEqual(writes, ["v1", "v2"].map((ownerId, i) => ({
    ownerId, namespace: "custom", key: "product_availability", type: "single_line_text_field",
    value: "Discontinued", compareDigest: i === 0 ? "hash" : null
  })));
});

test("existing Shopify Discontinued values prevent all writes, even across duplicate SKUs", async (t) => {
  mockShopify(t, (query) => {
    assert.match(query, /query DiscontinuationVariants/);
    return { productVariants: {
      nodes: [{ id: "one", sku, productAvailability: null },
        { id: "two", sku, productAvailability: { value: " DISCONTINUED " } }],
      pageInfo: { hasNextPage: false }
    } };
  });
  await shopify.discontinueProductAvailability(sku);
});

test("never accepts local-only or unverified Shopify discontinuations", async (t) => {
  let nodes = [];
  mockShopify(t, (query) => {
    if (query.includes("DiscontinuationVariants")) {
      return { productVariants: { nodes, pageInfo: { hasNextPage: false } } };
    }
    if (query.includes("SetProductMetafields")) return { metafieldsSet: { userErrors: [] } };
    return { nodes: [] };
  });
  await assert.rejects(shopify.discontinueProductAvailability(sku), { statusCode: 404 });
  nodes = [{ id: "one", sku, productAvailability: null }];
  await assert.rejects(shopify.discontinueProductAvailability(sku), /read-back did not match/);
});
