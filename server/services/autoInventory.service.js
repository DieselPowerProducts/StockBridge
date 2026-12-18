const crypto = require("crypto");
const { Readable } = require("stream");
const csv = require("csv-parser");
const ExcelJS = require("exceljs");
const { ImapFlow } = require("imapflow");
const JSZip = require("jszip");
const { simpleParser } = require("mailparser");
const catalogService = require("./catalog.service");
const productsService = require("./products.service");
const productUpdatesService = require("./vendorAutoInventoryProductUpdates.service");
const settingsService = require("./vendorAutoInventorySettings.service");
const auditsService = require("./vendorAutoInventoryAudits.service");
const importsService = require("./vendorAutoInventoryImports.service");
const {
  addSkuMatchKeys,
  buildSkuExceptionKeys,
  getEffectiveSkuExceptions,
  getSkuMatchKeys,
  getVendorProductSkuValues,
  isVendorProductExcepted,
  normalizeSkuKey
} = require("./autoInventorySkuMatcher");
const { loadLocalEnv } = require("../config/env");

loadLocalEnv();

const enabledVendorStockQuantity = 999999;
const disabledVendorStockQuantity = 0;
const defaultLookbackDays = 14;
const vendorInventoryLabel =
  process.env.AUTO_INVENTORY_GMAIL_LABEL || "Vendor Inventory";
const gmailInboxLabels = ["\\Inbox", "INBOX"];
const syncTimezone = process.env.CATALOG_SYNC_TIMEZONE || "America/Los_Angeles";

function normalizeText(value) {
  return String(value || "").trim();
}

function normalizeComparable(value) {
  return normalizeText(value).toLowerCase().replace(/\s+/g, " ");
}

function getVendorProductDisplaySku(vendorProduct) {
  return (
    normalizeText(vendorProduct?.product_sku) ||
    normalizeText(vendorProduct?.sku) ||
    normalizeText(vendorProduct?.label) ||
    normalizeText(vendorProduct?.id)
  );
}

function buildVendorProductSkuLookup(vendorProducts) {
  const lookup = new Map();

  for (const vendorProduct of vendorProducts) {
    for (const value of getVendorProductSkuValues(vendorProduct)) {
      for (const key of getSkuMatchKeys(value)) {
        const current = lookup.get(key) || [];

        if (!current.some((item) => item.id === vendorProduct.id)) {
          current.push(vendorProduct);
        }

        lookup.set(key, current);
      }
    }
  }

  return lookup;
}

function getStronglyRepresentedVendorProductIds(lookup, rows, skuHeader) {
  const representedIds = new Set();

  for (const row of rows) {
    const sku = findHeaderValue(row, skuHeader);

    if (!sku) continue;

    const candidates = lookup.get(normalizeSkuKey(sku)) || [];

    for (const candidate of candidates) {
      representedIds.add(String(candidate.id));
    }
  }

  return representedIds;
}

function findVendorProductsForSheetSku(
  lookup,
  sku,
  stronglyRepresentedVendorProductIds = new Set()
) {
  const keys = getSkuMatchKeys(sku);
  const exactKey = normalizeSkuKey(sku);

  for (const key of keys) {
    const candidates = (lookup.get(key) || []).filter(
      (candidate) =>
        key === exactKey ||
        !stronglyRepresentedVendorProductIds.has(String(candidate.id))
    );

    if (key === exactKey && candidates.length > 0) {
      return candidates;
    }

    if (candidates.length === 1) {
      return candidates;
    }

    if (candidates.length > 1) {
      const exactCandidates = candidates.filter((candidate) =>
        getVendorProductSkuValues(candidate).some(
          (value) => normalizeSkuKey(value) === exactKey
        )
      );

      if (exactCandidates.length > 0) {
        return exactCandidates;
      }
    }
  }

  return [];
}

function findVendorProductForSheetSku(
  lookup,
  sku,
  stronglyRepresentedVendorProductIds = new Set()
) {
  return findVendorProductsForSheetSku(
    lookup,
    sku,
    stronglyRepresentedVendorProductIds
  )[0] || null;
}

function isVendorProductRepresentedInSheet(vendorProduct, sheetSkuKeys) {
  return getVendorProductSkuValues(vendorProduct).some((value) =>
    getSkuMatchKeys(value).some((key) => sheetSkuKeys.has(key))
  );
}

function formatMissingVendorProducts(vendorProducts) {
  const sample = vendorProducts
    .slice(0, 25)
    .map(getVendorProductDisplaySku)
    .filter(Boolean);
  const remainder = vendorProducts.length - sample.length;

  return [
    `StockBridge vendor products missing from inventory sheet (${vendorProducts.length}):`,
    sample.join(", "),
    remainder > 0 ? `and ${remainder} more.` : ""
  ]
    .filter(Boolean)
    .join(" ");
}

function normalizeEmail(value) {
  return normalizeText(value).toLowerCase();
}

function getBooleanEnv(value, fallback) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }

  return ["1", "true", "yes", "on"].includes(String(value).toLowerCase());
}

function getLocalDateText(date = new Date()) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: syncTimezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });
  const parts = formatter.formatToParts(date);
  const byType = Object.fromEntries(parts.map((part) => [part.type, part.value]));

  return `${byType.year}-${byType.month}-${byType.day}`;
}

function getImapConfig() {
  const user = normalizeText(process.env.GMAIL_IMAP_USER) || normalizeText(process.env.GMAIL_USER);
  const pass =
    normalizeText(process.env.GMAIL_IMAP_APP_PASSWORD) ||
    normalizeText(process.env.GMAIL_APP_PASSWORD);
  const missing = [
    ["GMAIL_IMAP_USER or GMAIL_USER", user],
    ["GMAIL_IMAP_APP_PASSWORD or GMAIL_APP_PASSWORD", pass]
  ]
    .filter(([, value]) => !value)
    .map(([key]) => key);

  if (missing.length > 0) {
    const error = new Error(`Missing Gmail IMAP configuration: ${missing.join(", ")}`);
    error.statusCode = 503;
    throw error;
  }

  const port = Number.parseInt(process.env.GMAIL_IMAP_PORT || "993", 10);

  return {
    host: normalizeText(process.env.GMAIL_IMAP_HOST) || "imap.gmail.com",
    port: Number.isFinite(port) ? port : 993,
    secure: getBooleanEnv(process.env.GMAIL_IMAP_SECURE, true),
    auth: {
      user,
      pass
    },
    logger: false
  };
}

function getLookbackDate() {
  const days = Math.max(
    Number.parseInt(process.env.AUTO_INVENTORY_LOOKBACK_DAYS || "", 10) ||
      defaultLookbackDays,
    1
  );
  const date = new Date();

  date.setDate(date.getDate() - days);
  return date;
}

