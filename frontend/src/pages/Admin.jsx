import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import API from "../services/api";
import PageHeader from "../components/ui/PageHeader";
import { Users, Clock3, CreditCard, AlertTriangle, RefreshCw, Zap, LogOut } from "lucide-react";

const formatCurrency = (paise) =>
  new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 })
    .format((Number(paise) || 0) / 100);

const formatRupees = (rupees) =>
  new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 })
    .format(Number(rupees) || 0);

function Metric({ title, value, icon: Icon, note }) {
  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm font-medium text-slate-500">{title}</p>
        <span className="rounded-xl bg-purple-50 p-2 text-purple-700"><Icon size={20} /></span>
      </div>
      <p className="mt-3 text-3xl font-bold text-slate-900">{value}</p>
      {note && <p className="mt-1 text-xs text-slate-500">{note}</p>}
    </div>
  );
}

function Admin() {
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [users, setUsers] = useState([]);
  const [userLoading, setUserLoading] = useState(false);
  const [userError, setUserError] = useState("");
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState({ page: 1, limit: 25, total: 0, pages: 0 });
  const [payoutRequests, setPayoutRequests] = useState([]);
  const [payoutError, setPayoutError] = useState("");
  const [payoutBusyId, setPayoutBusyId] = useState("");
  const [transferReferences, setTransferReferences] = useState({});

  const handleLogout = () => {
    localStorage.removeItem("token");
    sessionStorage.removeItem("token");
    navigate("/login");
  };

  const load = async () => {
    setLoading(true);
    setError("");
    try {
      const response = await API.get("/admin/overview");
      setData(response.data);
    } catch (err) {
      setError(err.response?.data?.message || "Could not load admin data. Confirm your account is configured as ADMIN_EMAIL on the backend.");
    } finally {
      setLoading(false);
    }
  };

  const loadUsers = async (nextPage = page, filters = { search, status, from, to }) => {
    setUserLoading(true);
    setUserError("");
    try {
      const response = await API.get("/admin/users", { params: { ...filters, page: nextPage, limit: 25 } });
      setUsers(response.data.users || []);
      setPagination(response.data.pagination || { page: nextPage, limit: 25, total: 0, pages: 0 });
      setPage(nextPage);
    } catch (err) {
      setUserError(err.response?.data?.message || "Could not load the user list.");
    } finally {
      setUserLoading(false);
    }
  };

  const loadPayoutRequests = async () => {
    try {
      const response = await API.get("/referrals/payouts/admin/requests");
      setPayoutRequests(response.data.requests || []);
      setPayoutError("");
    } catch (err) {
      setPayoutError(err.response?.data?.message || "Could not load payout requests. Admin access may be required.");
    }
  };

  const updatePayout = async (requestId, action) => {
    setPayoutBusyId(requestId); setPayoutError("");
    try {
      await API.patch("/referrals/payouts/admin/requests/" + requestId, {
        action,
        transferReference: transferReferences[requestId] || ""
      });
      await loadPayoutRequests();
    } catch (err) {
      setPayoutError(err.response?.data?.message || "Could not update payout request.");
    } finally { setPayoutBusyId(""); }
  };

  useEffect(() => { load(); loadUsers(1); loadPayoutRequests(); }, []);

  const metrics = data?.metrics;
  const cards = metrics ? [
    { title: "Registered users", value: metrics.totalUsers, icon: Users },
    { title: "Instagram connected", value: metrics.instagramConnected, icon: Users },
    { title: "Active free trials", value: metrics.activeTrials, icon: Clock3 },
    { title: "Active paid subscribers", value: metrics.activePaidSubscribers, icon: CreditCard, note: "Active status with an unexpired plan end date" },
    { title: "Expired trials", value: metrics.expiredTrials, icon: Clock3 },
    { title: "Past-due subscribers", value: metrics.pastDueSubscribers, icon: AlertTriangle },
    { title: "Cancelled subscriptions", value: metrics.cancelledSubscribers, icon: CreditCard },
    { title: "Halted subscriptions", value: metrics.haltedSubscribers, icon: AlertTriangle },
    { title: "Captured payments", value: metrics.capturedPayments, icon: CreditCard },
    { title: "Captured payment total", value: formatRupees(metrics.capturedRevenuePaise), icon: CreditCard, note: "Sum of captured payment records; not a revenue-recognition report" },
  ] : [];

  return (
    <div className="min-h-screen bg-[#f2efff] text-[#191724]">
      <header className="sticky top-0 z-30 flex min-h-[72px] items-center justify-between border-b border-[#e9e4eb] bg-[#faf9f6] px-4 sm:px-8 lg:px-10">
        <Link to="/dashboard" aria-label="TriggerDM workspace" className="inline-flex items-center gap-2.5 text-xl font-extrabold tracking-[-0.05em]">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#7655db] text-white"><Zap size={21} fill="currentColor" /></span>
          <span>Trigger<span className="text-[#7655db]">DM</span></span>
        </Link>
        <div className="flex items-center gap-3">
          <span className="hidden rounded-full bg-[#eee8ff] px-3 py-1.5 text-xs font-semibold text-[#7655db] sm:inline-flex">Admin console</span>
          <Link to="/dashboard" className="hidden rounded-xl border border-[#e9e4eb] bg-white px-3 py-2 text-sm font-medium text-[#5f596b] hover:bg-[#f8f5ff] sm:inline-flex">Back to workspace</Link>
          <button type="button" onClick={handleLogout} className="inline-flex items-center gap-2 rounded-xl border border-[#e9e4eb] bg-white px-3 py-2 text-sm font-semibold text-[#5f596b] hover:bg-[#f8f5ff]" aria-label="Log out">
            <LogOut size={16} /><span className="hidden sm:inline">Log out</span>
          </button>
        </div>
      </header>
      <main className="mx-auto min-h-[calc(100vh-72px)] w-full max-w-[1600px] bg-[#f2efff] p-4 sm:p-6 lg:p-8 xl:p-10">
      <PageHeader
        title="Admin overview"
        subtitle="Private overview of TriggerDM users, trials, subscriptions, and recorded payments."
        action={<button onClick={load} className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2 font-semibold text-slate-700 hover:bg-slate-50"><RefreshCw size={16} /> Refresh</button>}
      />

      {loading && <p className="mt-6 text-slate-600">Loading admin metrics…</p>}
      {!loading && error && (
        <div role="alert" className="mt-6 rounded-xl border border-amber-200 bg-amber-50 p-4 text-amber-900">
          <p className="font-semibold">Admin dashboard unavailable</p>
          <p className="mt-1 text-sm">{error}</p>
        </div>
      )}

      {!loading && metrics && (
        <>
          <div className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {cards.map((card) => <Metric key={card.title} {...card} />)}
          </div>

          <section className="mt-8 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
            <div className="border-b border-slate-200 px-5 py-4">
              <h2 className="font-bold text-slate-900">User directory</h2>
              <p className="mt-1 text-sm text-slate-500">Search all registered users by name or email, and filter by subscription status or signup date.</p>
            </div>
            <form className="grid grid-cols-1 gap-3 border-b border-slate-200 p-5 sm:grid-cols-2 xl:grid-cols-5" onSubmit={(event) => { event.preventDefault(); loadUsers(1); }}>
              <input aria-label="Search by name or email" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search name or email" className="rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-purple-500" />
              <select aria-label="Subscription status" value={status} onChange={(event) => setStatus(event.target.value)} className="rounded-lg border border-slate-300 px-3 py-2 text-sm">
                <option value="">All subscription statuses</option>
                <option value="trial">Active free trial</option>
                <option value="trial_expired">Trial expired</option>
                <option value="active">Active paid</option>
                <option value="active_autopay_off">Active paid · AutoPay off</option>
                <option value="expired">Expired</option>
                <option value="cancelled">Cancelled</option>
                <option value="past_due">Past due</option>
                <option value="halted">Halted</option>
              </select>
              <input aria-label="Signup date from" type="date" value={from} onChange={(event) => setFrom(event.target.value)} className="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
              <input aria-label="Signup date to" type="date" value={to} onChange={(event) => setTo(event.target.value)} className="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
              <div className="flex gap-2">
                <button type="submit" className="rounded-lg bg-gradient-to-r from-pink-500 to-purple-600 px-4 py-2 text-sm font-semibold text-white">Apply filters</button>
                <button type="button" onClick={() => { const empty = { search: "", status: "", from: "", to: "" }; setSearch(""); setStatus(""); setFrom(""); setTo(""); loadUsers(1, empty); }} className="rounded-lg border border-slate-300 px-3 py-2 text-sm font-medium text-slate-700">Clear</button>
              </div>
            </form>
            <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 text-sm text-slate-500">
              <span>{userLoading ? "Loading users…" : `Showing ${users.length} of ${pagination.total} users`}</span>
              {userError && <span role="alert" className="text-red-600">{userError}</span>}
            </div>
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-slate-200 text-sm">
                <thead className="bg-slate-50 text-left text-slate-500">
                  <tr>
                    <th className="px-5 py-3 font-semibold">User</th>
                    <th className="px-5 py-3 font-semibold">Status</th>
                    <th className="px-5 py-3 font-semibold">Instagram</th>
                    <th className="px-5 py-3 font-semibold">Joined</th>
                    <th className="px-5 py-3 font-semibold">Trial ends</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {users.map((user) => (
                    <tr key={user._id}>
                      <td className="px-5 py-3">
                        <div className="font-medium text-slate-900">{user.name || "—"}</div>
                        <div className="text-slate-500">{user.email}</div>
                      </td>
                      <td className="px-5 py-3"><span className="rounded-full bg-slate-100 px-2.5 py-1 text-xs font-semibold text-slate-700">{({ trial: "Trial active", trial_expired: "Trial expired", trial_expiry_missing: "Trial expiry missing", active: "Active paid", active_autopay_off: "Active · AutoPay off", expired: "Expired", expiry_missing: "Plan expiry missing", past_due: "Past due", cancelled: "Cancelled", halted: "Halted", unknown: "Unknown" })[user.adminStatus] || user.adminStatus || user.subscriptionStatus || "unknown"}</span></td>
                      <td className="px-5 py-3">{user.instagramConnected ? "Connected" : "Not connected"}</td>
                      <td className="px-5 py-3 whitespace-nowrap">{user.createdAt ? new Date(user.createdAt).toLocaleDateString("en-IN") : "—"}</td>
                      <td className="px-5 py-3 whitespace-nowrap">{user.trialEndDate ? new Date(user.trialEndDate).toLocaleDateString("en-IN") : "—"}</td>
                    </tr>
                  ))}
                  {!userLoading && users.length === 0 && <tr><td colSpan="5" className="px-5 py-8 text-center text-slate-500">No users match these filters.</td></tr>}
                </tbody>
              </table>
            </div>
            <div className="flex items-center justify-between border-t border-slate-200 px-5 py-4">
              <span className="text-sm text-slate-500">Page {pagination.page} of {Math.max(1, pagination.pages)}</span>
              <div className="flex gap-2">
                <button disabled={userLoading || page <= 1} onClick={() => loadUsers(page - 1)} className="rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:opacity-40">Previous</button>
                <button disabled={userLoading || page >= pagination.pages} onClick={() => loadUsers(page + 1)} className="rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:opacity-40">Next</button>
              </div>
            </div>
          </section>
          <section className="mt-8 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
              <div><h2 className="font-bold text-slate-900">Referral payout requests</h2><p className="mt-1 text-sm text-slate-500">Approve/reject requests. Mark paid only after the bank transfer is confirmed.</p></div>
              <button onClick={loadPayoutRequests} className="rounded-lg border border-slate-300 px-3 py-2 text-sm">Refresh payouts</button>
            </div>
            {payoutError && <p role="alert" className="m-5 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">{payoutError}</p>}
            <div className="overflow-x-auto"><table className="min-w-full divide-y divide-slate-200 text-sm">
              <thead className="bg-slate-50 text-left text-slate-500"><tr><th className="px-5 py-3">Creator</th><th className="px-5 py-3">Amount</th><th className="px-5 py-3">Requested</th><th className="px-5 py-3">Status</th><th className="px-5 py-3">Transfer reference / actions</th></tr></thead>
              <tbody className="divide-y divide-slate-100">
                {payoutRequests.map((request) => <tr key={request._id}>
                  <td className="px-5 py-4"><div className="font-medium">{request.referrerId?.name || "Creator"}</div><div className="text-slate-500">{request.referrerId?.email || "—"}</div><div className="mt-1 text-xs font-medium text-slate-700">UPI: {request.upiId || "Not provided"}</div></td>
                  <td className="px-5 py-4 font-semibold">{formatCurrency(Math.round((Number(request.amount) || 0) * 100))}</td>
                  <td className="px-5 py-4 whitespace-nowrap">{request.requestedAt ? new Date(request.requestedAt).toLocaleDateString("en-IN") : "—"}</td>
                  <td className="px-5 py-4 capitalize">{request.status}</td>
                  <td className="min-w-[270px] px-5 py-4">
                    {request.status === "approved" && <input value={transferReferences[request._id] || ""} onChange={(event) => setTransferReferences((current) => ({ ...current, [request._id]: event.target.value }))} placeholder="Confirmed transfer reference" className="mb-2 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />}
                    <div className="flex flex-wrap gap-2">
                      {request.status === "requested" && <><button disabled={payoutBusyId === request._id} onClick={() => updatePayout(request._id, "approve")} className="rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">Approve</button><button disabled={payoutBusyId === request._id} onClick={() => updatePayout(request._id, "reject")} className="rounded-lg bg-red-600 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">Reject</button></>}
                      {request.status === "approved" && <><button disabled={payoutBusyId === request._id || !(transferReferences[request._id] || "").trim()} onClick={() => updatePayout(request._id, "paid")} className="rounded-lg bg-purple-600 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">Mark paid</button><button disabled={payoutBusyId === request._id} onClick={() => updatePayout(request._id, "reject")} className="rounded-lg bg-red-600 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">Reject unpaid payout</button></>}
                      {request.transferReference && <span className="self-center break-all text-xs text-slate-500">Ref: {request.transferReference}</span>}
                    </div>
                  </td>
                </tr>)}
                {!payoutRequests.length && <tr><td colSpan="5" className="px-5 py-8 text-center text-slate-500">No payout requests yet.</td></tr>}
              </tbody>
            </table></div>
          </section>
          <p className="mt-4 text-xs text-slate-500">Updated {new Date(data.generatedAt).toLocaleString("en-IN")}. “Currently logged in” is not shown: the app uses seven-day JWTs and does not currently maintain a live session/presence tracker.</p>
        </>
      )}
      </main>
    </div>
  );
}

export default Admin;
