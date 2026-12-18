const { getSql } = require("../db/neon");

const availabilityStatuses = new Set([
  "in_stock",
  "out_of_stock",
  "backordered",
  "built_to_order",
  "discontinued"
]);
const availabilityModifiers = new Set([
  "out_of_stock",
  "built_to_order",
  "discontinued"
]);

let schemaReady;

function normalizeSku(value) {
  return String(value || "").trim();
}

function normalizeAvailabilityStatus(value) {
  const normalized = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");

  return availabilityStatuses.has(normalized) ? normalized : "";
}

function normalizeAvailabilityModifier(value) {
  const normalized = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");

  return availabilityModifiers.has(normalized) ? normalized : "";
}

function normalizeBuildToOrderLeadTime(value) {
  const safeValue = String(value || "").trim();

  if (safeValue.length > 120) {
    const error = new Error("Built to order lead time must be 120 characters or fewer.");
    error.statusCode = 400;
    throw error;
  }

  return safeValue;
}

function assertSku(sku) {
  if (!normalizeSku(sku)) {
    const error = new Error("Product SKU is required.");
    error.statusCode = 400;
    throw error;
  }
}

async function initializeSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      const sql = getSql();

      await sql`
        CREATE TABLE IF NOT EXISTS product_shopify_availability_state (
          sku TEXT PRIMARY KEY,
          availability_status TEXT NOT NULL,
          availability_modifier TEXT NOT NULL DEFAULT '',
          build_to_order_lead_time TEXT NOT NULL DEFAULT '',
          build_to_order_lead_time_override TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`
        ALTER TABLE product_shopify_availability_state
        ADD COLUMN IF NOT EXISTS availability_modifier TEXT NOT NULL DEFAULT ''
      `;
      await sql`
        ALTER TABLE product_shopify_availability_state
        ADD COLUMN IF NOT EXISTS build_to_order_lead_time TEXT NOT NULL DEFAULT ''
      `;
      await sql`
        ALTER TABLE product_shopify_availability_state
        ADD COLUMN IF NOT EXISTS build_to_order_lead_time_override TEXT
      `;
      await sql`
        CREATE INDEX IF NOT EXISTS discontinued_product_sku_idx
        ON product_shopify_availability_state (upper(sku))
        WHERE availability_status = 'discontinued'
      `;
    })();
  }

  return schemaReady;
}

async function isDiscontinued(sku) {
  assertSku(sku);
  await initializeSchema();
  const sql = getSql();
  const rows = await sql`
    SELECT 1 FROM product_shopify_availability_state
    WHERE upper(sku) = upper(${normalizeSku(sku)}) AND availability_status = 'discontinued'
    LIMIT 1
  `;
  return rows.length > 0;
}

async function assertNotDiscontinued(sku) {
  if (await isDiscontinued(sku)) {
    const error = new Error("This SKU is permanently discontinued.");
    error.statusCode = 409;
    throw error;
  }
}

async function getAvailabilityStatusForSku(sku) {
  assertSku(sku);
  await initializeSchema();

  const sql = getSql();
  const safeSku = normalizeSku(sku);
  const rows = await sql`
    SELECT availability_status
    FROM product_shopify_availability_state
    WHERE sku = ${safeSku}
       OR (upper(sku) = upper(${safeSku}) AND availability_status = 'discontinued')
    ORDER BY (availability_status = 'discontinued') DESC
    LIMIT 1
  `;

  return normalizeAvailabilityStatus(rows[0]?.availability_status);
}

async function getBuildToOrderLeadTimeForSku(sku) {
  assertSku(sku);
  await initializeSchema();

  const sql = getSql();
  const safeSku = normalizeSku(sku);
  const rows = await sql`
    SELECT COALESCE(
      NULLIF(state.build_to_order_lead_time_override, ''),
      NULLIF(vendor_defaults.build_time, ''),
      state.build_to_order_lead_time
    ) AS build_to_order_lead_time
    FROM product_shopify_availability_state AS state
    LEFT JOIN LATERAL (
      SELECT settings.build_time
      FROM catalog_products AS product
      INNER JOIN catalog_vendor_products AS vendor_product
        ON vendor_product.product_id = product.product_id
      INNER JOIN catalog_vendors AS vendor
        ON vendor.vendor_id = vendor_product.vendor_id
      INNER JOIN vendor_settings AS settings
        ON settings.vendor_id = vendor_product.vendor_id
      WHERE product.sku = state.sku
        AND vendor_product.status = 1
        AND vendor.status >= 2
        AND settings.built_to_order = TRUE
        AND vendor_product.built_to_order_disabled = FALSE
        AND NULLIF(settings.build_time, '') IS NOT NULL
      ORDER BY vendor_product.vendor_id
      LIMIT 1
    ) AS vendor_defaults ON TRUE
    WHERE state.sku = ${safeSku}
    LIMIT 1
  `;

  return String(rows[0]?.build_to_order_lead_time || "").trim();
}

async function getAvailabilityModifierForSku(sku) {
  assertSku(sku);
  await initializeSchema();

  const sql = getSql();
  const safeSku = normalizeSku(sku);
  const rows = await sql`
    SELECT availability_modifier
    FROM product_shopify_availability_state
    WHERE sku = ${safeSku}
    LIMIT 1
  `;

  return normalizeAvailabilityModifier(rows[0]?.availability_modifier);
}

async function getAvailabilityModifiersForSkus(skus) {
  const safeSkus = Array.from(
    new Set((skus || []).map(normalizeSku).filter(Boolean))
  );

  if (safeSkus.length === 0) {
    return new Map();
  }

  await initializeSchema();

  const sql = getSql();
  const rows = await sql.query(
    `
      SELECT sku, availability_modifier
      FROM product_shopify_availability_state
      WHERE sku IN (
        SELECT jsonb_array_elements_text($1::jsonb)
      )
    `,
    [JSON.stringify(safeSkus)]
  );

  return new Map(
    rows
      .map((row) => [
        normalizeSku(row?.sku),
        normalizeAvailabilityModifier(row?.availability_modifier)
      ])
      .filter(([sku, modifier]) => sku && modifier)
  );
}

async function getBuildToOrderLeadTimesForSkus(skus) {
  const safeSkus = Array.from(
    new Set((skus || []).map(normalizeSku).filter(Boolean))
  );

  if (safeSkus.length === 0) {
    return new Map();
  }

  await initializeSchema();

  const sql = getSql();
  const skuJson = JSON.stringify(safeSkus);
  const rows = await sql.query(
    `
      SELECT
        state.sku,
        COALESCE(
          NULLIF(state.build_to_order_lead_time_override, ''),
          NULLIF(vendor_defaults.build_time, ''),
          state.build_to_order_lead_time
        ) AS build_to_order_lead_time
      FROM product_shopify_availability_state AS state
      LEFT JOIN LATERAL (
        SELECT settings.build_time
        FROM catalog_products AS product
        INNER JOIN catalog_vendor_products AS vendor_product
          ON vendor_product.product_id = product.product_id
        INNER JOIN catalog_vendors AS vendor
          ON vendor.vendor_id = vendor_product.vendor_id
        INNER JOIN vendor_settings AS settings
          ON settings.vendor_id = vendor_product.vendor_id
        WHERE product.sku = state.sku
          AND vendor_product.status = 1
          AND vendor.status >= 2
          AND settings.built_to_order = TRUE
          AND vendor_product.built_to_order_disabled = FALSE
          AND NULLIF(settings.build_time, '') IS NOT NULL
        ORDER BY vendor_product.vendor_id
        LIMIT 1
      ) AS vendor_defaults ON TRUE
      WHERE state.sku IN (
        SELECT jsonb_array_elements_text($1::jsonb)
      )
    `,
    [skuJson]
  );

  return new Map(
    rows
      .map((row) => [
        normalizeSku(row?.sku),
        String(row?.build_to_order_lead_time || "").trim()
      ])
      .filter(([sku, leadTime]) => sku && leadTime)
  );
}

async function getAvailabilityStatusesForSkus(skus) {
  const safeSkus = Array.from(
    new Set((skus || []).map(normalizeSku).filter(Boolean))
  );

  if (safeSkus.length === 0) {
    return new Map();
  }

  await initializeSchema();

  const sql = getSql();
  const skuJson = JSON.stringify(safeSkus);
  const rows = await sql.query(
    `
      WITH requested AS (SELECT jsonb_array_elements_text($1::jsonb) AS sku)
      SELECT requested.sku,
        CASE WHEN discontinued.sku IS NOT NULL THEN 'discontinued'
             ELSE state.availability_status END AS availability_status
      FROM requested
      LEFT JOIN product_shopify_availability_state state ON state.sku = requested.sku
      LEFT JOIN product_shopify_availability_state discontinued
        ON upper(discontinued.sku) = upper(requested.sku)
       AND discontinued.availability_status = 'discontinued'
      WHERE state.sku IS NOT NULL OR discontinued.sku IS NOT NULL
    `,
    [skuJson]
  );

  return new Map(
    rows
      .map((row) => [
        normalizeSku(row?.sku),
        normalizeAvailabilityStatus(row?.availability_status)
      ])
      .filter(([sku, availability]) => sku && availability)
  );
}

async function setAvailabilityStatus({
  sku,
  availability,
  availabilityModifier,
  buildToOrderLeadTime
}) {
  assertSku(sku);
  const safeAvailability = normalizeAvailabilityStatus(availability);
  const shouldUpdateLeadTime = buildToOrderLeadTime !== undefined;
  const shouldUpdateModifier = availabilityModifier !== undefined;
  const safeAvailabilityModifier = shouldUpdateModifier
    ? normalizeAvailabilityModifier(availabilityModifier)
    : "";
  const safeBuildToOrderLeadTime = shouldUpdateLeadTime
    ? normalizeBuildToOrderLeadTime(buildToOrderLeadTime)
    : "";

  if (!safeAvailability) {
    const error = new Error("Shopify availability status is invalid.");
    error.statusCode = 400;
    throw error;
  }

  await initializeSchema();

  const sql = getSql();
  const safeSku = normalizeSku(sku);
  const rows = await sql`
    INSERT INTO product_shopify_availability_state (
      sku,
      availability_status,
      availability_modifier,
      build_to_order_lead_time
    )
    VALUES (
      ${safeSku},
      ${safeAvailability},
      ${safeAvailabilityModifier},
      ${safeBuildToOrderLeadTime}
    )
    ON CONFLICT (sku) DO UPDATE
    SET availability_status = EXCLUDED.availability_status,
        availability_modifier =
          CASE
            WHEN ${shouldUpdateModifier}
            THEN EXCLUDED.availability_modifier
            ELSE product_shopify_availability_state.availability_modifier
          END,
        build_to_order_lead_time =
          CASE
            WHEN ${shouldUpdateLeadTime}
            THEN EXCLUDED.build_to_order_lead_time
            ELSE product_shopify_availability_state.build_to_order_lead_time
          END,
        updated_at = now()
    WHERE product_shopify_availability_state.availability_status <> 'discontinued'
    RETURNING availability_status, availability_modifier
  `;

  return {
    availability: normalizeAvailabilityStatus(rows[0]?.availability_status),
    availabilityModifier: normalizeAvailabilityModifier(
      rows[0]?.availability_modifier
    )
  };
}

async function restoreBuiltToOrderAfterNoEta(skus) {
  const safeSkus = Array.from(new Set((skus || []).map(normalizeSku).filter(Boolean)));
  if (safeSkus.length === 0) return [];
  await initializeSchema();
  const sql = getSql();
  const rows = await sql.query(`
    UPDATE product_shopify_availability_state AS state
    SET availability_status = 'built_to_order', updated_at = now()
    FROM catalog_products AS product
    WHERE lower(product.sku) = lower(state.sku)
      AND state.sku IN (SELECT jsonb_array_elements_text($1::jsonb))
      AND state.availability_status = 'backordered'
      AND COALESCE(state.availability_modifier, '') IN ('', 'built_to_order')
      AND lower(COALESCE(product.state, 'Active')) = 'active'
      AND NOT EXISTS (
        SELECT 1 FROM catalog_warehouse_stock AS warehouse
        WHERE warehouse.product_id = product.product_id AND warehouse.qty_available > 0
      )
      AND NOT EXISTS (
        SELECT 1 FROM catalog_vendor_products AS stocked
        JOIN catalog_vendors AS vendor ON vendor.vendor_id = stocked.vendor_id
        LEFT JOIN vendor_settings AS settings ON settings.vendor_id = stocked.vendor_id
        WHERE stocked.product_id = product.product_id
          AND stocked.status = 1 AND vendor.status >= 2 AND stocked.quantity > 0
          AND (COALESCE(settings.built_to_order, FALSE) = FALSE OR stocked.built_to_order_disabled)
      )
      AND EXISTS (
        SELECT 1 FROM catalog_vendor_products AS assigned
        JOIN catalog_vendors AS vendor ON vendor.vendor_id = assigned.vendor_id
        JOIN vendor_settings AS settings ON settings.vendor_id = assigned.vendor_id
        WHERE assigned.product_id = product.product_id
          AND assigned.status = 1 AND vendor.status >= 2
          AND settings.built_to_order = TRUE AND assigned.built_to_order_disabled = FALSE
      )
    RETURNING state.sku
  `, [JSON.stringify(safeSkus)]);
  return rows.map((row) => row.sku);
}

async function restoreBackorderAfterVendorBtoOff(sku) {
  const safeSku = normalizeSku(sku);
  if (!safeSku) return false;
  await initializeSchema();
  const sql = getSql();
  const rows = await sql.query(`
    UPDATE product_shopify_availability_state AS state
    SET availability_status = 'backordered', updated_at = now()
    FROM catalog_products AS product
    WHERE lower(product.sku) = lower(state.sku)
      AND lower(state.sku) = lower($1)
      AND state.availability_status = 'built_to_order'
      AND COALESCE(state.availability_modifier, '') = ''
      AND COALESCE(state.build_to_order_lead_time_override, '') = ''
      AND lower(COALESCE(product.state, 'Active')) = 'active'
      AND NOT EXISTS (
        SELECT 1 FROM catalog_vendor_products AS assigned
        JOIN catalog_vendors AS vendor ON vendor.vendor_id = assigned.vendor_id
        JOIN vendor_settings AS settings ON settings.vendor_id = assigned.vendor_id
        WHERE assigned.product_id = product.product_id
          AND assigned.status = 1 AND vendor.status >= 2
          AND settings.built_to_order = TRUE AND assigned.built_to_order_disabled = FALSE
      )
    RETURNING state.sku
  `, [safeSku]);
  return rows.length > 0;
}

async function setAvailabilityStatuses(records) {
  const safeRecords = (records || [])
    .map((record) => {
      const sku = normalizeSku(record?.sku);
      const availabilityStatus = normalizeAvailabilityStatus(
        record?.availability
      );
      const shouldUpdateLeadTime = record?.buildToOrderLeadTime !== undefined;
      const buildToOrderLeadTime = shouldUpdateLeadTime
        ? normalizeBuildToOrderLeadTime(record.buildToOrderLeadTime)
        : "";

      return {
        sku,
        availability_status: availabilityStatus,
        build_to_order_lead_time: buildToOrderLeadTime,
        should_update_lead_time: shouldUpdateLeadTime
      };
    })
    .filter((record) => record.sku && record.availability_status);

  if (safeRecords.length === 0) {
    return [];
  }

  await initializeSchema();

  const sql = getSql();
  const upsertRecords = async (nextRecords, shouldUpdateLeadTime) => {
    if (nextRecords.length === 0) {
      return [];
    }

    return sql.query(
      `
        WITH input_rows AS (
          SELECT *
          FROM jsonb_to_recordset($1::jsonb) AS row(
            sku TEXT,
            availability_status TEXT,
            build_to_order_lead_time TEXT
          )
        )
        INSERT INTO product_shopify_availability_state (
          sku,
          availability_status,
          build_to_order_lead_time
        )
        SELECT
          sku,
          availability_status,
          build_to_order_lead_time
        FROM input_rows
        ON CONFLICT (sku) DO UPDATE
        SET availability_status = EXCLUDED.availability_status,
            availability_modifier =
              CASE
                WHEN EXCLUDED.availability_status = 'discontinued'
                THEN ''
                ELSE product_shopify_availability_state.availability_modifier
              END,
            build_to_order_lead_time =
              CASE
                WHEN $2::boolean
                THEN EXCLUDED.build_to_order_lead_time
                ELSE product_shopify_availability_state.build_to_order_lead_time
              END,
            updated_at = now()
        WHERE product_shopify_availability_state.availability_status <> 'discontinued'
        RETURNING sku, availability_status
      `,
      [
        JSON.stringify(
          nextRecords.map((record) => ({
            sku: record.sku,
            availability_status: record.availability_status,
            build_to_order_lead_time: record.build_to_order_lead_time
          }))
        ),
        shouldUpdateLeadTime
      ]
    );
  };
  const rows = [
    ...(await upsertRecords(
      safeRecords.filter((record) => record.should_update_lead_time),
      true
    )),
    ...(await upsertRecords(
      safeRecords.filter((record) => !record.should_update_lead_time),
      false
    ))
  ];

  return rows.map((row) => ({
    sku: normalizeSku(row?.sku),
    availability: normalizeAvailabilityStatus(row?.availability_status)
  }));
}

async function setBuildToOrderLeadTime({ sku, buildToOrderLeadTime }) {
  assertSku(sku);
  const safeBuildToOrderLeadTime =
    normalizeBuildToOrderLeadTime(buildToOrderLeadTime);

  await initializeSchema();

  const sql = getSql();
  const safeSku = normalizeSku(sku);
  const rows = await sql`
    INSERT INTO product_shopify_availability_state (
      sku,
      availability_status,
      build_to_order_lead_time,
      build_to_order_lead_time_override
    )
    VALUES (
      ${safeSku},
      'built_to_order',
      ${safeBuildToOrderLeadTime},
      ${safeBuildToOrderLeadTime || null}
    )
    ON CONFLICT (sku) DO UPDATE
    SET build_to_order_lead_time_override =
          EXCLUDED.build_to_order_lead_time_override,
        updated_at = now()
    WHERE product_shopify_availability_state.availability_status <> 'discontinued'
    RETURNING COALESCE(build_to_order_lead_time_override, '') AS build_to_order_lead_time
  `;

  return String(rows[0]?.build_to_order_lead_time || "").trim();
}

module.exports = {
  isDiscontinued,
  assertNotDiscontinued,
  restoreBackorderAfterVendorBtoOff,
  restoreBuiltToOrderAfterNoEta,
  getAvailabilityModifierForSku,
  getAvailabilityModifiersForSkus,
  getAvailabilityStatusForSku,
  getAvailabilityStatusesForSkus,
  getBuildToOrderLeadTimeForSku,
  getBuildToOrderLeadTimesForSkus,
  initializeSchema,
  setAvailabilityStatus,
  setAvailabilityStatuses,
  setBuildToOrderLeadTime
};
