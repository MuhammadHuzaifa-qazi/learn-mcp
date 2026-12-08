export type OrderStatus = "pending" | "paid" | "shipped" | "cancelled";
export type CreatableOrderStatus = "pending" | "paid" | "shipped";
export type SummaryDimension = "month" | "product" | "customer";

export interface OrderLineItem {
  productId: string;
  sku: string;
  productName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface OrderItem {
  orderId: string;
  orderDate: string;
  status: OrderStatus;
  customerId: string;
  customerName: string;
  city: string;
  lineCount: number;
  totalUnits: number;
  orderTotal: number;
  items: OrderLineItem[];
}

export interface OrdersTablePayload {
  organizationId: string;
  organizationName?: string;
  currency?: string;
  appliedFilters: {
    dateFrom: string | null;
    dateTo: string | null;
    customer: string | null;
    product: string | null;
    status: OrderStatus | null;
    limit: number;
  };
  returnedCount: number;
  hasMore: boolean;
  nextCursor: string | null;
  orders: OrderItem[];
  truncatedCount?: number;
  summaryText: string;
}

export interface SalesSummaryRow {
  month?: string;
  productId?: string;
  sku?: string;
  productName?: string;
  categoryName?: string;
  customerId?: string;
  customerName?: string;
  city?: string;
  orderCount?: number;
  unitsSold?: number;
  revenue?: number;
  totalSpend?: number;
  [key: string]: unknown;
}

export interface SalesChartPayload {
  organizationId: string;
  organizationName?: string;
  currency?: string;
  groupBy: SummaryDimension;
  appliedFilters: {
    year: number | null;
    dateFrom: string | null;
    dateTo: string | null;
    limit: number;
  };
  totals: {
    orderCount: number;
    unitsSold: number;
    totalRevenue: number;
  };
  rowCount: number;
  rows: SalesSummaryRow[];
  truncatedCount?: number;
  summaryText: string;
}

export interface OrderFormCustomerOption {
  customerId: string;
  name: string;
  city: string;
  email: string;
}

export interface OrderFormProductOption {
  productId: string;
  sku: string;
  name: string;
  categoryName: string;
  catalogPrice: number;
}

export interface OrderFormPayload {
  organizationId: string;
  organizationName: string;
  currency: string;
  defaultCustomerId: string | null;
  defaultStatus: CreatableOrderStatus;
  defaultOrderDate: string;
  customers: OrderFormCustomerOption[];
  products: OrderFormProductOption[];
  truncatedCustomers?: number;
  truncatedProducts?: number;
  summaryText: string;
}

export interface CreatedOrderPayload {
  organizationId: string;
  createdByUserId: string;
  orderId: string;
  orderDate: string;
  status: CreatableOrderStatus;
  customerId: string;
  customerName: string;
  city: string;
  lineCount: number;
  totalUnits: number;
  orderTotal: number;
  items: OrderLineItem[];
  summaryText: string;
}

export function formatMoney(amount: number, currency = "PKR"): string {
  const safeAmount = Number.isFinite(amount) ? amount : 0;
  return `${currency} ${safeAmount.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}
