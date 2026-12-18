const assert = require("node:assert/strict");
const test = require("node:test");
const { _test } = require("./gmailInventory.service");

const senderJob = {
  kind: "sender-scan", jobKey: "job-1", mailboxEmail: "stock@example.com",
  vendorId: "vendor-1", senderEmail: "feeds@example.com", scanId: "scan-1"
};
const client = { getAccessToken: async () => "mock-token" };

test("sender scans include archived mail and stop at the first matching duplicate", async (t) => {
  const processed = [];
  const archived = [];
  t.mock.method(require("./vendorAutoInventoryImports.service"),
    "getLastSuccessfulImportForVendor", async () => "");
  t.mock.method(require("./autoInventory.service"), "processInventoryMessageSource",
    async ({ messageUid, senderScan }) => {
      assert.deepEqual(senderScan, { vendorId: "vendor-1", senderEmail: "feeds@example.com" });
      processed.push(messageUid);
      return { shouldLabel: messageUid === "duplicate", attachments: 0 };
    });
  t.mock.method(global, "fetch", async (url, options) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/messages")) {
      assert.equal(searchParams.has("labelIds"), false);
      assert.match(searchParams.get("q"), /newer_than:\d+d from:"feeds@example.com" has:attachment/);
      return Response.json({ messages: [{ id: "other" }, { id: "duplicate" }, { id: "older" }] });
    }
    if (pathname.endsWith("/labels")) {
      const [name] = _test.getMessageLabelNames({ shouldLabelInventory: true });
      return Response.json({ labels: [{ name, id: "inventory" }] });
    }
    if (pathname.endsWith("/modify")) {
      archived.push(pathname.split("/").at(-2));
      assert.deepEqual(JSON.parse(options.body), { addLabelIds: ["inventory"], removeLabelIds: ["INBOX"] });
      return Response.json({});
    }
    return Response.json({ raw: "Y3N2", internalDate: "1000" });
  });
  await _test.scanSenderPage(client, _test.normalizeQueueJob(senderJob));
  assert.deepEqual(processed, ["other", "duplicate"]);
  assert.deepEqual(archived, ["duplicate"]);
});

test("sender scans continue across pages but never replay pre-import mail", async (t) => {
  const publish = t.mock.method(require("./gmailInventoryEvents.service"),
    "publishSenderScan", async () => ({}));
  t.mock.method(require("./vendorAutoInventoryImports.service"),
    "getLastSuccessfulImportForVendor", async () => new Date(2000).toISOString());
  t.mock.method(global, "fetch", async (url) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/messages")) {
      return Response.json(searchParams.get("pageToken")
        ? { messages: [{ id: "stale" }] } : { nextPageToken: "next" });
    }
    return Response.json({ internalDate: "1000" });
  });
  await _test.scanSenderPage(client, senderJob);
  const nextJob = publish.mock.calls[0].arguments[0];
  assert.deepEqual(nextJob, { ...senderJob, pageToken: "next" });
  assert.equal((await _test.scanSenderPage(client, nextJob)).reason, "already-current");
});

test("a superseded sender scan exits before connecting to Gmail", async (t) => {
  const oldMailbox = process.env.GMAIL_API_USER;
  process.env.GMAIL_API_USER = senderJob.mailboxEmail;
  t.after(() => {
    if (oldMailbox === undefined) delete process.env.GMAIL_API_USER;
    else process.env.GMAIL_API_USER = oldMailbox;
  });
  t.mock.method(require("./vendorAutoInventorySettings.service"), "getSettings",
    async () => ({ enabled: true, senderEmail: "different@example.com" }));
  const result = await require("./gmailInventory.service").processQueuedJob(senderJob);
  assert.equal(result.reason, "settings-changed");
});

test("decodes Gmail Pub/Sub notification data", () => {
  const data = Buffer.from(
    JSON.stringify({
      emailAddress: "StockCheck@DieselPowerProducts.com",
      historyId: "123456789"
    })
  ).toString("base64");

  assert.deepEqual(
    _test.decodePushMessage({
      message: {
        data,
        messageId: "pubsub-1"
      }
    }),
    {
      emailAddress: "stockcheck@dieselpowerproducts.com",
      historyId: "123456789",
      messageId: "pubsub-1"
    }
  );
});