function getAttachmentHash(content) {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function getAttachmentExtension(attachment) {
  const filename = normalizeText(attachment?.filename).toLowerCase();

  return filename.includes(".") ? filename.split(".").pop() : "";
}

function isCsvAttachment(attachment) {
  const extension = getAttachmentExtension(attachment);
  const contentType = normalizeText(attachment?.contentType).toLowerCase();

  return (
    extension === "csv" ||
    contentType.includes("csv")
  );
}

function isExcelAttachment(attachment) {
  const extension = getAttachmentExtension(attachment);
  const contentType = normalizeText(attachment?.contentType).toLowerCase();

  return (
    ["xlsx", "xlsm", "xltx", "xltm"].includes(extension) ||
    contentType.includes("spreadsheetml") ||
    contentType.includes("officedocument.spreadsheetml")
  );
}

function isInventorySheetAttachment(attachment) {
  const extension = getAttachmentExtension(attachment);
  const contentType = normalizeText(attachment?.contentType).toLowerCase();

  return (
    isCsvAttachment(attachment) ||
    isExcelAttachment(attachment) ||
    ["xls", "ods"].includes(extension) ||
    contentType.includes("excel")
  );
}

function getSenderEmails(parsedMessage) {
  return (parsedMessage?.from?.value || [])
    .map((sender) => normalizeEmail(sender?.address))
    .filter(Boolean);
}

function getMessageDateValue(message) {
  const date = new Date(message?.internalDate || 0);

  return Number.isNaN(date.getTime()) ? 0 : date.getTime();
}

function getLatestMessage(messages) {
  return messages.reduce((latest, message) => {
    if (!latest) {
      return message;
    }

    const messageDate = getMessageDateValue(message);
    const latestDate = getMessageDateValue(latest);

    if (messageDate > latestDate) {
      return message;
    }

    if (messageDate === latestDate && Number(message?.uid || 0) > Number(latest?.uid || 0)) {
      return message;
    }

    return latest;
  }, null);
}

function findHeaderValue(row, headerName) {
  const wantedHeader = normalizeComparable(headerName);
  const key = Object.keys(row || {}).find(
    (item) => normalizeComparable(item.replace(/^\uFEFF/, "")) === wantedHeader
  );

  return key ? normalizeText(row[key]) : "";
}

function hasHeader(row, headerName) {
  const wantedHeader = normalizeComparable(headerName);

  return Object.keys(row || {}).some(
    (item) => normalizeComparable(item.replace(/^\uFEFF/, "")) === wantedHeader
  );
}

function parseNumericalCount(value, { blankAsZero = false } = {}) {
  const normalized = normalizeText(value).replace(/,/g, "");

  if (!normalized && blankAsZero) {
    return 0;
  }

  const match = normalized.match(/-?\d+(\.\d+)?/);

  if (!match) {
    return null;
  }

  return Number(match[0]);
}

function parseNumericalInventoryResult(
  value,
  subtractiveValue = "",
  hasSubtractiveColumn = false
) {
  const inventoryCount = parseNumericalCount(value, { blankAsZero: true });

  if (inventoryCount === null) {
    return null;
  }

  const subtractiveCount = hasSubtractiveColumn
    ? parseNumericalCount(subtractiveValue, { blankAsZero: true })
    : 0;

  if (subtractiveCount === null) {
    return null;
  }

  const sheetQuantity = inventoryCount - subtractiveCount;

  return {
    quantity:
      sheetQuantity > 0
        ? enabledVendorStockQuantity
        : disabledVendorStockQuantity,
    sheetQuantity: Math.max(sheetQuantity, 0)
  };
}

function parseNumericalQuantity(value, subtractiveValue = "", hasSubtractiveColumn = false) {
  const result = parseNumericalInventoryResult(
    value,
    subtractiveValue,
    hasSubtractiveColumn
  );

  return result ? result.quantity : null;
}

function phraseMatches(value, phrases) {
  const normalizedValue = normalizeComparable(value);

  return phrases.some((phrase) => {
    const normalizedPhrase = normalizeComparable(phrase);

    return (
      normalizedPhrase &&
      (normalizedValue === normalizedPhrase ||
        normalizedValue.includes(normalizedPhrase))
    );
  });
}

function parseAlphabeticalQuantity(value, settings) {
  if (phraseMatches(value, settings.inStockPhrases)) {
    return enabledVendorStockQuantity;
  }

  if (phraseMatches(value, settings.outOfStockPhrases)) {
    return disabledVendorStockQuantity;
  }

  return null;
}

function parseInventoryResult(value, settings, subtractiveValue = "") {
  const hasSubtractiveColumn = Boolean(
    settings.inventoryMode !== "alphabetical" && settings.subtractiveColumn
  );

  if (settings.inventoryMode === "alphabetical") {
    const quantity = parseAlphabeticalQuantity(value, settings);

    return quantity === null
      ? null
      : {
          quantity,
          sheetQuantity: null
        };
  }

  return parseNumericalInventoryResult(
    value,
    subtractiveValue,
    hasSubtractiveColumn
  );
}

function getTrackedSheetQuantity(inventoryResult, inventoryMode) {
  if (!inventoryResult) {
    return null;
  }

  if (inventoryMode === "alphabetical") {
    return Number(inventoryResult.quantity || 0) > 0
      ? enabledVendorStockQuantity
      : disabledVendorStockQuantity;
  }

  return inventoryResult.sheetQuantity === null ||
    inventoryResult.sheetQuantity === undefined
    ? null
    : Number(inventoryResult.sheetQuantity);
}

function parseInventoryQuantity(value, settings, subtractiveValue = "") {
  const result = parseInventoryResult(value, settings, subtractiveValue);

  return result ? result.quantity : null;
}

function parseCsvRows(content) {
  return new Promise((resolve, reject) => {
    const rows = [];

    Readable.from([content])
      .pipe(csv())
      .on("data", (row) => rows.push(row))
      .on("error", reject)
      .on("end", () => resolve(rows));
  });
}

function getExcelCellText(value) {
  if (value === null || value === undefined) {
    return "";
  }

  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }

  if (typeof value === "object") {
    if (Array.isArray(value.richText)) {
      return value.richText
        .map((item) => item?.text || "")
        .join("")
        .trim();
    }

    if (value.result !== undefined) {
      return getExcelCellText(value.result);
    }

    if (value.text !== undefined) {
      return getExcelCellText(value.text);
    }

    if (value.hyperlink && value.text) {
      return getExcelCellText(value.text);
    }
  }

  return normalizeText(value);
}

function getExcelRowValues(row) {
  const values = [];

  row.eachCell({ includeEmpty: true }, (cell, columnNumber) => {
    values[columnNumber - 1] = getExcelCellText(cell.value);
  });

  return values.map((value) => normalizeText(value));
}

