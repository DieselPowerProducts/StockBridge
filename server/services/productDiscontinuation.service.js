const { getSql } = require("../db/neon");
const skuNexus = require("./skuNexusDiscontinuation.service");
const shopify = require("./shopify.service");
const state = require("./shopifyAvailabilityState.service");
const queue = require("./shopifyAvailabilityQueue.service");
const events = require("./shopifyAvailabilityEvents.service");

let schemaReady;

function initializeSchema() {
  if (!schemaReady) {
    const sql = getSql();
    schemaReady = sql`
      CREATE TABLE IF NOT EXISTS pending_product_discontinuations (
        sku_key TEXT PRIMARY KEY,
        sku TEXT NOT NULL,
        product_id TEXT NOT NULL,
        requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        checked_at TIMESTAMPTZ,
        warehouse_qty NUMERIC,
        stock_orders JSONB NOT NULL DEFAULT '[]'::jsonb,
        last_error TEXT NOT NULL DEFAULT '',
        last_night DATE,
        locked_until TIMESTAMPTZ
      )
    `.catch((error) => {
      schemaReady = null;
      throw error;
    });
  }
  return schemaReady;
}

async function getPending(sku) {
  await initializeSchema();
  const sql = getSql();
  const [row] = await sql`
    SELECT checked_at, warehouse_qty, stock_orders, last_error
    FROM pending_product_discontinuations WHERE sku_key = upper(${sku})
  `;
  return row ? {
    checkedAt: row.checked_at,
    warehouseQty: row.warehouse_qty == null ? null : Number(row.warehouse_qty),
    stockOrders: row.stock_orders,
    error: row.last_error
  } : null;
}

async function requestDiscontinuation(sku) {
  if (typeof sku !== "string" || !sku.trim()) {
    throw Object.assign(new Error("Product SKU is required."), { statusCode: 400 });
  }
  const catalog = require("./catalog.service");
  const product = await catalog.getCatalogProductBySku(sku.trim());
  if (!product) throw Object.assign(new Error("Product not found."), { statusCode: 404 });

  if (!(await state.isDiscontinued(product.sku))) {
    await initializeSchema();
    const sql = getSql();
    // Save intent before external checks, even if the function later times out.
    const inserted = await sql`
      INSERT INTO pending_product_discontinuations (sku_key, sku, product_id)
      VALUES (upper(${product.sku}), ${product.sku}, ${product.id})
      ON CONFLICT (sku_key) DO NOTHING RETURNING sku
    `;
    if (inserted.length) await processDiscontinuation(product.sku);
  }
  return catalog.getProductDetails(product.sku);
}

async function finishDiscontinuation(sku) {
  const catalog = require("./catalog.service");
  const sql = getSql();
  // The terminal state must be durable before removing the retry record.
  await state.setAvailabilityStatuses([{ sku, availability: "discontinued" }]);
  catalog.clearCaches();
  await queue.removeAvailabilitySync(sku);
  for (const parentSku of await catalog.getParentKitSkusForSku(sku)) {
    await queue.enqueueAvailabilitySync({ sku: parentSku, source: "kit-child-discontinued" });
  }
  await sql`DELETE FROM pending_product_discontinuations WHERE sku_key = upper(${sku})`;
}

async function processDiscontinuation(sku, night = null) {
  await initializeSchema();
  const sql = getSql();
  const [request] = await sql`
    UPDATE pending_product_discontinuations
    SET locked_until = now() + INTERVAL '4 minutes'
    WHERE sku_key = upper(${sku})
      AND (locked_until IS NULL OR locked_until < now())
      AND (${night}::date IS NULL OR last_night IS NULL OR last_night < ${night}::date)
    RETURNING sku, product_id
  `;
  if (!request) return "skipped";

  let result;
  let errorMessage = "";
  let stage = "SKU Nexus checks failed";
  try {
    if (await state.isDiscontinued(request.sku)) {
      await finishDiscontinuation(request.sku);
      return "discontinued";
    }
    result = await skuNexus.checkDiscontinuation(request.sku, request.product_id);
    if (result.warehouseQty === 0 && result.stockOrders.length === 0) {
      stage = "Shopify could not confirm Discontinued";
      await shopify.discontinueProductAvailability(request.sku);
      stage = "Could not save the confirmed Shopify status";
      await finishDiscontinuation(request.sku);
      return "discontinued";
    }
  } catch (error) {
    // Do not surface external API response bodies or mistake a failed read for zero.
    console.error(stage, { sku: request.sku, message: error.message });
    errorMessage = stage;
  }
  await sql`
    UPDATE pending_product_discontinuations
    SET checked_at = now(), warehouse_qty = ${result?.warehouseQty ?? null},
        stock_orders = ${JSON.stringify(result?.stockOrders || [])}::jsonb,
        last_error = ${errorMessage}, last_night = ${night}::date, locked_until = NULL
    WHERE sku_key = upper(${request.sku})
  `;
  return errorMessage ? "failed" : "pending";
}

async function scheduleNightlyChecks() {
  await initializeSchema();
  const sql = getSql();
  const night = new Date().toISOString().slice(0, 10);
  const pending = await sql`
    SELECT sku FROM pending_product_discontinuations
    WHERE last_night IS NULL OR last_night < ${night}::date
    ORDER BY requested_at
  `;
  let failed = 0;
  for (let i = 0; i < pending.length; i += 20) {
    const results = await Promise.allSettled(pending.slice(i, i + 20).map(({ sku }) =>
      events.publishDiscontinuationCheck({ sku, night })
    ));
    failed += results.filter((result) => result.status === "rejected").length;
  }
  if (failed) throw new Error(`Could not queue ${failed} nightly discontinuation checks.`);
  return { queued: pending.length, night };
}

module.exports = { getPending, requestDiscontinuation, processDiscontinuation, scheduleNightlyChecks };
