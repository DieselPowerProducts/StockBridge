import type { Product, ProductStockUpdate } from "../../types";

export function applyProductStockUpdate(
  products: Product[],
  productStockUpdate: ProductStockUpdate | null
) {
  if (!productStockUpdate) {
    return products;
  }

  return products.map((product) =>
    product.sku === productStockUpdate.sku && product.availability !== "Discontinued"
      ? {
          ...product,
          qtyAvailable: productStockUpdate.qtyAvailable,
          availability: productStockUpdate.availability,
          followUpDate:
            productStockUpdate.followUpDate === undefined
              ? product.followUpDate
              : productStockUpdate.followUpDate,
          hiddenFromStockCheck:
            productStockUpdate.hiddenFromStockCheck === undefined
              ? product.hiddenFromStockCheck
              : productStockUpdate.hiddenFromStockCheck
        }
      : product
  );
}
