// ONE source for the business identity shown on the public policy pages.
// Mirrors SUPPLIER in functions/utils/invoice.js (kept separate so the backend file, which carries
// logo/signature data URIs and bank details, never enters the frontend bundle). If the supplier
// details change, change them in BOTH places. Never add bank details here.
export const BUSINESS = {
  brand: 'Bosun',
  legalName: 'SRI BALAMURUGAN TRADERS',
  proprietor: 'THANGAVEL S',
  gstin: '33ACJPT9393A1ZC',
  address: '96 N.M.K Compound, Old Karur Road, opp PWD office, Konavaikkal, Erode, Tamil Nadu - 638002',
  phone: '9443025052, 9443125052',
  // TODO(founder): no support email exists anywhere in the repo (only the admin login address).
  // Put the real support address here before going live; the pages show it as-is.
  email: 'support@REPLACE-WITH-REAL-EMAIL.example',
  emailIsPlaceholder: true,
  site: 'https://bosun-76bba.web.app',
  jurisdiction: 'Erode, Tamil Nadu',
  lastUpdated: '13 December 2026',
};
