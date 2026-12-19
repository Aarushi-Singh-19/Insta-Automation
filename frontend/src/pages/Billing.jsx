import DashboardLayout from "../components/DashboardLayout";
import PageHeader from "../components/ui/PageHeader";
import { useNavigate } from "react-router-dom";

import { useEffect, useState } from "react";
import API from "../services/api";

function Billing() {

  const [user, setUser] = useState(null);

  const [payments, setPayments] = useState([]);
const [loadingPayments, setLoadingPayments] = useState(true);
const [paymentError, setPaymentError] = useState("");

useEffect(() => {
  fetchUser();
  fetchPaymentHistory();
}, []);

const fetchUser = async () => {
  try {
    let currentUser = (await API.get("/auth/me")).data.user;

    // A Razorpay payment can succeed while its webhook is delayed or rejected.
    // Reconcile an expired/past-due account against Razorpay's authenticated
    // API before showing the stale local subscription state. This is idempotent
    // and does not create a new subscription or charge the customer.
    if (["expired", "past_due", "halted"].includes(currentUser?.subscriptionStatus)) {
      try {
        const reconciliation = await API.post("/billing/reconcile", {});
        if (reconciliation.data?.success) {
          currentUser = (await API.get("/auth/me")).data.user;
          await fetchPaymentHistory();
        }
      } catch (reconciliationError) {
        // Keep the page usable; never prompt the customer to pay again here.
        console.warn("Existing subscription reconciliation pending", {
          status: reconciliationError?.response?.status || null
        });
      }
    }

    setUser(currentUser);
  } catch (error) {
    console.log(error);
  }
};

const fetchPaymentHistory = async () => {
  try {
    setLoadingPayments(true);

    const res = await API.get("/billing/history");

    if (res.data.success) {
      setPayments(res.data.payments);
    }
  } catch (error) {
    console.log(error);
    setPaymentError("Unable to load payment history.");
  } finally {
    setLoadingPayments(false);
  }
};

const renewalCancelled = user?.subscriptionStatus === "cancelled";
const hasPaidAccess = ["active", "cancelled"].includes(user?.subscriptionStatus) &&
  new Date(user?.planEndDate) > new Date();
const displaySubscriptionStatus = hasPaidAccess ? "active" :
  user?.subscriptionStatus === "active" ? "expired" : user?.subscriptionStatus;

const daysRemaining = user?.trialEndDate
  ? Math.max(
      0,
      Math.ceil(
        (new Date(user.trialEndDate) - new Date()) /
          (1000 * 60 * 60 * 24)
      )
    )
  : 0;

  return (
    <DashboardLayout>
<PageHeader
  title="Billing & Subscription"
  subtitle="Manage your TriggerDM subscription."
/>




      <div className="mt-8 grid min-w-0 grid-cols-1 gap-6 lg:grid-cols-2">
       {/* Current Subscription */}

<div
  style={{
    border: "1px solid #E5E7EB",
    borderRadius: "20px",
    padding: "32px",
    background: "#fff",
    boxShadow: "0 4px 18px rgba(0,0,0,.05)",
  }}
>
  <h2
    style={{
      margin: 0,
      marginBottom: "28px",
      fontSize: "24px",
      fontWeight: "700",
    }}
  >
    Current Subscription
  </h2>

  <span
    style={{
      display: "inline-block",
      padding: "8px 14px",
      borderRadius: "999px",
      fontSize: "13px",
      fontWeight: "600",
      marginBottom: "28px",
      background:
        displaySubscriptionStatus === "active"
          ? "#DCFCE7"
          : "#FEF3C7",
      color:
        displaySubscriptionStatus === "active"
          ? "#166534"
          : "#92400E",
    }}
  >
    {displaySubscriptionStatus === "active"
      ? "✓ Active Subscription"
      : displaySubscriptionStatus === "trial" ? "● Trial" : "● Subscription Expired"}
  </span>

  <div style={{ marginBottom: "24px" }}>
    <div
      style={{
        color: "#6B7280",
        fontSize: "13px",
        marginBottom: "6px",
      }}
    >
      Current Plan
    </div>

    <div
      style={{
        fontSize: "28px",
        fontWeight: "700",
      }}
    >
      {displaySubscriptionStatus === "trial" ? "Free Trial" : "Paid Plan"}
    </div>
    <div style={{ color: "#6B7280", fontSize: "14px", marginTop: "6px" }}>
      {displaySubscriptionStatus === "trial"
        ? "500 automated DMs total during the 7-day trial"
        : "100,000 automated DMs per billing cycle"}
    </div>
  </div>

  {displaySubscriptionStatus === "trial" && (
    <div>
      <div
        style={{
          color: "#6B7280",
          fontSize: "13px",
          marginBottom: "6px",
        }}
      >
        Days Remaining
      </div>

      <div
        style={{
          fontSize: "24px",
          fontWeight: "700",
        }}
      >
        {daysRemaining} days
      </div>
    </div>
  )}

  {displaySubscriptionStatus === "active" && (
    <div>
      <div
        style={{
          color: "#6B7280",
          fontSize: "13px",
          marginBottom: "6px",
        }}
      >
        Valid Until
      </div>

      <div
        style={{
          fontSize: "18px",
          fontWeight: "600",
        }}
      >
        {new Date(user.planEndDate).toLocaleDateString(
          "en-IN",
          {
            day: "2-digit",
            month: "short",
            year: "numeric",
          }
        )}
      </div>
    </div>
  )}
</div>

{/* Paid Plan */}

<div
  style={{
    border: "1px solid #E5E7EB",
    borderRadius: "20px",
    padding: "32px",
    background: "#fff",
    boxShadow: "0 4px 18px rgba(0,0,0,.05)",
    display: "flex",
    flexDirection: "column",
  }}
>
  <div
    style={{
      marginBottom: "28px",
    }}
  >
    <div
      style={{
        color: "#6B7280",
        fontSize: "13px",
        textTransform: "uppercase",
        fontWeight: "600",
        letterSpacing: ".5px",
      }}
    >
      Pricing
    </div>

    <h2
      style={{
        margin: "8px 0",
        fontSize: "28px",
        fontWeight: "700",
      }}
    >
      Paid Plan
    </h2>

    <div
      style={{
        display: "flex",
        alignItems: "flex-end",
        gap: "6px",
      }}
    >
      <span
        style={{
          fontSize: "46px",
          fontWeight: "700",
          color: "#111827",
        }}
      >
        ₹99
      </span>

      <span
        style={{
          color: "#6B7280",
          marginBottom: "8px",
          fontSize: "16px",
        }}
      >
        /month
      </span>
    </div>
  </div>

  <div
    style={{
      display: "flex",
      flexDirection: "column",
      gap: "16px",
      marginBottom: "32px",
      color: "#374151",
      fontSize: "15px",
    }}
  >
    <div>✅ 1 Instagram Business Account</div>
    <div>✅ Unlimited Campaigns</div>
    <div>✅ Unlimited Automation Rules</div>
    <div>✅ Automatic Comment Replies</div>
    <div>✅ 100,000 automated DMs per billing cycle</div>
  </div>

  <div style={{ marginTop: "auto" }}>
{displaySubscriptionStatus === "active" ? (
  <div
    style={{
      background: "#F3F4F6",
      color: "#374151",
      textAlign: "center",
      padding: "14px",
      borderRadius: "12px",
      fontWeight: "600",
    }}
  >
    {renewalCancelled ? "AutoPay off. Access continues until your paid period ends." : "✓ You're on this plan"}
  </div>
) : (
  <button
    onClick={async () => {
      try {
        const res = await API.post(
          "/billing/create-subscription",
          {}
        );

        if (
          !res.data?.success ||
          !res.data?.subscription?.id
        ) {
          throw new Error(
            res.data?.message ||
              "Unable to create subscription"
          );
        }

        const subscription =
          res.data.subscription;

        console.log(
          "RAZORPAY SUBSCRIPTION:",
          subscription
        );

        if (!window.Razorpay) {
          throw new Error(
            "Razorpay Checkout is not loaded. Please refresh the page and try again."
          );
        }

        const options = {
          key:
            import.meta.env
              .VITE_RAZORPAY_KEY_ID,

          subscription_id:
            subscription.id,

          name: "TriggerDM",

          description:
            "TriggerDM Paid Plan - ₹99/month",

          prefill: {
            name: user?.name || "",
            email: user?.email || "",
          },

          theme: {
            color: "#E1306C",
          },

          handler: async function (response) {
            console.log(
              "RAZORPAY CHECKOUT RESPONSE:",
              response
            );

            /*
             * Never trust the browser callback to grant access.
             * Ask the backend to verify the subscription and captured
             * payment directly with Razorpay, then refresh the account.
             * This also repairs a missed/delayed webhook safely.
             */
            let reconciled = false;
            let reconcileError;

            for (let attempt = 0; attempt < 5; attempt += 1) {
              try {
                const reconcileRes = await API.post("/billing/reconcile", {});
                if (reconcileRes.data?.success) {
                  reconciled = true;
                  break;
                }
                reconcileError = new Error(
                  reconcileRes.data?.message || "Payment is still being verified."
                );
              } catch (error) {
                reconcileError = error;
                const status = error.response?.status;
                if (status && status !== 409 && status !== 503) break;
              }

              if (attempt < 4) {
                await new Promise((resolve) => setTimeout(resolve, 3000));
              }
            }

            try {
              const [userRes] = await Promise.all([
                API.get("/auth/me"),
                fetchPaymentHistory(),
              ]);
              setUser(userRes.data.user);
            } catch (refreshError) {
              console.error("POST-PAYMENT REFRESH ERROR:", refreshError);
            }

            if (reconciled) {
              alert("Payment verified. Your TriggerDM subscription is active.");
            } else {
              console.error("SUBSCRIPTION RECONCILIATION PENDING:", reconcileError);
              alert(
                "Your payment was received, but Razorpay has not confirmed the paid subscription period yet. Do not pay again. Your account will update once verification completes."
              );
            }
          },

          modal: {
            ondismiss: function () {
              console.log(
                "Razorpay Checkout closed by user."
              );
            },
          },
        };

        const razorpayCheckout =
          new window.Razorpay(options);

        razorpayCheckout.on(
          "payment.failed",
          function (response) {
            console.error(
              "RAZORPAY PAYMENT FAILED:",
              response
            );

            alert(
              response?.error?.description ||
                "Subscription authorization/payment failed."
            );
          }
        );

        razorpayCheckout.open();
      } catch (error) {
        console.error(
          "SUBSCRIPTION ERROR:",
          error.response?.data || error
        );

        alert(
          error.response?.data?.message ||
            error.message ||
            "Unable to start subscription"
        );
      }
    }}
    style={{
      width: "100%",
      padding: "15px",
      border: "none",
      borderRadius: "14px",
      background:
        "linear-gradient(135deg,#E1306C,#833AB4)",
      color: "#fff",
      fontWeight: "700",
      fontSize: "15px",
      cursor: "pointer",
    }}
  >
    Subscribe for ₹99/month
  </button>
)}
  </div>
</div>

        {/* Paid Plan card */}

      </div> {/* Grid */}

<h2
  style={{
    marginTop: "56px",
    marginBottom: "24px",
    fontSize: "30px",
    fontWeight: "700",
  }}
>
  Payment History
</h2>


{loadingPayments && (
  <p style={{ color: "#6b7280" }}>
    Loading payment history...
  </p>
)}

{paymentError && (
  <p style={{ color: "red" }}>
    {paymentError}
  </p>
)}

{!loadingPayments &&
  !paymentError &&
  payments.length === 0 && (
    <div
      style={{
        border: "1px solid #e5e7eb",
        borderRadius: "12px",
        padding: "20px",
        background: "#fff",
      }}
    >
      No payments found.
    </div>
)}

{!loadingPayments &&
  !paymentError &&
  payments.length > 0 && (
    <div
      style={{
        border: "1px solid #e5e7eb",
        borderRadius: "16px",
        overflow: "hidden",
        background: "#fff",
        marginTop: "20px",
      }}
    >
      <table
        style={{
          width: "100%",
          borderCollapse: "collapse",
        }}
      >
      <thead>
        <tr style={{ background: "#f3f4f6" }}>
          <th style={{ padding: "12px", textAlign: "left" }}>Date</th>
          <th style={{ padding: "12px", textAlign: "left" }}>Amount</th>
          <th style={{ padding: "12px", textAlign: "left" }}>Status</th>
          <th style={{ padding: "12px", textAlign: "left" }}>Order ID</th>
        </tr>
      </thead>

      <tbody>
  {payments.map((payment) => (
    <tr
      key={payment._id}
      style={{
        borderBottom: "1px solid #e5e7eb",
      }}
    >
      <td style={{ padding: "12px" }}>
        {new Date(payment.createdAt).toLocaleDateString(
          "en-IN",
          {
            day: "2-digit",
            month: "short",
            year: "numeric",
          }
        )}
      </td>

      <td style={{ padding: "12px" }}>
        ₹{Number(payment.amount || 0).toFixed(2)}
      </td>

      <td style={{ padding: "12px" }}>
        {payment.status === "captured" ? (
          <span
            style={{
              background: "#DCFCE7",
              color: "#166534",
              padding: "6px 12px",
              borderRadius: "999px",
              fontWeight: "600",
              fontSize: "13px",
            }}
          >
            Success
          </span>
        ) : payment.status === "failed" ? (
          <span
            style={{
              background: "#FEE2E2",
              color: "#991B1B",
              padding: "6px 12px",
              borderRadius: "999px",
              fontWeight: "600",
              fontSize: "13px",
            }}
          >
            Failed
          </span>
        ) : (
          <span
            style={{
              background: "#FEF3C7",
              color: "#92400E",
              padding: "6px 12px",
              borderRadius: "999px",
              fontWeight: "600",
              fontSize: "13px",
            }}
          >
            {payment.status}
          </span>
        )}
      </td>

      <td style={{ padding: "12px" }}>
        <span title={payment.razorpayPaymentId || ""}>
          {payment.razorpayPaymentId
            ? payment.razorpayPaymentId.length > 18
              ? payment.razorpayPaymentId.slice(0, 18) + "..."
              : payment.razorpayPaymentId
            : "-"}
        </span>
      </td>
    </tr>
  ))}
</tbody>
</table>
</div>
)}
    </DashboardLayout>
  );
}

export default Billing;