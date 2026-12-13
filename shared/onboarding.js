// Self-onboarding request: the ONE definition of what a prospective client may submit.
// Pure, no I/O. Used by the onboarding page (client-side feedback), by the `submitOnboardingRequest`
// callable (the authoritative server-side check: clients can NOT write the collection, see
// firestore.rules) and by the admin callables (re-validate what is read back).
// Service/lane picking is deliberately absent (founder 2026-12-13: future).

export const ONBOARDING_LIMITS = {
  businessName: { min: 2, max: 80 },
  contactName: { min: 2, max: 80 },
  phone: { min: 10, max: 15 },
  city: { min: 2, max: 60 },
  billingAddress: { min: 10, max: 300 },
  gstin: { len: 15 },
  notes: { max: 500 },
};

// Version of the consent wording below; stored on the request so we know what the client agreed to.
export const CONSENT_VERSION = '2026-12-13';
export const CONSENT_TEXT =
  'I agree that Bosun may store the details I enter here (including my phone number, email, GSTIN and billing address) '
  + 'to review my request, set up my account and issue invoices. Bosun does not keep my customers’ data; where a service '
  + 'needs a scraper, I run it under my own account. I can ask for my request to be deleted at any time.';

// Fields the stored request document may contain (client-supplied + server-set at submit).
export const ONBOARDING_FIELDS = [
  'userId', 'email', 'businessName', 'contactName', 'phone', 'city', 'gstin', 'billingAddress',
  'notes', 'consentVersion', 'status', 'createdAt',
];

// Indian GSTIN: 2-digit state, 10-char PAN, entity digit, 'Z', checksum char.
export const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/;

const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

// Returns { ok, errors: {field: message}, value } — `value` is the normalised input.
export function validateOnboardingInput(input = {}) {
  const L = ONBOARDING_LIMITS;
  const errors = {};
  const businessName = clean(input.businessName);
  const contactName = clean(input.contactName);
  const city = clean(input.city);
  const billingAddress = clean(input.billingAddress);
  const gstin = clean(input.gstin).replace(/ /g, '').toUpperCase();
  const notes = String(input.notes ?? '').trim();
  let phone = String(input.phone ?? '').replace(/[\s\-()]/g, '');
  if (phone.startsWith('+91')) phone = phone.slice(3);
  else if (phone.startsWith('91') && phone.length === 12) phone = phone.slice(2);
  phone = phone.replace(/^0+/, '');

  if (businessName.length < L.businessName.min || businessName.length > L.businessName.max) {
    errors.businessName = 'Please enter your business name.';
  }
  if (contactName.length < L.contactName.min || contactName.length > L.contactName.max) {
    errors.contactName = 'Please enter the contact person’s name.';
  }
  if (!/^[6-9]\d{9}$/.test(phone)) errors.phone = 'Please enter a 10-digit mobile number.';
  if (city.length < L.city.min || city.length > L.city.max) errors.city = 'Please enter your city.';
  if (billingAddress.length < L.billingAddress.min || billingAddress.length > L.billingAddress.max) {
    errors.billingAddress = 'Please enter your full billing address.';
  }
  // GSTIN is optional (blank = unregistered buyer); when given it must be a well-formed 15-char GSTIN.
  if (gstin && (gstin.length !== L.gstin.len || !GSTIN_RE.test(gstin))) {
    errors.gstin = 'That does not look like a valid 15-character GSTIN. Leave it blank if you do not have one.';
  }
  if (notes.length > L.notes.max) errors.notes = `Please keep this under ${L.notes.max} characters.`;
  if (input.consent !== true) errors.consent = 'Please tick the box to agree before sending.';

  const value = { businessName, contactName, phone, city, gstin, billingAddress, notes };
  return { ok: Object.keys(errors).length === 0, errors, value };
}
