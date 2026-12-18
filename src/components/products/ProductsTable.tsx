import type { Product } from "../../types";

type ProductsTableProps = {
  emptyMessage?: string;
  products: Product[];
  onOpenNotes: (sku: string) => void;
  showFollowUp?: boolean;
  showVendorEmailStatus?: boolean;
};

function getAvailabilityClass(product: Product) {
  if (product.availability === "Discontinued") return "availability-discontinued";
  if (product.availability === "Available") {
    return "availability-available";
  }

  if (product.availability === "Built to Order") {
    return "availability-built-to-order";
  }

  return "availability-backorder";
}

function formatFollowUpDate(value: string) {
  if (!value) {
    return "";
  }

  const [year, month, day] = value.split("-").map(Number);

  if (!year || !month || !day) {
    return value;
  }

  return new Date(year, month - 1, day).toLocaleDateString();
}

export function ProductsTable({
  emptyMessage = "No products found yet.",
  products,
  onOpenNotes,
  showFollowUp = true,
  showVendorEmailStatus = false
}: ProductsTableProps) {
  return (
    <div className="products-table-scroll">
    <table>
      <thead>
        <tr>
          <th>SKU</th>
          <th>Name</th>
          <th>Availability</th>
          {showFollowUp && <th>Follow Up</th>}
        </tr>
      </thead>
      <tbody>
        {products.length === 0 ? (
          <tr>
            <td colSpan={showFollowUp ? 4 : 3}>{emptyMessage}</td>
          </tr>
        ) : (
          products.map((product) => (
            <tr key={product.id}>
              <td>
                <div className="sku-cell-content">
                  <button
                    type="button"
                    className="sku-link"
                    onClick={() => onOpenNotes(product.sku)}
                  >
                    {product.sku}
                  </button>

                  {showVendorEmailStatus && product.vendorEmailSent && (
                    <span
                      className="sku-email-sent-icon"
                      aria-label="Vendor emailed"
                      title="Vendor emailed"
                    >
                      <svg aria-hidden="true" viewBox="0 0 24 24" focusable="false">
                        <path d="M4 5h16c1.1 0 2 .9 2 2v10c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V7c0-1.1.9-2 2-2Zm0 3.2V17h16V8.2l-8 5-8-5Zm1.2-1.2 6.8 4.2L18.8 7H5.2Z" />
                      </svg>
                    </span>
                  )}
                </div>
              </td>
              <td>{product.name}</td>
              <td>
                <span
                  className={`availability-badge ${getAvailabilityClass(product)}`}
                  title={`Quantity available: ${product.qtyAvailable}`}
                >
                  {product.availability}
                </span>
              </td>
              {showFollowUp && (
                <td>
                  {product.followUpDate
                    ? formatFollowUpDate(product.followUpDate)
                    : ""}
                </td>
              )}
            </tr>
          ))
        )}
      </tbody>
    </table>
    </div>
  );
}