async function normalizeExcelWorkbookRelationships(content) {
  const zip = await JSZip.loadAsync(content);
  const relationshipsPath = "xl/_rels/workbook.xml.rels";
  const relationshipsFile = zip.file(relationshipsPath);

  if (!relationshipsFile) {
    return content;
  }

  const relationships = await relationshipsFile.async("string");
  const normalizedRelationships = relationships.replace(
    /Target=(['"])\/xl\/([^'"]+)\1/g,
    (_match, quote, target) => `Target=${quote}${target}${quote}`
  );

  if (normalizedRelationships === relationships) {
    return content;
  }

  zip.file(relationshipsPath, normalizedRelationships);
  return zip.generateAsync({ type: "nodebuffer" });
}

async function parseExcelRows(content) {
  const workbook = new ExcelJS.Workbook();
  const normalizedContent = await normalizeExcelWorkbookRelationships(content);

  await workbook.xlsx.load(normalizedContent);

  const worksheet =
    workbook.worksheets.find((sheet) => Number(sheet.actualRowCount || 0) > 0) ||
    workbook.worksheets[0];

  if (!worksheet) {
    return [];
  }

  let headers = null;
  const rows = [];

  worksheet.eachRow({ includeEmpty: false }, (row) => {
    const values = getExcelRowValues(row);
    const hasValues = values.some(Boolean);

    if (!hasValues) {
      return;
    }

    if (!headers) {
      headers = values;
      return;
    }

    const item = {};

    headers.forEach((header, index) => {
      if (header) {
        item[header] = values[index] || "";
      }
    });

    if (Object.keys(item).length > 0) {
      rows.push(item);
    }
  });

  return rows;
}

async function parseSheetRows(content, attachment) {
  if (isCsvAttachment(attachment)) {
    return parseCsvRows(content);
  }

  if (isExcelAttachment(attachment)) {
    return parseExcelRows(content);
  }

  const extension = getAttachmentExtension(attachment);
  const error = new Error(
    extension
      ? `Unsupported inventory sheet file type: .${extension}`
      : "Unsupported inventory sheet file type."
  );

  error.statusCode = 415;
  throw error;
}

async function matchesConfiguredAttachment(attachment, settings, senderSettings) {
  try {
    const rows = await parseSheetRows(attachment.content || Buffer.alloc(0), attachment);
    const firstRow = rows[0] || {};
    const matches = senderSettings.filter(
      (candidate) =>
        hasHeader(firstRow, candidate.skuHeader) &&
        hasHeader(firstRow, candidate.inventoryHeader)
    );
    return matches.length === 1 && matches[0].vendorId === settings.vendorId;
  } catch {
    return false;
  }
}

async function matchesConfiguredSheet(parsed, settings, senderSettings) {
  if (!getSenderEmails(parsed).includes(settings.senderEmail)) {
    return false;
  }

  for (const attachment of (parsed.attachments || []).filter(isInventorySheetAttachment)) {
    if (await matchesConfiguredAttachment(attachment, settings, senderSettings)) {
      return true;
    }
  }

  return false;
}

function createSheetPreview(rows, maximumRows = 10) {
  const firstRow = rows[0] || {};
  const availableHeaders = Object.keys(firstRow)
    .map((header) => header.replace(/^\uFEFF/, ""))
    .filter(Boolean);
  const previewRows = rows.slice(0, maximumRows).map((row) =>
    availableHeaders.map((header) => {
      const originalHeader = Object.keys(row || {}).find(
        (item) => item.replace(/^\uFEFF/, "") === header
      );

      return normalizeText(originalHeader ? row[originalHeader] : "").slice(0, 500);
    })
  );

  return { availableHeaders, previewRows };
}

function createSheetData(rows, { page = 1, limit = 100, search = "" } = {}) {
  const { availableHeaders } = createSheetPreview(rows, 0);
  const safePage = Math.max(Number.parseInt(page, 10) || 1, 1);
  const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 100, 1), 250);
  const normalizedSearch = normalizeComparable(search);
  const matchingRows = normalizedSearch
    ? rows.filter((row) =>
        Object.values(row || {}).some((value) =>
          normalizeComparable(value).includes(normalizedSearch)
        )
      )
    : rows;
  const total = matchingRows.length;
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const currentPage = Math.min(safePage, totalPages);
  const offset = (currentPage - 1) * safeLimit;
  const data = matchingRows.slice(offset, offset + safeLimit).map((row) =>
    availableHeaders.map((header) => {
      const originalHeader = Object.keys(row || {}).find(
        (item) => item.replace(/^\uFEFF/, "") === header
      );

      return normalizeText(originalHeader ? row[originalHeader] : "");
    })
  );

  return {
    availableHeaders,
    data,
    page: currentPage,
    total,
    totalPages
  };
}

async function getSheetPreview(content, attachment) {
  return createSheetPreview(await parseSheetRows(content, attachment));
}

async function getSheetData(content, attachment, query) {
  return createSheetData(await parseSheetRows(content, attachment), query);
}

function getAuditMapping(settings) {
  return {
    skuHeader: normalizeText(settings?.skuHeader),
    inventoryHeader: normalizeText(settings?.inventoryHeader),
    subtractiveColumn: normalizeText(settings?.subtractiveColumn),
    inventoryMode: normalizeText(settings?.inventoryMode) || "numerical",
    inStockPhrases: Array.isArray(settings?.inStockPhrases)
      ? settings.inStockPhrases
      : [],
    outOfStockPhrases: Array.isArray(settings?.outOfStockPhrases)
      ? settings.outOfStockPhrases
      : []
  };
}

function applyAuditMappingToSettings(settings, audit) {
  return {
    ...settings,
    ...(audit?.mapping || {}),
    vendorId: settings.vendorId,
    senderEmail: settings.senderEmail,
    skuExceptions: settings.skuExceptions,
    missingSheetSkuExceptions: settings.missingSheetSkuExceptions
  };
}

