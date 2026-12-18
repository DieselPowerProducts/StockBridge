const express = require("express");
const shopifyController = require("../controllers/shopify.controller");

const router = express.Router();

router.post("/shopify/orders/resolve", shopifyController.resolveOrder);
router.post("/shopify/products/discontinue", shopifyController.discontinueProduct);
router.post(
  "/shopify/products/availability",
  shopifyController.updateProductAvailability
);
router.post(
  "/shopify/products/availability/sync-state",
  shopifyController.syncAvailabilityStateFromShopify
);

module.exports = router;
