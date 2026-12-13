import LegalLayout, { EmailLink } from './LegalLayout.jsx';
import { BUSINESS as B } from './business.js';

export default function Contact() {
  return (
    <LegalLayout title="Contact Us">
      <p>Bosun is a service operated by <strong>{B.legalName}</strong> (proprietor: {B.proprietor}).</p>
      <ul>
        <li><strong>Registered address:</strong> {B.address}</li>
        {B.phone ? <li><strong>Phone:</strong> {B.phone}</li> : null}
        <li><strong>Email:</strong> <EmailLink /></li>
        <li><strong>GSTIN:</strong> {B.gstin}</li>
        <li><strong>Website:</strong> {B.site}</li>
      </ul>
      <p>For refunds, include your registered email and the payment details. For data deletion requests, write to the email above from your registered address.</p>
    </LegalLayout>
  );
}
