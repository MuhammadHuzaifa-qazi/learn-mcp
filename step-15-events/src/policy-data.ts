/**
 * Demo sales policies and product descriptions loaded by `npm run embed`.
 *
 * Two companies, deliberately DIFFERENT rules so a wrong-company answer is visible:
 *   - Karachi Wholesale Distributors (shared tier): new-customer discount limit 5%
 *   - Indus Hypermarket Enterprise   (enterprise tier): new-customer discount limit 15%
 *
 * One rule per line, so the physical line number IS the rule number in these files.
 */

export const DEMO_SHARED_ORG_ID = "org_karachi_dist_shared";
export const DEMO_ENTERPRISE_ORG_ID = "org_indus_retail_ent";

export interface PolicyDocumentSeed {
  documentId: string;
  title: string;
  content: string;
}

export interface CompanyPolicySeed {
  orgId: string;
  label: string;
  documents: PolicyDocumentSeed[];
}

export const COMPANY_POLICIES: CompanyPolicySeed[] = [
  {
    orgId: DEMO_SHARED_ORG_ID,
    label: "Karachi Wholesale Distributors",
    documents: [
      {
        documentId: "discounts",
        title: "Discount Policy",
        content: [
          "1. A new customer may receive a discount of up to 5% on their first order.",
          "2. A returning customer with more than 10 orders in a year may receive a discount of up to 10%.",
          "3. Any discount above 10% needs written approval from the sales director.",
          "4. Discounts never apply to sugar and other price-controlled staples.",
        ].join("\n"),
      },
      {
        documentId: "returns",
        title: "Returns Policy",
        content: [
          "1. Unopened items can be returned within 14 days for a full refund.",
          "2. Opened items can only be returned if they are damaged or defective.",
          "3. Refunds for opened items are issued as store credit; other refunds go to the original payment method.",
          "4. Cold-chain and perishable goods cannot be returned once delivered.",
        ].join("\n"),
      },
      {
        documentId: "credit-terms",
        title: "Credit Terms",
        content: [
          "1. New customers pay cash on delivery for their first three orders.",
          "2. Approved customers receive 30-day credit terms.",
          "3. When an invoice is unpaid after 45 days, further shipments stop until it is settled.",
        ].join("\n"),
      },
    ],
  },
  {
    orgId: DEMO_ENTERPRISE_ORG_ID,
    label: "Indus Hypermarket Enterprise",
    documents: [
      {
        documentId: "discounts",
        title: "Discount Policy",
        content: [
          "1. A new customer may receive a discount of up to 15% on their first order.",
          "2. A contract customer may receive a discount of up to 20%.",
          "3. Any discount above 20% needs approval from the regional vice president.",
          "4. Discounts never apply to staples under government price control.",
        ].join("\n"),
      },
      {
        documentId: "returns",
        title: "Returns Policy",
        content: [
          "1. Unopened items may be returned within 30 days for a full refund.",
          "2. Opened items may be returned within 7 days with a 10% restocking fee.",
          "3. Damaged goods must be reported within 48 hours with photos.",
          "4. Cold storage and perishable items cannot be returned.",
        ].join("\n"),
      },
      {
        documentId: "credit-terms",
        title: "Credit Terms",
        content: [
          "1. Approved customers receive 60-day credit terms.",
          "2. Credit limits are reviewed every quarter.",
          "3. Accounts more than 60 days overdue are put on hold.",
        ].join("\n"),
      },
    ],
  },
];

/** One plain sentence per sample product, matched by SKU (same text as migration 0008). */
export const PRODUCT_DESCRIPTIONS: Record<string, string> = {
  "SKU-RICE-25KG":
    "Long-grain aged basmati rice in a 25 kilogram sack for restaurants and wholesale kitchens.",
  "SKU-OIL-5L":
    "Five litre can of refined cooking oil for frying and everyday kitchen use.",
  "SKU-ATTA-10KG":
    "Ten kilogram bag of stone-ground whole wheat flour for making flatbread and chapati.",
  "SKU-TEA-900G":
    "Black tea leaves in a 900 gram pouch for brewing strong milky chai.",
  "SKU-SUGAR-50KG":
    "Fifty kilogram sack of refined white cane sugar for bakeries and sweet shops.",
  "SKU-GHEE-5KG":
    "Five kilogram tin of vegetable ghee for cooking rich curries and sweets.",
  "SKU-MASALA-1KG":
    "One kilogram bulk pack of ready-mixed biryani spice blend for catering kitchens.",
  "SKU-SAFFRON-50G":
    "Fifty gram tin of premium saffron threads used to flavour and colour rice dishes and desserts.",
};
