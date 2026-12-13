import LegalLayout, { Operator, EmailLink } from './LegalLayout.jsx';
import { BUSINESS as B } from './business.js';

export default function Privacy() {
  return (
    <LegalLayout title="Privacy Policy">
      <Operator />
      <p>This page explains what personal information Bosun collects, why, and who handles it.</p>

      <h2>1. What we collect</h2>
      <ul>
        <li><strong>Account details:</strong> your email address and name (from email sign-up or Google sign-in), and when you signed up.</li>
        <li><strong>Sign-up request:</strong> business name, contact person, mobile number, city, billing address, optional GSTIN, optional notes, and your consent.</li>
        <li><strong>Your requests and work:</strong> the problems or features you describe, screenshots and documents you attach, chat messages, and the results (pull request links, status, cost).</li>
        <li><strong>Repository access:</strong> the GitHub access token you provide so the work can be done on your repository. It is stored in a restricted area that your browser cannot read.</li>
        <li><strong>Billing records:</strong> wallet balance, transactions, GST invoices and payments received, which we must keep for tax reasons.</li>
      </ul>
      <p>We do not collect your card or UPI details; the payment gateway handles those. We do not sell your information.</p>

      <h2>2. Why we use it</h2>
      <p>To create your account, do the work you ask for, bill you and issue invoices, prevent misuse, and reply to you.</p>

      <h2>3. Who else handles it</h2>
      <ul>
        <li><strong>Google (Firebase):</strong> sign-in, database, file storage, hosting and server functions.</li>
        <li><strong>AI providers:</strong> Anthropic (Claude) does the code work and Google (Gemini) is used for some features. Your request text, attachments and the relevant parts of your repository are sent to them to produce the result.</li>
        <li><strong>GitHub:</strong> where your repository lives and where pull requests are opened.</li>
        <li><strong>Cashfree:</strong> payment processing for wallet top-ups.</li>
      </ul>
      <p>Some of these providers process data outside India. We share only what is needed for the work. We may also disclose information when the law requires it.</p>

      <h2>4. Where it is kept</h2>
      <p>Application data is stored in Google Cloud / Firebase, with our server functions in the Mumbai region (asia-south1). Browser access is limited by security rules so you can read only your own organisation's data.</p>

      <h2>5. How long we keep it</h2>
      <ul>
        <li>Sign-up requests that are rejected are deleted after 30 days, and requests left pending are deleted after 60 days.</li>
        <li>Account and work history stay while your account is active.</li>
        <li>Invoices and payment records are kept for as long as tax and accounting law requires.</li>
        <li>On a deletion request we remove or anonymise your personal data, except records we must keep by law.</li>
      </ul>

      <h2>6. Your choices</h2>
      <p>You can ask to see, correct or delete your information, or withdraw consent, by writing to <EmailLink />{B.phone ? <> or calling {B.phone}</> : null}. We will reply within a reasonable time. You can also revoke our GitHub access at any time from your GitHub settings.</p>

      <h2>7. Security</h2>
      <p>We use access rules, encryption in transit and restricted storage for secrets. No system is perfectly secure, so please keep your password safe.</p>

      <h2>8. Cookies</h2>
      <p>We use only what sign-in needs to keep you logged in. We do not run advertising trackers.</p>

      <h2>9. Governing law</h2>
      <p>This policy is governed by the laws of India, with jurisdiction at {B.jurisdiction}.</p>
    </LegalLayout>
  );
}
