const skunexus = require("./skunexus.service");

const pageSize = 250;
const orderBatchSize = 10;
const warehouse = "DPP Warehouse";

function text(value) {
  return String(value ?? "").trim();
}

function sameSku(left, right) {
  return text(left).toUpperCase() === text(right).toUpperCase();
}

// An incomplete page, including a page that shifted while receiving a PO,
// must never look like zero inventory or an empty list of orders.
async function readGrid(name, fetchPage) {
  const rows = [];
  const ids = new Set();
  let total;
  for (let page = 1; ; page += 1) {
    const grid = await fetchPage(`limit: { size: ${pageSize}, page: ${page} }`, page);
    const count = Number(grid?.totalSize);
    if (!Array.isArray(grid?.rows) || !/^\d+$/.test(text(grid.totalSize)) ||
        !Number.isSafeInteger(count) || (total !== undefined && count !== total)) {
      throw new Error(`Unable to verify ${name} in SKU Nexus.`);
    }
    total = count;
    for (const row of grid.rows) {
      const id = text(row?.id);
      if (!id || ids.has(id)) throw new Error(`Invalid or repeated ${name} row.`);
      ids.add(id);
      rows.push(row);
    }
    if (rows.length === total) return rows;
    if (rows.length > total || grid.rows.length !== pageSize) {
      throw new Error(`Incomplete ${name} results from SKU Nexus.`);
    }
  }
}

async function getVendorIds(sku, productId) {
  const skuFilter = `sku: { operator: eq, value: [${JSON.stringify(sku)}] }`;
  const vendors = await readGrid("vendor assignments", async (limit) => {
    const data = await skunexus.query(`
      query DiscontinuationVendors {
        product {
          grid(filter: { ${skuFilter} } limit: { size: 2, page: 1 }) {
            totalSize rows { id sku }
          }
        }
        vendorProduct {
          grid(filter: { product: { ${skuFilter} } } ${limit}) {
            totalSize rows { id product_id vendor_id }
          }
        }
      }
    `);
    const product = data?.product?.grid;
    if (Number(product?.totalSize) !== 1 || product.rows?.length !== 1 ||
        text(product.rows[0]?.id) !== productId || !sameSku(product.rows[0]?.sku, sku)) {
      throw new Error("The SKU Nexus product could not be uniquely verified.");
    }
    return data?.vendorProduct?.grid;
  });
  // Include inactive assignments too. A PO can outlive a vendor stock switch.
  return new Set(vendors.map((row) => {
    if (!text(row.vendor_id) || text(row.product_id) !== productId) {
      throw new Error("Invalid SKU Nexus vendor assignment.");
    }
    return text(row.vendor_id);
  }));
}

async function readOrderDetails(orders, limit) {
  const fields = orders.map((order, index) => `
    item${index}: details(id: ${JSON.stringify(order.id)}) {
      id
      lineItems(${limit}) {
        totalSize rows { id product { id sku } }
      }
    }`).join("\n");
  const data = await skunexus.query(`
    query DiscontinuationLines {
      purchaseOrder { ${fields} }
    }
  `);
  return orders.map((order, index) => {
    const details = data?.purchaseOrder?.[`item${index}`];
    if (details?.id !== order.id) throw new Error("Could not verify purchase order.");
    return details.lineItems;
  });
}

async function containsSku(order, sku, productId, firstPage) {
  const lines = await readGrid("purchase order lines", async (limit, page) =>
    page === 1 ? firstPage : (await readOrderDetails([order], limit))[0]
  );
  return lines.some(({ product }) => {
    if (!text(product?.id) || !text(product?.sku)) {
      throw new Error("Missing product on a SKU Nexus purchase order.");
    }
    return text(product.id) === productId || sameSku(product.sku, sku);
  });
}