async function stageSheetAttachment({ settings, attachment, message }) {
  const content = attachment.content || Buffer.alloc(0);
  const attachmentHash = getAttachmentHash(content);
  const existing = await auditsService.getAuditByAttachment(
    settings.vendorId,
    attachmentHash
  );

  if (
    existing &&
    [
      "applied",
      "rejected",
      "ready_for_review",
      "approved",
      "applying"
    ].includes(existing.status)
  ) {
    return {
      auditId: existing.id,
      duplicate: true,
      errors: 0,
      staged: 0,
      skipped: 0
    };
  }

  const baseAudit = {
    vendorId: settings.vendorId,
    messageUid: message.uid,
    messageId: message.messageId,
    senderEmail: settings.senderEmail,
    subject: message.subject,
    attachmentFilename: attachment.filename,
    attachmentHash,
    mapping: getAuditMapping(settings)
  };
  let rows;

  try {
    rows = await parseSheetRows(content, attachment);
  } catch (error) {
    const audit = await auditsService.stageAudit({
      ...baseAudit,
      status: "failed",
      errorCount: 1,
      errorMessage: `Inventory sheet could not be parsed: ${error.message}`
    });

    return {
      auditId: audit.id,
      duplicate: false,
      errors: 1,
      staged: 0,
      skipped: 0
    };
  }

  if (rows.length === 0) {
    const audit = await auditsService.stageAudit({
      ...baseAudit,
      status: "failed",
      errorCount: 1,
      errorMessage: "Inventory sheet did not contain any rows."
    });

    return {
      auditId: audit.id,
      duplicate: false,
      errors: 1,
      staged: 0,
      skipped: 0
    };
  }

  const firstRow = rows[0] || {};
  const { availableHeaders, previewRows } = createSheetPreview(rows);
  const missingHeaders = [
    !hasHeader(firstRow, settings.skuHeader) ? settings.skuHeader : "",
    !hasHeader(firstRow, settings.inventoryHeader) ? settings.inventoryHeader : "",
    settings.inventoryMode !== "alphabetical" &&
    settings.subtractiveColumn &&
    !hasHeader(firstRow, settings.subtractiveColumn)
      ? settings.subtractiveColumn
      : ""
  ].filter(Boolean);

  if (missingHeaders.length > 0) {
    const audit = await auditsService.stageAudit({
      ...baseAudit,
      status: "needs_mapping",
      availableHeaders,
      previewRows,
      totalRows: rows.length,
      invalidRows: rows.length,
      errorCount: 1,
      errorMessage: `Missing configured header(s): ${missingHeaders.join(", ")}`
    });

    return {
      auditId: audit.id,
      duplicate: false,
      errors: 1,
      staged: 0,
      skipped: rows.length
    };
  }

  const vendorProducts = (await catalogService.getActiveCatalogVendorProductsByVendorId(
    settings.vendorId
  )).filter((product) => !product.discontinued);
  const previousSheetUpdates =
    await productUpdatesService.getUpdatesForVendorProductIds(
      vendorProducts.map((vendorProduct) => vendorProduct.id)
    );
  const vendorProductLookup = buildVendorProductSkuLookup(vendorProducts);
  const stronglyRepresentedVendorProductIds =
    getStronglyRepresentedVendorProductIds(
      vendorProductLookup,
      rows,
      settings.skuHeader
    );
  const manualSkuExceptionKeys = buildSkuExceptionKeys(settings.skuExceptions);
  const reconciledManualExceptions = new Map();
  const disagreeingManualExceptions = new Set();
  // Check every matching row before releasing an override, including duplicates.
  if (manualSkuExceptionKeys.size > 0) {
    for (const row of rows) {
      const sheetSku = findHeaderValue(row, settings.skuHeader);
      if (!sheetSku) continue;
      const matches = findVendorProductsForSheetSku(
        vendorProductLookup, sheetSku, stronglyRepresentedVendorProductIds
      ).filter((product) =>
        isVendorProductExcepted(product, manualSkuExceptionKeys, [sheetSku])
      );
      if (matches.length === 0) continue;
      const parsed = parseInventoryResult(
        findHeaderValue(row, settings.inventoryHeader),
        settings,
        settings.inventoryMode !== "alphabetical" && settings.subtractiveColumn
          ? findHeaderValue(row, settings.subtractiveColumn)
          : ""
      );
      for (const product of matches) {
        const id = String(product.id);
        const quantity = Number(product.quantity);
        if (parsed && product.quantity != null && Number.isFinite(quantity) &&
            (quantity > 0) === (parsed.quantity > 0)) {
          reconciledManualExceptions.set(id, product);
        } else {
          disagreeingManualExceptions.add(id);
        }
      }
    }
    for (const id of disagreeingManualExceptions) {
      reconciledManualExceptions.delete(id);
    }
    // A shared vendor SKU must not release another product's conflicting override.
    const protectedKeys = buildSkuExceptionKeys(vendorProducts
      .filter((product) =>
        isVendorProductExcepted(product, manualSkuExceptionKeys) &&
        !reconciledManualExceptions.has(String(product.id))
      )
      .flatMap((product) => getVendorProductSkuValues(product)));
    for (const [id, product] of reconciledManualExceptions) {
      if (isVendorProductExcepted(product, protectedKeys)) {
        reconciledManualExceptions.delete(id);
      }
    }
  }
  const missingSheetSkuExceptionKeys = buildSkuExceptionKeys(
    settings.missingSheetSkuExceptions
  );
  const skuExceptionKeys = buildSkuExceptionKeys(
    getEffectiveSkuExceptions(settings)
  );
  const proposalRows = [];
  const invalidSamples = [];
  const representedVendorProductIds = new Set();
  const representedMissingSheetExceptionProducts = new Map();
  let unmatchedRows = 0;
  let invalidRows = 0;
  let exceptionRows = 0;

  rows.forEach((row, index) => {
    const sheetSku = findHeaderValue(row, settings.skuHeader);
    const inventoryValue = findHeaderValue(row, settings.inventoryHeader);
    const subtractiveValue =
      settings.inventoryMode !== "alphabetical" && settings.subtractiveColumn
        ? findHeaderValue(row, settings.subtractiveColumn)
        : "";

    if (!sheetSku) {
      invalidRows += 1;
      if (invalidSamples.length < 5) invalidSamples.push(`Row ${index + 2}: missing SKU`);
      return;
    }

    const matchingVendorProducts = findVendorProductsForSheetSku(
      vendorProductLookup,
      sheetSku,
      stronglyRepresentedVendorProductIds
    );

    if (matchingVendorProducts.length === 0) {
      unmatchedRows += 1;
      return;
    }

    const manageableVendorProducts = matchingVendorProducts.filter(
      (vendorProduct) => {
        representedVendorProductIds.add(String(vendorProduct.id));
        if (
          isVendorProductExcepted(vendorProduct, manualSkuExceptionKeys, [sheetSku]) &&
          !reconciledManualExceptions.has(String(vendorProduct.id))
        ) {
          exceptionRows += 1;
          return false;
        }

        if (
          isVendorProductExcepted(
            vendorProduct,
            missingSheetSkuExceptionKeys,
            [sheetSku]
          )
        ) {
          representedMissingSheetExceptionProducts.set(
            String(vendorProduct.id),
            vendorProduct
          );
        }
        return true;
      }
    );

    if (manageableVendorProducts.length === 0) return;

    const inventoryResult = parseInventoryResult(
      inventoryValue,
      settings,
      subtractiveValue
    );

    if (!inventoryResult) {
      invalidRows += 1;
      if (invalidSamples.length < 5) {
        invalidSamples.push(
          `Row ${index + 2} (${sheetSku}): ${inventoryValue || "blank"}`
        );
      }
      return;
    }

    const proposedQuantity = Number(inventoryResult.quantity || 0);
    manageableVendorProducts.forEach((vendorProduct) => {
      const currentQuantity = Number(vendorProduct.quantity || 0);
      const previousSheetUpdate = previousSheetUpdates.get(String(vendorProduct.id));
      proposalRows.push({
        rowNumber: proposalRows.length + 1,
        vendorProductId: vendorProduct.id,
        productId: vendorProduct.product_id || "",
        productSku: getVendorProductDisplaySku(vendorProduct),
        vendorSku: vendorProduct.sku || vendorProduct.label || sheetSku,
        sheetSku,
        inventoryValue,
        subtractiveValue,
        currentQuantity,
        proposedQuantity,
        previousSheetQuantity: previousSheetUpdate
          ? Number(previousSheetUpdate.quantity || 0)
          : null,
        sheetQuantity: getTrackedSheetQuantity(
          inventoryResult,
          settings.inventoryMode
        ),
        changeRequired:
          (currentQuantity > 0) !== (proposedQuantity > 0),
        status: "matched",
        errorMessage: ""
      });
    });
  });

  if (reconciledManualExceptions.size > 0) {
    await settingsService.setSkuException(
      settings.vendorId,
      Array.from(reconciledManualExceptions.values())
        .flatMap((product) => getVendorProductSkuValues(product)),
      false
    );
  }

  if (representedMissingSheetExceptionProducts.size > 0) {
    const representedSkuValues = Array.from(
      representedMissingSheetExceptionProducts.values()
    )
      .flatMap((vendorProduct) => getVendorProductSkuValues(vendorProduct));
    await settingsService.setMissingSheetSkuException(
      settings.vendorId,
      representedSkuValues,
      false
    );
  }

  const missingVendorProducts = vendorProducts.filter(
    (vendorProduct) =>
      !representedVendorProductIds.has(String(vendorProduct.id)) &&
      !isVendorProductExcepted(vendorProduct, skuExceptionKeys)
  );
  const missingSkuRows = missingVendorProducts.map((vendorProduct) => ({
    vendorProductId: vendorProduct.id,
    productId: vendorProduct.product_id || "",
    productSku: getVendorProductDisplaySku(vendorProduct),
    vendorSku: normalizeText(vendorProduct.sku || vendorProduct.label)
  }));

  const changedRows = proposalRows.filter((row) => row.changeRequired).length;
  const hasUsableRows = proposalRows.length > 0 || exceptionRows > 0;
  const reviewMessages = [];

  if (missingVendorProducts.length > 0) {
    reviewMessages.push(formatMissingVendorProducts(missingVendorProducts));
  }

  if (invalidSamples.length > 0) {
    reviewMessages.push(`Some rows need attention: ${invalidSamples.join("; ")}`);
  }

  const hasReviewErrors = reviewMessages.length > 0;
  const audit = await auditsService.stageAudit(
    {
      ...baseAudit,
      status: !hasUsableRows
        ? "failed"
        : hasReviewErrors
          ? "ready_for_review"
          : "approved",
      availableHeaders,
      previewRows,
      totalRows: rows.length,
      matchedRows: proposalRows.length,
      changedRows,
      unmatchedRows,
      missingSkuRows: missingSkuRows.length,
      invalidRows,
      exceptionRows,
      errorCount: hasReviewErrors ? missingSkuRows.length + invalidRows : hasUsableRows ? 0 : 1,
      errorMessage:
        reviewMessages.join(" ") ||
        (hasUsableRows
          ? ""
          : "No configured vendor products could be staged from this sheet.")
    },
    proposalRows,
    missingSkuRows
  );

  return {
    auditId: audit.id,
    autoApply: audit.status === "approved",
    duplicate: false,
    errors: hasUsableRows ? 0 : 1,
    staged: changedRows,
    skipped: unmatchedRows + invalidRows + exceptionRows
  };
}

