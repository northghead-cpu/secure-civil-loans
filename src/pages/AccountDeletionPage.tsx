import { Helmet } from "react-helmet-async";
import Navbar from "@/components/Navbar";
import Footer from "@/components/Footer";
import { Mail, ShieldCheck, Smartphone } from "lucide-react";

const AccountDeletionPage = () => (
  <div className="min-h-screen bg-background flex flex-col">
    <Helmet>
      <title>Account Deletion — Riverbanc</title>
      <meta name="description" content="How to request deletion of your Riverbanc account and personal information." />
      <link rel="canonical" href="https://www.riverbanc.co.zm/delete-account" />
      <meta name="robots" content="index,follow" />
    </Helmet>
    <Navbar />
    <main className="container mx-auto w-full max-w-3xl px-4 lg:px-8 pt-28 pb-16 flex-1">
      <header className="mb-8 border-b border-border pb-8">
        <p className="text-sm font-semibold tracking-wide uppercase text-accent mb-3">Account &amp; privacy</p>
        <h1 className="font-display text-3xl sm:text-4xl font-bold text-foreground mb-4">Request account deletion</h1>
        <p className="text-base leading-7 text-muted-foreground">Riverbanc users can request closure of their account and erasure of personal information. You do not need to reinstall the app or contact a lender to make a request to Riverbanc.</p>
      </header>
      <div className="space-y-8 text-base leading-7 text-foreground/90">
        <section className="rounded-xl border border-border p-5 sm:p-6 space-y-3">
          <div className="flex items-center gap-2 text-foreground"><Mail className="h-5 w-5 text-primary" /><h2 className="font-display text-xl font-semibold">Request deletion without the app</h2></div>
          <p>Send an email to Riverbanc using the address below. Use the subject <strong>Account deletion request</strong> and include the email address or phone number registered to your Riverbanc account so we can identify the account.</p>
          <p className="text-sm text-muted-foreground">Do not include your password, PIN, one-time passcode, or copies of identity documents in your initial email. We will contact you if additional information is reasonably needed to verify your identity.</p>
          <a href="mailto:support@riverbanc.co.zm?subject=Account%20deletion%20request" className="inline-flex min-h-11 items-center justify-center rounded-md bg-primary px-5 py-2.5 font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">Email an account deletion request</a>
          <p className="text-sm text-muted-foreground">Email: <a className="underline underline-offset-4" href="mailto:support@riverbanc.co.zm">support@riverbanc.co.zm</a></p>
        </section>
        <section className="space-y-3">
          <div className="flex items-center gap-2"><Smartphone className="h-5 w-5 text-primary" /><h2 className="font-display text-xl font-semibold text-foreground">Request deletion in the app</h2></div>
          <ol className="list-decimal pl-6 space-y-2"><li>Sign in to your Riverbanc account.</li><li>Open the Account Centre.</li><li>Select <strong>Request account deletion</strong> and submit the request.</li><li>Return to the deletion screen to check the request status.</li></ol>
          <p>If you cannot sign in, use the email method on this page. You can make an external request even if you no longer have access to the app.</p>
        </section>
        <section className="space-y-3">
          <div className="flex items-center gap-2"><ShieldCheck className="h-5 w-5 text-primary" /><h2 className="font-display text-xl font-semibold text-foreground">What happens after you request deletion?</h2></div>
          <ul className="list-disc pl-6 space-y-2"><li>We verify that the request relates to you and identify the Riverbanc account concerned.</li><li>We review the personal information associated with the account and the purpose and lawful basis for retaining each relevant category.</li><li>Information that is no longer required and is eligible for erasure will be securely deleted or irreversibly anonymised.</li><li>Where a specific record must be retained by law or is necessary for a permitted legal claim or dispute, we may retain that record for the applicable period and restrict its use to that purpose.</li><li>We will communicate the outcome, including any material limitation on erasure where applicable.</li></ul>
          <p>Submitting a request does not instantly delete the account or every associated record. Account closure and data erasure are assessed as part of the request; lawful retention exceptions may apply. Riverbanc is a technology marketplace, not the lender, so a request to Riverbanc does not itself close a loan or cancel an obligation held by a participating financial institution.</p>
        </section>
        <section className="border-t border-border pt-6 space-y-2">
          <h2 className="font-display text-xl font-semibold text-foreground">Need help?</h2>
          <p>Contact Riverbanc Technology Limited at <a className="text-primary underline underline-offset-4" href="mailto:support@riverbanc.co.zm">support@riverbanc.co.zm</a> or call <a className="text-primary underline underline-offset-4" href="tel:+260961874540">+260 961 874 540</a>.</p>
          <p>Read our <a className="text-primary underline underline-offset-4" href="/privacy-policy">Privacy Policy</a> and <a className="text-primary underline underline-offset-4" href="/retention-policy">Data Retention Policy</a> for more information.</p>
        </section>
      </div>
    </main>
    <Footer />
  </div>
);
export default AccountDeletionPage;