test("encrypts Gmail refresh tokens with authenticated encryption", () => {
  const previousKey = process.env.GMAIL_OAUTH_TOKEN_ENCRYPTION_KEY;
  process.env.GMAIL_OAUTH_TOKEN_ENCRYPTION_KEY = "test-encryption-key";

  try {
    const encrypted = _test.encryptRefreshToken("refresh-token");

    assert.notEqual(encrypted.ciphertext, "refresh-token");
    assert.equal(_test.decryptRefreshToken({
      refresh_token_ciphertext: encrypted.ciphertext,
      refresh_token_iv: encrypted.iv,
      refresh_token_auth_tag: encrypted.authTag
    }), "refresh-token");
  } finally {
    if (previousKey === undefined) {
      delete process.env.GMAIL_OAUTH_TOKEN_ENCRYPTION_KEY;
    } else {
      process.env.GMAIL_OAUTH_TOKEN_ENCRYPTION_KEY = previousKey;
    }
  }
});

test("selects Gmail labels for inventory replies and inventory sheets", () => {
  const previousStockCheckLabel = process.env.STOCK_CHECK_GMAIL_LABEL;
  const previousInventoryLabel = process.env.AUTO_INVENTORY_GMAIL_LABEL;
  process.env.STOCK_CHECK_GMAIL_LABEL = "Stock Check Replies";
  process.env.AUTO_INVENTORY_GMAIL_LABEL = "Vendor Sheets";

  try {
    assert.deepEqual(
      _test.getMessageLabelNames({
        inventoryAuditMatched: true,
        shouldLabelInventory: true
      }),
      ["Stock Check Replies", "Vendor Sheets"]
    );
    assert.deepEqual(
      _test.getMessageLabelNames({
        inventoryAuditMatched: true
      }),
      ["Stock Check Replies"]
    );
  } finally {
    if (previousStockCheckLabel === undefined) {
      delete process.env.STOCK_CHECK_GMAIL_LABEL;
    } else {
      process.env.STOCK_CHECK_GMAIL_LABEL = previousStockCheckLabel;
    }

    if (previousInventoryLabel === undefined) {
      delete process.env.AUTO_INVENTORY_GMAIL_LABEL;
    } else {
      process.env.AUTO_INVENTORY_GMAIL_LABEL = previousInventoryLabel;
    }
  }
});

test("compares Gmail history IDs without losing integer precision", () => {
  assert.equal(
    _test.isHistoryAtOrBeyond("99999999999999999999", "99999999999999999998"),
    true
  );
  assert.equal(_test.isHistoryAtOrBeyond("123", "124"), false);
  assert.equal(_test.isHistoryAtOrBeyond("", "124"), false);
  assert.equal(
    _test.getLatestHistoryId("123", "99999999999999999999", "456"),
    "99999999999999999999"
  );
});

test("uses a SQL-safe numeric Gmail history ID pattern", () => {
  assert.equal(_test.gmailHistoryIdSqlPattern, "^[0-9]+$");
});

test("finds the original inventory attachment by content hash", () => {
  const wantedContent = Buffer.from("Item,Available\nABC,4\n");
  const otherContent = Buffer.from("other");
  const attachment = _test.findInventorySheetAttachment(
    [
      { filename: "inventory.csv", content: otherContent },
      { filename: "renamed.csv", content: wantedContent }
    ],
    {
      attachmentFilename: "inventory.csv",
      attachmentHash: require("crypto")
        .createHash("sha256")
        .update(wantedContent)
        .digest("hex")
    }
  );

  assert.equal(attachment.filename, "renamed.csv");
});

test("normalizes Gmail queue jobs", () => {
  assert.deepEqual(
    _test.normalizeQueueJob({
      gmailMessageId: " gmail-1 ",
      jobKey: " job-1 ",
      kind: " gmail-message ",
      mailboxEmail: " StockCheck@DieselPowerProducts.com "
    }),
    {
      auditId: "",
      gmailMessageId: "gmail-1",
      jobKey: "job-1",
      kind: "gmail-message",
      mailboxEmail: "stockcheck@dieselpowerproducts.com",
      pageToken: "",
      retryToken: "",
      rfcMessageId: "",
      startHistoryId: "",
      targetHistoryId: ""
    }
  );

  assert.throws(
    () => _test.normalizeQueueJob({ kind: "gmail-message" }),
    /Invalid Gmail queue job/
  );
});
