import LegalLayout, { Operator, EmailLink } from './LegalLayout.jsx';
import { BUSINESS as B } from './business.js';

export default function Terms() {
  return (
    <LegalLayout title="Terms and Conditions">
      <Operator />
      <p>By creating an account or using Bosun you agree to these terms. If you do not agree, please do not use the service.</p>

      <h2>1. What Bosun does</h2>
      <p>Bosun is a software service for business owners. You describe a problem or a feature for your website. An AI system reads your website's code repository (that you connect), makes the change and opens a pull request for you to review. Nothing goes live on your website until you approve and deploy it.</p>

      <h2>2. Your account</h2>
      <ul>
        <li>Bosun is offered for business use only (B2B), not for personal or consumer use.</li>
        <li>Accounts are for businesses. You must give correct information, and keep your login safe.</li>
        <li>You are responsible for what happens under your account.</li>
        <li>Access may be created after a short review of your sign-up request. We can decline a request.</li>
      </ul>

      <h2>3. Wallet, prices and payment</h2>
      <ul>
        <li>Bosun works on a prepaid wallet. You add credit, and completed work is deducted from it.</li>
        <li>A platform fee of 10% is added on top of each top-up, and GST at 18% is charged on the credit plus the fee. A GST tax invoice is issued for each top-up.</li>
        <li>You are charged for a piece of work only when it is completed. Failed runs are not charged. See the <a className="text-brand-600 underline" href="/pricing">pricing page</a>.</li>
        <li>If the wallet balance is low, new work cannot be started until you top up.</li>
        <li>There is no subscription and no automatic renewal. Payments are processed by our payment gateway (Cashfree); we do not store your card or UPI details.</li>
      </ul>

      <h2>4. Refunds and cancellation</h2>
      <p>Wallet credit and the platform fee are non-refundable and non-transferable once added, with the limited exceptions in the <a className="text-brand-600 underline" href="/refund">Cancellation and Refund Policy</a>. You can stop using Bosun at any time.</p>

      <h2>5. AI output, and your responsibility</h2>
      <ul>
        <li>The AI can make mistakes. Review every change before you deploy it. You decide what goes live on your website.</li>
        <li>You must have the right to give us access to the repository you connect, and the content in it.</li>
        <li>Do not use Bosun for anything unlawful, or to infringe others' rights.</li>
      </ul>

      <h2>6. Your content</h2>
      <p>Your code, text and images stay yours. You allow us (and the service providers listed in the Privacy Policy) to use them only to do the work you asked for and to run the service.</p>

      <h2>7. Availability</h2>
      <p>We try to keep Bosun running but we do not promise it will be uninterrupted or error-free. We may change or stop features, with notice where reasonable.</p>

      <h2>8. Limit of liability</h2>
      <p>To the extent the law allows, our total liability for any claim related to the service is limited to the amount you paid for the work the claim is about. We are not liable for indirect or consequential loss, such as lost sales or downtime of your website.</p>

      <h2>9. Governing law</h2>
      <p>These terms are governed by the laws of India. Courts at {B.jurisdiction} have jurisdiction, subject to any rights you have under consumer law.</p>

      <h2>10. Changes and contact</h2>
      <p>We may update these terms; the date above shows the latest version. Questions: <EmailLink />{B.phone ? <> or {B.phone}</> : null}.</p>
    </LegalLayout>
  );
}
