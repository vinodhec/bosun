// Opens Cashfree's hosted checkout for a payment session the SERVER created. The browser never
// sends an amount; it only hands Cashfree the session id. The SDK script is loaded on demand.
const SDK_URL = 'https://sdk.cashfree.com/js/v3/cashfree.js';

function loadSdk() {
  if (window.Cashfree) return Promise.resolve(window.Cashfree);
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = SDK_URL;
    s.onload = () => (window.Cashfree ? resolve(window.Cashfree) : reject(new Error('sdk')));
    s.onerror = () => reject(new Error('sdk'));
    document.head.appendChild(s);
  });
}

/** `mode` is 'sandbox' | 'production', as returned by the order callable. Redirects this tab to checkout. */
export async function openCashfreeCheckout({ paymentSessionId, mode }) {
  const Cashfree = await loadSdk();
  const cf = Cashfree({ mode });
  await cf.checkout({ paymentSessionId, redirectTarget: '_self' });
}

/** Friendly message for a failed payment callable (PHONE_REQUIRED is handled by the caller first). */
export const needsPhone = (e) => e?.details?.code === 'PHONE_REQUIRED';
