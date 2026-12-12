// Self-onboarding request: the ONE definition of what a prospective client may submit.
// Pure, no I/O. Used by the onboarding page (client-side feedback), by the admin callables
// (re-validate what is read back), and mirrored by hand in firestore.rules (`onboardingRequests`).
// If you change a limit here, change firestore.rules in the same commit (validate-onboarding.mjs
// asserts the two stay in step by reading the rules file).

// What the client can ask for. Plain-language labels are for the UI; keys are stored.
export const ONBOARDING_LANES = [
  { key: 'fix', label: 'Fix problems on my website' },
  { key: 'feature', label: 'Add something new to my website' },
  { key: 'design', label: 'Design a new screen' },
  { key: 'assistant', label: 'A helper on my website that answers visitors' },
  { key: 'sourcing', label: 'Find leads or listings for my business' },
  { key: 'reels', label: 'Short videos for my listings' },
  { key: 'other', label: 'Something else' },
];
export const LANE_KEYS = ONBOARDING_LANES.map((l) => l.key);

export const ONBOARDING_LIMITS = {
  businessName: { min: 2, max: 80 },
  contactName: { min: 2, max: 80 },
  phone: { min: 10, max: 15 },
  city: { min: 2, max: 60 },
  notes: { max: 500 },
  lanesMax: LANE_KEYS.length,
};

// Fields a client document may contain, and nothing else (rules check the same set).
export const ONBOARDING_FIELDS = [
  'userId', 'email', 'businessName', 'contactName', 'phone', 'city', 'lanes', 'notes', 'status', 'createdAt',
];

const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

// Returns { ok, errors: {field: message}, value } — `value` is the normalised input.
export function validateOnboardingInput(input = {}) {
  const L = ONBOARDING_LIMITS;
  const errors = {};
  const businessName = clean(input.businessName);
  const contactName = clean(input.contactName);
  const city = clean(input.city);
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
  if (notes.length > L.notes.max) errors.notes = `Please keep this under ${L.notes.max} characters.`;

  const lanes = Array.isArray(input.lanes) ? [...new Set(input.lanes.map(String))] : [];
  if (!lanes.length) errors.lanes = 'Pick at least one thing you want help with.';
  else if (lanes.some((k) => !LANE_KEYS.includes(k))) errors.lanes = 'Pick from the list shown.';

  const value = { businessName, contactName, phone, city, lanes, notes };
  return { ok: Object.keys(errors).length === 0, errors, value };
}
