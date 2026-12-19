import LegalLayout from "../components/LegalLayout";

function Privacy() {
  return (
    <LegalLayout
      title="Privacy Policy"
      updated="July 2026"
    >
      <h2>Information We Collect</h2>

      <p>
        We may collect your name, email address, Instagram account
        information, automation settings, and usage data necessary to
        provide TriggerDM.
      </p>

      <h2>How We Use Your Information</h2>

      <p>
        Your information is used to authenticate your account, enable
        Instagram automations, improve our services, and provide customer
        support.
      </p>

      <h2>Data Sharing</h2>

      <p>
        We do not sell your personal information. Data is only shared with
        trusted infrastructure providers or when legally required.
      </p>

      <h2>Data Security</h2>

      <p>
        We use industry-standard security practices to protect your account
        and access tokens.
      </p>

      <h2>Contact</h2>

      <p>
        For privacy-related questions, contact us at{" "}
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

export default Privacy;