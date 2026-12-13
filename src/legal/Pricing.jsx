import LegalLayout, { Operator } from './LegalLayout.jsx';

export default function Pricing() {
  return (
    <LegalLayout title="Pricing">
      <Operator />
      <h2>Pay as you go, from a prepaid wallet</h2>
      <ul>
        <li>Add credit to your wallet. A 10% platform fee is added to each top-up, and GST at 18% is charged on the credit plus the fee. Example: ₹5,000 credit + ₹500 fee = ₹5,500; GST ₹990; you pay ₹6,490.</li>
        <li>Each piece of work is deducted from the wallet when it is completed. There is no extra GST per fix, as GST was charged at top-up.</li>
        <li>A single fix costs at most ₹690. Failed runs are not charged.</li>
        <li>Bigger asks (a new feature) are planned and built in steps, each step priced separately with an overall ceiling; very large jobs are quoted to you first.</li>
        <li>No subscription, no auto-renewal, no hidden fees.</li>
      </ul>
      <p>Refunds: see the <a className="text-brand-600 underline" href="/refund">Cancellation and Refund Policy</a>.</p>
    </LegalLayout>
  );
}
