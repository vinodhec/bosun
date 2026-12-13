// ONE source for the business identity shown on the public policy pages.
// Mirrors SUPPLIER in functions/utils/invoice.js (kept separate so the backend file, which carries
// logo/signature data URIs and bank details, never enters the frontend bundle). If the supplier
// details change, change them in BOTH places. Never add bank details here.
export const BUSINESS = {
  brand: 'Bosun',
  legalName: 'SRI BALAMURUGAN TRADERS',
  proprietor: 'THANGAVEL S',
  gstin: '33ACJPT9393A1ZC',
  address: 'Erode, Tamil Nadu, India',
  // TODO(founder): Cashfree activation needs one valid contact phone on the site; empty = not shown.
  phone: '',
  // TODO(founder): no support email exists anywhere in the repo (only the admin login address).
  // Put the real support address here before going live; the pages show it as-is.
  email: 'support@REPLACE-WITH-REAL-EMAIL.example',
  emailIsPlaceholder: true,
  site: 'https://bosun-76bba.web.app',
  jurisdiction: 'Erode, Tamil Nadu',
  lastUpdated: '13 December 2026',
};