async function importSheetAttachment({ settings, attachment, message }) {
  const content = attachment.content || Buffer.alloc(0);
  const attachmentHash = getAttachmentHash(content);
  const stockRemovedDate = getLocalDateText();

  if (await importsService.hasProcessedAttachment(settings.vendorId, attachmentHash)) {
    await importsService.touchProcessedAttachment({
      vendorId: settings.vendorId,
      messageUid: message.uid,
      messageId: message.messageId,
      senderEmail: settings.senderEmail,
      attachmentFilename: attachment.filename,
      attachmentHash
    });

    return {
      imported: 0,
      staged: 0,
      skipped: 0,
      errors: 0,
      duplicate: true,
      followUpsSet: 0
    };
  }

  let rows;

  try {
    rows = await parseSheetRows(content, attachment);
  } catch (error) {
    await importsService.recordImport({
      vendorId: settings.vendorId,
      messageUid: message.uid,
      messageId: message.messageId,
      senderEmail: settings.senderEmail,
      attachmentFilename: attachment.filename,
      attachmentHash,
      errorCount: 1,
      status: "failed",
      errorMessage: error.message
    });
    return {
      imported: 0,
      staged: 0,
      skipped: 0,
      errors: 1,
      duplicate: false,
      followUpsSet: 0
    };
  }

  if (rows.length === 0) {
    await importsService.recordImport({
      vendorId: settings.vendorId,
      messageUid: message.uid,
      messageId: message.messageId,
      senderEmail: settings.senderEmail,
      attachmentFilename: attachment.filename,
      attachmentHash,
      errorCount: 1,
      status: "failed",
      errorMessage: "Inventory sheet did not contain any rows."
    });

    return {
      imported: 0,
      skipped: 0,
      errors: 1,
      duplicate: false,
      followUpsSet: 0
    };
  }

  const firstRow = rows[0] || {};
  const missingHeaders = [
    !hasHeader(firstRow, settings.skuHeader) ? settings.skuHeader : "",
    !hasHeader(firstRow, settings.inventoryHeader) ? settings.inventoryHeader : "",
    settings.inventoryMode !== "alphabetical" &&
    settings.subtractiveColumn &&
    !hasHeader(firstRow, settings.subtractiveColumn)
      ? settings.subtractiveColumn
      : ""
  ].filter(Boolean);

  if (missingHeaders.length > 0) {
    const availableHeaders = Object.keys(firstRow)
      .map((header) => header.replace(/^\uFEFF/, ""))
      .filter(Boolean)
      .join(", ");

    await importsService.recordImport({
      vendorId: settings.vendorId,
      messageUid: message.uid,
      messageId: message.messageId,
      senderEmail: settings.senderEmail,
      attachmentFilename: attachment.filename,
      attachmentHash,
      errorCount: 1,
      status: "failed",
      errorMessage: `Missing header(s): ${missingHeaders.join(", ")}`
    });

    return {
      imported: 0,
      skipped: rows.length,
      errors: 1,
      duplicate: false,
      followUpsSet: 0
    };
  }

  let imported = 0;
  let skipped = Number(audit.invalidRows || 0);
  let errors = 0;
  let followUpsSet = 0;
  const missingSkuSamples = [];
  const unmatchedInventorySamples = [];
  const updateErrorSamples = [];
  const followUpErrorSamples = [];
  const sheetSkuKeys = new Set();
  const vendorProducts = (await catalogService.getActiveCatalogVendorProductsByVendorId(
    settings.vendorId
  )).filter((product) => !product.discontinued);
  const vendorProductLookup = buildVendorProductSkuLookup(vendorProducts);
  const stronglyRepresentedVendorProductIds =
    getStronglyRepresentedVendorProductIds(
      vendorProductLookup,
      rows,
      settings.skuHeader
    );
  const skuExceptionKeys = buildSkuExceptionKeys(
    getEffectiveSkuExceptions(settings)
  );
  const sheetManagedProductUpdates = new Map();

  for (const row of rows) {
    const sku = findHeaderValue(row, settings.skuHeader);
    const inventoryValue = findHeaderValue(row, settings.inventoryHeader);
    const subtractiveValue =
      settings.inventoryMode !== "alphabetical" && settings.subtractiveColumn
        ? findHeaderValue(row, settings.subtractiveColumn)
        : "";

    if (sku) {
      addSkuMatchKeys(sheetSkuKeys, sku);
    }

    if (!sku) {
      skipped += 1;

      if (missingSkuSamples.length < 5) {
        missingSkuSamples.push(JSON.stringify(row).slice(0, 180));
      }

      continue;
    }

    const vendorProduct = findVendorProductForSheetSku(
      vendorProductLookup,
      sku,
      stronglyRepresentedVendorProductIds
    );

    if (!vendorProduct) {
      skipped += 1;
      continue;
    }

    if (isVendorProductExcepted(vendorProduct, skuExceptionKeys, [sku])) {
      skipped += 1;
      continue;
    }

    const inventoryResult = parseInventoryResult(
      inventoryValue,
      settings,
      subtractiveValue
    );

    if (!inventoryResult) {
      skipped += 1;

      if (unmatchedInventorySamples.length < 5) {
        unmatchedInventorySamples.push(
          settings.inventoryMode !== "alphabetical" && settings.subtractiveColumn
            ? `${sku} => ${settings.inventoryHeader}: ${inventoryValue || "blank"}, ${settings.subtractiveColumn}: ${subtractiveValue || "blank"}`
            : `${sku} => ${inventoryValue || "blank"}`
        );
      }

      continue;
    }

    const quantity = inventoryResult.quantity;
    const trackedSheetQuantity = getTrackedSheetQuantity(
      inventoryResult,
      settings.inventoryMode
    );
    const sheetManagedProductUpdate =
      trackedSheetQuantity !== null
        ? {
            vendorId: settings.vendorId,
            vendorProductId: vendorProduct.id,
            productId: vendorProduct.product_id || "",
            sku: getVendorProductDisplaySku(vendorProduct),
            sheetSku: sku,
            quantity: trackedSheetQuantity,
            inventoryValue,
            subtractiveValue,
            attachmentFilename: attachment.filename,
            messageId: message.messageId
          }
        : null;

    try {
      const currentIsAvailable = Number(vendorProduct.quantity || 0) > 0;
      const nextIsAvailable = quantity > 0;
      const stockWasRemoved = currentIsAvailable && !nextIsAvailable;

      if (currentIsAvailable === nextIsAvailable) {
        if (sheetManagedProductUpdate) {
          sheetManagedProductUpdates.set(
            vendorProduct.id,
            sheetManagedProductUpdate
          );
        }

        skipped += 1;
        continue;
      }

      const updateResult = await productsService.setVendorProductQuantity({
        vendorId: settings.vendorId,
        vendorProductId: vendorProduct.id,
        quantity,
        vendorProduct
      });
      vendorProduct.quantity = quantity;

      if (sheetManagedProductUpdate) {
        sheetManagedProductUpdates.set(
          vendorProduct.id,
          sheetManagedProductUpdate
        );
      }

      if (stockWasRemoved) {
        try {
          const followUpResult = await setBackorderFollowUpForStockRemoval({
            followUpDate: stockRemovedDate,
            sku:
              updateResult.sku ||
              vendorProduct.product_sku ||
              getVendorProductDisplaySku(vendorProduct)
          });

          if (followUpResult.followUpSet) {
            followUpsSet += 1;
          }
        } catch (error) {
          errors += 1;
          if (followUpErrorSamples.length < 5) {
            followUpErrorSamples.push(`${sku}: ${error.message}`);
          }
          console.error("Auto inventory follow-up update failed.", {
            vendorId: settings.vendorId,
            sku,
            error: error.message
          });
        }
      }

      imported += 1;
    } catch (error) {
      errors += 1;
      if (updateErrorSamples.length < 5) {
        updateErrorSamples.push(`${sku}: ${error.message}`);
      }
      console.error("Auto inventory row import failed.", {
        vendorId: settings.vendorId,
        sku,
        error: error.message
      });
    }
  }

  await productUpdatesService.replaceVendorProductUpdatesForVendor({
    vendorId: settings.vendorId,
    updates: Array.from(sheetManagedProductUpdates.values())
  });

  const failureDetails = [];

  if (missingSkuSamples.length > 0) {
    failureDetails.push(`Rows missing SKU: ${missingSkuSamples.join(" | ")}`);
  }

  if (unmatchedInventorySamples.length > 0) {
    const modeDetails =
      settings.inventoryMode === "alphabetical"
        ? `Expected in-stock phrases: ${settings.inStockPhrases.join(" : ") || "none"}; out-of-stock phrases: ${settings.outOfStockPhrases.join(" : ") || "none"}.`
        : settings.subtractiveColumn
          ? `Expected numerical values for ${settings.inventoryHeader} and ${settings.subtractiveColumn}.`
          : "Expected a numerical inventory value.";

    failureDetails.push(
      `Unrecognized inventory values: ${unmatchedInventorySamples.join(" | ")}. ${modeDetails}`
    );
  }

  if (updateErrorSamples.length > 0) {
    failureDetails.push(`SKU Nexus update errors: ${updateErrorSamples.join(" | ")}`);
  }

  if (followUpErrorSamples.length > 0) {
    failureDetails.push(
      `Backorder follow-up update errors: ${followUpErrorSamples.join(" | ")}`
    );
  }

  const missingVendorProducts = vendorProducts.filter(
    (vendorProduct) =>
      !isVendorProductExcepted(vendorProduct, skuExceptionKeys) &&
      !isVendorProductRepresentedInSheet(vendorProduct, sheetSkuKeys)
  );

  if (missingVendorProducts.length > 0) {
    failureDetails.push(formatMissingVendorProducts(missingVendorProducts));
  }

  await importsService.recordImport({
    vendorId: settings.vendorId,
    messageUid: message.uid,
    messageId: message.messageId,
    senderEmail: settings.senderEmail,
    attachmentFilename: attachment.filename,
    attachmentHash,
    importedCount: imported,
    skippedCount: skipped,
    errorCount: errors,
    status:
      errors > 0 || failureDetails.length > 0
        ? "completed_with_errors"
        : "completed",
    errorMessage: failureDetails.join(" ").slice(0, 1000)
  });

  return {
    imported,
    skipped,
    errors,
    duplicate: false,
    followUpsSet
  };
}

