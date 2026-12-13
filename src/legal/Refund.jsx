import LegalLayout, { Operator, EmailLink } from './LegalLayout.jsx';
import { BUSINESS as B } from './business.js';

export default function Refund() {
  return (
    <LegalLayout title="Cancellation and Refund Policy">
      <Operator />

      <h2>Cancellation</h2>
      <ul>
        <li>There is no subscription and no auto-renewal. You can stop using Bosun at any time.</li>
        <li>Unused wallet credit stays non-refundable when you stop.</li>
      </ul>

      <h2>Wallet credit and platform fee</h2>
      <p>Wallet credit is prepaid for software services. Credit and the platform fee are non-refundable and non-transferable once added, whether used or unused. Failed runs are not charged.</p>

      <h2>Exceptions</h2>
      <p>These are refunded in full to the original payment method within 7 working days:</p>
      <ul>
        <li>a duplicate payment, or</li>
        <li>an amount debited for a failed payment or top-up that was not credited to your wallet.</li>
      </ul>

      <h2>Service not delivered</h2>
      <p>If a paid service is not delivered because of a fault on our side, we will redo it or put the charged amount back into your wallet as credit (not cash).</p>

      <h2>Other requests</h2>
      <p>Any other refund is at our sole discretion, and is given as wallet credit by default. Where a refund is made, GST is adjusted by credit note.</p>

      <h2>How to ask</h2>
      <p>Write to <EmailLink /> with your registered email and the payment details.</p>

      <p>Questions: <EmailLink />{B.phone ? <> or {B.phone}</> : null}. Governing law: India; jurisdiction {B.jurisdiction}.</p>
    </LegalLayout>
  );
}
