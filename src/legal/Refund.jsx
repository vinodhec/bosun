import LegalLayout, { Operator, EmailLink } from './LegalLayout.jsx';
import { BUSINESS as B } from './business.js';

export default function Refund() {
  return (
    <LegalLayout title="Cancellation and Refund Policy">
      <Operator />

      <h2>Cancellation</h2>
      <ul>
        <li>You can stop using Bosun at any time. There is no subscription, no auto-renewal and no cancellation fee.</li>
        <li>Wallet credit does not expire on its own; you simply stop topping up.</li>
      </ul>

      <h2>What the wallet is</h2>
      <p>Wallet credit is prepaid for software services. Money is deducted only when a piece of work is completed. Failed runs are not charged.</p>

      <h2>Refunds</h2>
      <ul>
        <li><strong>Unused credit:</strong> refundable on your written request made within 30 days of the top-up.</li>
        <li><strong>Not refundable:</strong> credit already used for completed work, and the 10% platform fee.</li>
        <li><strong>Duplicate or failed payment:</strong> if you were charged twice, or the payment was debited but the credit did not reach your wallet, you get a full refund.</li>
        <li><strong>GST:</strong> GST on a refunded amount is adjusted through a credit note against the original invoice.</li>
      </ul>

      <h2>How and when</h2>
      <ul>
        <li>Write to <EmailLink /> with your registered email and the payment details.</li>
        <li>Once approved, the refund goes back to the original payment method within 7 working days.</li>
      </ul>

      <p>Questions: {B.phone}. Governing law: India; jurisdiction {B.jurisdiction}.</p>
    </LegalLayout>
  );
}