async function setBackorderFollowUpForStockRemoval({ sku, followUpDate }) {
  const safeSku = normalizeText(sku);

  if (!safeSku) {
    return {
      followUpSet: false,
      reason: "missing_sku"
    };
  }

  const details = await catalogService.getProductDetails(safeSku);

  if (details.availability !== "Backorder") {
    return {
      availability: details.availability,
      followUpSet: false,
      reason: "not_backordered",
      sku: safeSku
    };
  }

  const result = await productsService.setProductFollowUp({
    sku: details.sku || safeSku,
    followUpDate,
    followUpNoEta: false
  });

  return {
    followUpDate: result.followUpDate,
    followUpSet: true,
    sku: result.sku || details.sku || safeSku
  };
}

async function applyStagedInventoryAudit(auditId) {
  const audit = await auditsService.getAuditRecord(auditId);

  if (!audit) {
    const error = new Error("Inventory sheet audit not found.");
    error.statusCode = 404;
    throw error;
  }

  if (audit.status === "applied") {
    return {
      applied: audit.appliedCount,
      auditId: audit.id,
      duplicate: true,
      errors: audit.errorCount,
      skipped: audit.skippedCount,
      status: audit.status
    };
  }

  if (!["approved", "applying"].includes(audit.status)) {
    const error = new Error("This inventory sheet has not been approved.");
    error.statusCode = 409;
    throw error;
  }

  await auditsService.setStatus(audit.id, "applying", {
    errorCount: 0,
    errorMessage: ""
  });
  const [proposalRows, vendorProducts] = await Promise.all([
    auditsService.getProposalRows(audit.id),
    catalogService.getActiveCatalogVendorProductsByVendorId(audit.vendorId)
  ]);
  const vendorProductsById = new Map(
    vendorProducts.map((vendorProduct) => [String(vendorProduct.id), vendorProduct])
  );
  const mapping = audit.mapping || {};
  const stockRemovedDate = getLocalDateText();
  const sheetManagedProductUpdates = new Map();
  const updateErrors = [];
  let applied = audit.appliedCount;
  let skipped = 0;
  let followUpsSet = 0;

  for (const proposal of proposalRows) {
    if (!proposal.selected) {
      skipped += 1;
      continue;
    }

    const vendorProduct = vendorProductsById.get(proposal.vendorProductId);

    if (vendorProduct?.discontinued) {
      skipped += 1;
      continue;
    }

    if (!vendorProduct) {
      skipped += 1;
      updateErrors.push(`${proposal.productSku || proposal.sheetSku}: vendor product is no longer active`);
      continue;
    }

    const trackedQuantity =
      proposal.sheetQuantity === null
        ? proposal.proposedQuantity
        : proposal.sheetQuantity;
    const sheetManagedProductUpdate = {
      vendorId: audit.vendorId,
      vendorProductId: proposal.vendorProductId,
      productId: proposal.productId || vendorProduct.product_id || "",
      sku: proposal.productSku || getVendorProductDisplaySku(vendorProduct),
      sheetSku: proposal.sheetSku,
      quantity: trackedQuantity,
      inventoryValue: proposal.inventoryValue,
      subtractiveValue: proposal.subtractiveValue,
      attachmentFilename: audit.attachmentFilename,
      messageId: audit.messageId
    };

    const currentIsAvailable = Number(vendorProduct.quantity || 0) > 0;
    const nextIsAvailable = Number(proposal.proposedQuantity || 0) > 0;
    const stockWasRemoved =
      !nextIsAvailable &&
      (currentIsAvailable || Number(proposal.currentQuantity || 0) > 0);
    let inventoryApplied = false;

    if (currentIsAvailable === nextIsAvailable) {
      sheetManagedProductUpdates.set(
        proposal.vendorProductId,
        sheetManagedProductUpdate
      );
      skipped += 1;
      inventoryApplied = true;
    } else {
      try {
        await productsService.setVendorProductQuantity({
          vendorId: audit.vendorId,
          vendorProductId: proposal.vendorProductId,
          quantity: proposal.proposedQuantity,
          vendorProduct
        });
        vendorProduct.quantity = proposal.proposedQuantity;
        sheetManagedProductUpdates.set(
          proposal.vendorProductId,
          sheetManagedProductUpdate
        );
        applied += 1;
        inventoryApplied = true;
      } catch (error) {
        updateErrors.push(
          `${proposal.productSku || proposal.sheetSku}: ${error.message}`
        );
      }
    }

    if (inventoryApplied && stockWasRemoved) {
      try {
        const followUpResult = await setBackorderFollowUpForStockRemoval({
          followUpDate: stockRemovedDate,
          sku:
            proposal.productSku || getVendorProductDisplaySku(vendorProduct)
        });

        if (followUpResult.followUpSet) followUpsSet += 1;
      } catch (error) {
        updateErrors.push(
          `${proposal.productSku || proposal.sheetSku} follow-up: ${error.message}`
        );
      }
    }
  }

  await productUpdatesService.replaceVendorProductUpdatesForVendor({
    vendorId: audit.vendorId,
    updates: Array.from(sheetManagedProductUpdates.values())
  });

  const errorMessage = updateErrors.slice(0, 20).join(" | ");
  const status = updateErrors.length > 0 ? "failed" : "applied";
  await importsService.recordImport({
    vendorId: audit.vendorId,
    messageUid: audit.messageUid,
    messageId: audit.messageId,
    senderEmail: audit.senderEmail,
    attachmentFilename: audit.attachmentFilename,
    attachmentHash: audit.attachmentHash,
    importedCount: applied,
    skippedCount: skipped,
    errorCount: updateErrors.length,
    status: updateErrors.length > 0 ? "completed_with_errors" : "completed",
    errorMessage
  });
  await auditsService.setStatus(audit.id, status, {
    appliedCount: applied,
    skippedCount: skipped,
    errorCount: updateErrors.length,
    errorMessage
  });

  return {
    applied,
    auditId: audit.id,
    errors: updateErrors.length,
    followUpsSet,
    inventoryMode: mapping.inventoryMode || "numerical",
    skipped,
    status
  };
}

