import LegalLayout from "../components/LegalLayout";

function Terms() {
  return (
    <LegalLayout
      title="Terms of Service"
      updated="July 2026"
    >
      <h2>Service</h2>

      <p>
        TriggerDM provides Instagram comment-to-DM automation,
        keyword triggers, auto replies, and workflow automation tools.
      </p>

      <h2>User Responsibilities</h2>

      <p>
        Users must comply with Meta Platform Policies and Instagram Terms
        of Use. TriggerDM must not be used for spam, abuse, or unlawful
        activities.
      </p>

      <h2>Subscriptions</h2>

      <p>
        TriggerDM offers a 7-day free trial followed by a ₹99/month
        subscription unless cancelled.
      </p>

      <h2>Limitation of Liability</h2>

      <p>
        TriggerDM is provided on an "as is" basis. We are not responsible
        for service interruptions caused by Instagram or Meta platform
        changes.
      </p>

      <h2>Contact</h2>

      <p>
        For questions about these Terms, contact us at{" "}
        <a href="mailto:support@triggerdm.in" style={{ color: "inherit", textDecoration: "underline" }}>
          support@triggerdm.in
        </a>
        . You can also visit our{" "}
        <a href="/contact" style={{ color: "inherit", textDecoration: "underline" }}>
          Contact Us
        </a>{" "}
        page.
      </p>
    </LegalLayout>
  );
}

export default Terms;