async function getActiveStockOrders(sku, productId, vendorIds) {
  // With no vendor assignments, check active orders across vendors instead
  // of assuming a removed assignment means there is no incoming stock.
  const vendorFilter = vendorIds.size
    ? `vendor_id: { operator: in, value: ${JSON.stringify([...vendorIds])} }`
    : "";
  const readOrders = (filter) => readGrid("purchase orders", async (limit) => {
    const data = await skunexus.query(`
      query DiscontinuationOrders {
        purchaseOrder {
          grid(filter: {
            ${filter}
            state: { operator: eq, value: ["active"] }
          } ${limit}) {
            totalSize rows {
              id label state vendor_id
              relatedOrder { label }
              allRelatedOrders { label }
            }
          }
        }
      }
    `);
    return data?.purchaseOrder?.grid;
  });
  let orders;
  try {
    orders = await readOrders(vendorFilter);
  } catch (error) {
    // Some SKU Nexus schemas expose vendor_id on rows but not as an input
    // filter. Only a schema rejection permits local filtering of active POs.
    if (!vendorFilter || !/vendor_id/i.test(error.message) ||
        !/not defined|unknown field|not a field/i.test(error.message)) throw error;
    orders = await readOrders("");
  }
  const candidates = [];
  for (const order of orders) {
    if (!text(order.state) || !text(order.vendor_id)) {
      throw new Error("Incomplete purchase order header.");
    }
    if (text(order.state).toLowerCase() !== "active" ||
        (vendorIds.size && !vendorIds.has(text(order.vendor_id)))) continue;
    if (!text(order.label) || (order.relatedOrder !== null && order.relatedOrder?.label === undefined) ||
        (order.allRelatedOrders !== null && (!Array.isArray(order.allRelatedOrders) ||
          order.allRelatedOrders.some((item) => item?.label === undefined)))) {
      throw new Error("Could not verify purchase order and order numbers.");
    }
    if (text(order.relatedOrder?.label) || order.allRelatedOrders?.some((item) => text(item?.label))) continue;
    candidates.push(order);
  }
  const numbers = [];
  for (let start = 0; start < candidates.length; start += orderBatchSize) {
    const batch = candidates.slice(start, start + orderBatchSize);
    const pages = await readOrderDetails(batch, `limit: { size: ${pageSize}, page: 1 }`);
    for (const [index, order] of batch.entries()) {
      if (await containsSku(order, sku, productId, pages[index])) {
        numbers.push(text(order.label));
      }
    }
  }
  return numbers;
}

async function getWarehouseQty(sku, productId) {
  const stock = await readGrid("DPP Warehouse stock", async (limit) => {
    const data = await skunexus.query(`
      query DiscontinuationWarehouse {
        stock {
          stocksGrid(filter: {
            product: { sku: { operator: eq, value: [${JSON.stringify(sku)}] } }
            type: [WAREHOUSE]
            location: { warehouse_label: { operator: eq, value: ["${warehouse}"] } }
          } ${limit}) {
            totalSize rows { id qty product { id sku } location { warehouse { label } } }
          }
        }
      }
    `);
    return data?.stock?.stocksGrid;
  });
  return stock.reduce((sum, row) => {
    const qty = Number(row.qty);
    if (row.location?.warehouse?.label !== warehouse || text(row.product?.id) !== productId ||
        !sameSku(row.product?.sku, sku) || !/^\d+(\.\d+)?$/.test(text(row.qty)) ||
        !Number.isFinite(qty) || !["number", "string"].includes(typeof row.qty)) {
      throw new Error("Invalid DPP Warehouse on-hand quantity.");
    }
    return sum + qty;
  }, 0);
}

async function checkDiscontinuation(sku, productId) {
  const vendorIds = await getVendorIds(sku, productId);
  const stockOrders = await getActiveStockOrders(sku, productId, vendorIds);
  // Read physical Qty last so a receipt closing a PO during this check is
  // reflected before making an irreversible decision. Never use qty_available.
  const warehouseQty = await getWarehouseQty(sku, productId);
  return { warehouseQty, stockOrders };
}

module.exports = { checkDiscontinuation };