async function processParsedMessageForSettings(
  { uid, parsed, requireMatchingHeaders = false },
  settings,
  senderSettings = []
) {
  const senderEmails = getSenderEmails(parsed);

  if (!senderEmails.includes(settings.senderEmail)) {
    return {
      imported: 0,
      skipped: 0,
      errors: 0,
      attachments: 0,
      shouldLabel: false
    };
  }

  const sheetAttachments = (parsed.attachments || []).filter(
    isInventorySheetAttachment
  );
  const totals = {
    imported: 0,
    staged: 0,
    skipped: 0,
    errors: 0,
    attachments: 0,
    followUpsSet: 0,
    shouldLabel: false
  };

  for (const attachment of sheetAttachments) {
    if ((requireMatchingHeaders || senderSettings.length > 1) &&
        !(await matchesConfiguredAttachment(attachment, settings, senderSettings))) {
      continue;
    }
    totals.shouldLabel = true;
    const result = await stageSheetAttachment({
      settings,
      attachment,
      message: {
        uid: String(uid),
        messageId: normalizeText(parsed.messageId),
        subject: normalizeText(parsed.subject)
      }
    });

    totals.attachments += result.duplicate ? 0 : 1;
    totals.staged += result.staged || 0;
    totals.skipped += result.skipped;
    totals.errors += result.errors;
    totals.followUpsSet += result.followUpsSet || 0;

    if (result.autoApply && result.auditId) {
      const appliedResult = await applyStagedInventoryAudit(result.auditId);
      totals.imported += appliedResult.applied || 0;
      totals.errors += appliedResult.errors || 0;
      totals.followUpsSet += appliedResult.followUpsSet || 0;
    }
  }

  return totals;
}

async function processMessageForSettings({ uid, source }, settings, senderSettings) {
  const parsed = await simpleParser(source);

  return processParsedMessageForSettings({ uid, parsed }, settings, senderSettings);
}

async function processInventoryMessageSource({ auditId = "", messageUid, source, senderScan }) {
  let settingsList = await settingsService.getEnabledSettings();
  const allSettings = settingsList;
  const parsed = await simpleParser(source);

  if (senderScan) {
    // Keep all sender mappings for collision checks, but only import for the edited vendor.
    settingsList = allSettings.filter(
      (settings) => settings.vendorId === senderScan.vendorId &&
        settings.senderEmail === senderScan.senderEmail
    );
  } else if (auditId) {
    const audit = await auditsService.getAuditRecord(auditId);

    if (!audit || audit.isLegacy) {
      const error = new Error("Inventory sheet audit not found for remapping.");
      error.statusCode = 404;
      throw error;
    }

    const senderSettings = allSettings.filter(
      (settings) => settings.senderEmail === audit.senderEmail
    );
    if (senderSettings.length > 1) {
      const belongsToAnotherVendor = await Promise.all(
        senderSettings
          .filter((settings) => settings.vendorId !== audit.vendorId)
          .map((settings) => matchesConfiguredSheet(parsed, settings, senderSettings))
      );
      if (belongsToAnotherVendor.some(Boolean)) {
        const error = new Error(
          "This inventory sheet matches another vendor's configured columns. Reject this card instead of remapping it."
        );
        error.statusCode = 409;
        throw error;
      }
    }

    settingsList = allSettings
      .filter((settings) => settings.vendorId === audit.vendorId)
      .map((settings) => applyAuditMappingToSettings(settings, audit));
  }

  const totals = {
    imported: 0,
    staged: 0,
    skipped: 0,
    errors: 0,
    attachments: 0,
    followUpsSet: 0,
    shouldLabel: false
  };

  for (const settings of settingsList) {
    const senderSettings = allSettings.filter(
      (candidate) => candidate.senderEmail === settings.senderEmail
    );
    const result = await processParsedMessageForSettings(
      {
        uid: messageUid,
        parsed,
        requireMatchingHeaders: Boolean(senderScan)
      },
      settings,
      senderSettings
    );

    totals.imported += result.imported;
    totals.staged += result.staged || 0;
    totals.skipped += result.skipped;
    totals.errors += result.errors;
    totals.attachments += result.attachments;
    totals.followUpsSet += result.followUpsSet || 0;
    totals.shouldLabel = totals.shouldLabel || result.shouldLabel;
  }

  return totals;
}

async function shouldLabelMessageForSettings({ source }, settings) {
  const parsed = await simpleParser(source);
  const senderEmails = getSenderEmails(parsed);

  if (!senderEmails.includes(settings.senderEmail)) {
    return false;
  }

  return (parsed.attachments || []).some(isInventorySheetAttachment);
}

async function applyVendorInventoryLabel(client, uid) {
  if (!vendorInventoryLabel) {
    return false;
  }

  await client.messageFlagsAdd(
    String(uid),
    [vendorInventoryLabel],
    {
      uid: true,
      useLabels: true
    }
  );

  await archiveVendorInventoryEmail(client, uid);

  return true;
}

async function getArchiveMailboxPath(client) {
  const mailboxes = await client.list();
  const archiveMailbox = mailboxes.find(
    (mailbox) =>
      mailbox?.specialUse === "\\All" ||
      mailbox?.specialUse === "\\Archive"
  );

  return archiveMailbox?.path || "[Gmail]/All Mail";
}

async function archiveVendorInventoryEmail(client, uid) {
  const archiveMailboxPath = await getArchiveMailboxPath(client);

  try {
    const moved = await client.messageMove(String(uid), archiveMailboxPath, {
      uid: true
    });

    if (moved) {
      return true;
    }
  } catch (error) {
    console.warn("Unable to move vendor inventory email to archive mailbox.", {
      uid,
      archiveMailboxPath,
      error: error.message
    });
  }

  await client.messageFlagsRemove(String(uid), gmailInboxLabels, {
    uid: true,
    useLabels: true
  });

  return true;
}

async function runAutoInventoryImport() {
  const settingsList = await settingsService.getEnabledSettings();

  if (settingsList.length === 0) {
    return {
      ok: true,
      vendors: 0,
      messages: 0,
      attachments: 0,
      labeled: 0,
      imported: 0,
      staged: 0,
      skipped: 0,
      followUpsSet: 0,
      errors: 0
    };
  }

  const client = new ImapFlow(getImapConfig());
  const totals = {
    ok: true,
    vendors: settingsList.length,
    messages: 0,
    attachments: 0,
    labeled: 0,
    imported: 0,
    staged: 0,
    skipped: 0,
    followUpsSet: 0,
    errors: 0
  };
  const labeledUids = new Set();
  const messagesToLabel = new Map();
  const settingsBySender = new Map();
  for (const settings of settingsList) {
    const senderSettings = settingsBySender.get(settings.senderEmail) || [];
    senderSettings.push(settings);
    settingsBySender.set(settings.senderEmail, senderSettings);
  }

  await client.connect();
  const lock = await client.getMailboxLock("INBOX");

  try {
    const since = getLookbackDate();

    for (const settings of settingsList) {
      const uids =
        (await client.search(
          {
            from: settings.senderEmail,
            since
          },
          { uid: true }
        )) || [];
      const messages = [];

      for (const uid of uids) {
        const message = await client.fetchOne(
          String(uid),
          { internalDate: true },
          { uid: true }
        );

        if (!message) {
          continue;
        }

        messages.push({
          uid,
          internalDate: message.internalDate
        });
      }

      const senderSettings = settingsBySender.get(settings.senderEmail);
      let latestMessage = getLatestMessage(messages);
      let latestMessageWithSource;

      if (senderSettings.length > 1) {
        const newestFirst = messages.sort((left, right) =>
          getMessageDateValue(right) - getMessageDateValue(left) ||
          Number(right.uid) - Number(left.uid)
        );
        latestMessage = null;
        for (const message of newestFirst) {
          const fetched = await client.fetchOne(
            String(message.uid),
            { internalDate: true, source: true },
            { uid: true }
          );
          if (!fetched?.source) {
            continue;
          }
          const parsed = await simpleParser(fetched.source);
          if (await matchesConfiguredSheet(parsed, settings, senderSettings)) {
            latestMessage = message;
            latestMessageWithSource = fetched;
            break;
          }
        }
      }

      for (const message of messages) {
        messagesToLabel.set(String(message.uid), {
          message,
          settings,
          senderSettings
        });
      }

      if (!latestMessage) {
        continue;
      }

      console.log("Auto inventory vendor import started.", {
        vendorId: settings.vendorId,
        senderEmail: settings.senderEmail,
        inboxMessages: messages.length,
        latestUid: String(latestMessage.uid)
      });

      latestMessageWithSource ||= await client.fetchOne(
        String(latestMessage.uid),
        { internalDate: true, source: true },
        { uid: true }
      );

      if (!latestMessageWithSource?.source) {
        console.warn("Auto inventory latest message had no source.", {
          vendorId: settings.vendorId,
          latestUid: String(latestMessage.uid)
        });
        continue;
      }

      totals.messages += 1;
      const result = await processMessageForSettings(
        {
          uid: latestMessage.uid,
          internalDate:
            latestMessageWithSource.internalDate || latestMessage.internalDate,
          source: latestMessageWithSource.source
        },
        settings,
        senderSettings
      );

      totals.attachments += result.attachments;
      totals.imported += result.imported;
      totals.staged += result.staged || 0;
      totals.skipped += result.skipped;
      totals.followUpsSet += result.followUpsSet || 0;
      totals.errors += result.errors;

      console.log("Auto inventory vendor import completed.", {
        vendorId: settings.vendorId,
        imported: result.imported,
        staged: result.staged || 0,
        skipped: result.skipped,
        errors: result.errors,
        attachments: result.attachments,
        followUpsSet: result.followUpsSet || 0
      });

    }

    for (const [uid, { message, settings, senderSettings }] of messagesToLabel) {
      try {
        const fetched = await client.fetchOne(
          uid, { internalDate: true, source: true }, { uid: true }
        );
        if (!fetched?.source) {
          continue;
        }
        const parsed = await simpleParser(fetched.source);
        const shouldLabel = senderSettings.length > 1
          ? (await Promise.all(senderSettings.map((candidate) =>
              matchesConfiguredSheet(parsed, candidate, senderSettings)
            ))).some(Boolean)
          : await shouldLabelMessageForSettings({ source: fetched.source }, settings);
        if (shouldLabel && !labeledUids.has(uid) &&
            await applyVendorInventoryLabel(client, message.uid)) {
          labeledUids.add(uid);
          totals.labeled += 1;
        }
      } catch (error) {
        totals.errors += 1;
        console.error("Unable to label or archive vendor inventory email.", {
          uid, label: vendorInventoryLabel, error: error.message
        });
      }
    }
  } finally {
    lock.release();
    await client.logout();
  }

  return totals;
}

module.exports = {
  applyStagedInventoryAudit,
  processInventoryMessageSource,
  getSheetPreview,
  getSheetData,
  runAutoInventoryImport,
  _test: {
    applyAuditMappingToSettings,
    createSheetData,
    getTrackedSheetQuantity,
    matchesConfiguredSheet,
    parseInventoryResult,
    stageSheetAttachment
  }
};
