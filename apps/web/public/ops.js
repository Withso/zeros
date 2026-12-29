const root = document.querySelector("main.layout");
const role = root?.dataset.role || "";
const lookupForm = document.getElementById("lookup-form");
const requestPanel = document.getElementById("request-panel");
const lookupError = document.getElementById("lookup-error");
const actionResult = document.getElementById("action-result");
const ownerGrant = document.getElementById("owner-grant");
const grantForm = document.getElementById("grant-form");
const grantResult = document.getElementById("grant-result");
const restoreButton = document.getElementById("restore-button");
const purgeButton = document.getElementById("purge-button");
const purgeConfirmation = document.getElementById("purge-confirmation");
const purgeInput = document.getElementById("purge-input");
const purgePhrase = document.getElementById("purge-phrase");
const purgeConfirmButton = document.getElementById("purge-confirm-button");
let current = null;

function value(form, name) {
  return new FormData(form).get(name)?.toString().trim() || "";
}

async function api(path, body, method = "POST") {
  const response = await fetch(`/api${path}`, {
    method,
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "x-zeros-request": "dashboard",
    },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null);
  if (response.status === 401) {
    window.location.assign(
      `/auth/start?max_age=300&return=${encodeURIComponent(`${window.location.origin}/`)}`,
    );
    throw new Error("Reauthentication required");
  }
  if (!response.ok) {
    const error = new Error(payload?.error?.message || "The operation could not be completed.");
    if (payload?.error?.code === "plan_change_loses_rights") error.review = payload.error.details;
    throw error;
  }
  return payload;
}

function when(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? date.toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : null;
}

function details(entries) {
  const list = document.getElementById("request-details");
  list.replaceChildren();
  for (const [label, value, asCode = false] of entries) {
    const term = document.createElement("dt");
    term.textContent = label;
    const description = document.createElement("dd");
    if (asCode && value) {
      const code = document.createElement("code");
      code.textContent = value;
      description.append(code);
    } else {
      description.textContent = value ?? "Unavailable";
    }
    list.append(term, description);
  }
}

function resetPurgeConfirmation() {
  purgeConfirmation.hidden = true;
  purgeInput.value = "";
  purgePhrase.textContent = "";
  purgeConfirmButton.disabled = false;
}

function completeRequestAction(message) {
  current = null;
  actionResult.textContent = message;
  restoreButton.disabled = true;
  purgeButton.disabled = true;
  resetPurgeConfirmation();
  purgeConfirmButton.disabled = true;
  ownerGrant.hidden = true;
}

async function loadDevelopers() {
  if (role !== "platform_owner") return;
  const response = await fetch("/api/v1/ops/session", { headers: { accept: "application/json" } });
  if (!response.ok) return;
  const session = await response.json();
  const select = grantForm?.elements.granteeUserId;
  if (!(select instanceof HTMLSelectElement)) return;
  select.replaceChildren();
  for (const developer of session.developers || []) {
    const option = document.createElement("option");
    option.value = developer.id;
    option.textContent = `${developer.displayName || developer.email} (${developer.email})`;
    select.append(option);
  }
  if (!select.options.length) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "No active developers";
    select.append(option);
  }
}

lookupForm?.addEventListener("submit", async (event) => {
  event.preventDefault();
  lookupError.textContent = "";
  actionResult.textContent = "";
  const code = value(lookupForm, "code").toUpperCase();
  const supportCaseReference = value(lookupForm, "supportCaseReference");
  try {
    const payload = await api(`/v1/ops/deletions/${encodeURIComponent(code)}/lookup`, {
      supportCaseReference,
      ownershipVerification: "confirmed_out_of_band",
    });
    current = { code, supportCaseReference, payload };
    const account = payload.target.kind === "account";
    const name = account
      ? payload.target.maskedEmail || "Purged account"
      : payload.target.name || "Purged organization";
    const members = payload.target.memberCount;
    document.getElementById("request-summary").textContent = name;
    document.getElementById("request-title").textContent = account
      ? "Account deletion"
      : `Organization deletion${Number.isSafeInteger(members) ? ` · ${members} ${members === 1 ? "member" : "members"}` : ""}`;
    const avatar = document.getElementById("request-avatar");
    if (avatar) avatar.textContent = name.trim().charAt(0).toUpperCase();
    const state = document.getElementById("request-state");
    const stateName = String(payload.deletion.state || "");
    state.textContent = `${stateName.charAt(0).toUpperCase()}${stateName.slice(1).replaceAll("_", " ")}`;
    state.className = `badge${stateName === "scheduled" ? " warning" : ""}`;
    details([
      ["Recovery code", payload.deletion.recoveryCode, true],
      ["Requested", when(payload.deletion.requestedAt)],
      ["Scheduled purge", when(payload.deletion.purgeAfter)],
      ["Two-person recovery", payload.target.businessOrganization ? "Required" : "Not required"],
    ]);
    resetPurgeConfirmation();
    grantResult.textContent = "";
    ownerGrant.hidden = role !== "platform_owner";
    restoreButton.disabled = payload.deletion.state !== "scheduled";
    purgeButton.disabled = payload.deletion.state !== "scheduled" || role !== "developer";
    requestPanel.hidden = false;
  } catch (error) {
    current = null;
    requestPanel.hidden = true;
    lookupError.textContent = error instanceof Error ? error.message : "Lookup failed";
  }
});

grantForm?.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!current) return;
  grantResult.textContent = "";
  try {
    const payload = await api(`/v1/ops/deletions/${encodeURIComponent(current.code)}/grants`, {
      supportCaseReference: current.supportCaseReference,
      ownershipVerification: "confirmed_out_of_band",
      granteeUserId: value(grantForm, "granteeUserId"),
      capability: value(grantForm, "capability"),
      expiresInMinutes: Number(value(grantForm, "expiresInMinutes")),
    });
    grantResult.textContent = `Approval ${payload.grant.id} expires ${when(payload.grant.expiresAt) ?? "soon"}.`;
  } catch (error) {
    grantResult.textContent = error instanceof Error ? error.message : "Approval failed";
  }
});

restoreButton?.addEventListener("click", async () => {
  if (!current) return;
  actionResult.textContent = "";
  try {
    await api(`/v1/ops/deletions/${encodeURIComponent(current.code)}/restore`, {
      supportCaseReference: current.supportCaseReference,
      ownershipVerification: "confirmed_out_of_band",
    });
    completeRequestAction(
      "Restored. All previous sessions and endpoint grants remain revoked.",
    );
  } catch (error) {
    actionResult.textContent = error instanceof Error ? error.message : "Restore failed";
  }
});

purgeButton?.addEventListener("click", () => {
  if (!current) return;
  const phrase = `FORCE PURGE ${current.code}`;
  purgePhrase.textContent = phrase;
  purgeConfirmation.hidden = false;
  purgeInput.focus();
});

purgeConfirmButton?.addEventListener("click", async () => {
  if (!current) return;
  const confirmation = purgeInput.value;
  const expected = `FORCE PURGE ${current.code}`;
  if (confirmation !== expected) {
    actionResult.textContent = "Enter the exact force-purge phrase.";
    return;
  }
  try {
    await api(`/v1/ops/deletions/${encodeURIComponent(current.code)}/force-purge`, {
      supportCaseReference: current.supportCaseReference,
      ownershipVerification: "confirmed_out_of_band",
      confirmation,
    });
    completeRequestAction("Purge queued through the verified WorkOS deletion worker.");
  } catch (error) {
    actionResult.textContent = error instanceof Error ? error.message : "Purge failed";
  }
});

document.getElementById("identity-recovery-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const output = document.getElementById("identity-result");
  try {
    const code = value(form, "code").toUpperCase();
    await api(`/v1/internal/account-recoveries/${encodeURIComponent(code)}/approve`, {
      supportCaseReference: value(form, "supportCaseReference"),
      ownershipVerification: "confirmed_out_of_band",
    });
    output.textContent = "Identity recovery approved and consumed.";
  } catch (error) {
    output.textContent = error instanceof Error ? error.message : "Recovery failed";
  }
});

void loadDevelopers();

function setupPlans(find) {
  const base = "/v1/ops/organizations";
  const results = document.getElementById("plan-results");
  const form = document.getElementById("plan-change");
  const status = document.getElementById("plan-status");
  const losses = document.getElementById("plan-losses");
  const approval = document.getElementById("plan-approval");
  const give = document.getElementById("plan-give");
  const { plan, until, reason, accept } = form.elements;
  let selected = null;
  let review = null;
  let busy = false;

  function resetReview() {
    review = null;
    losses.textContent = "";
    approval.hidden = true;
    accept.checked = false;
    give.disabled = true;
    until.disabled = !plan.value;
    if (!plan.value) until.value = "";
  }

  function descriptionFor(org) {
    const issue = org.issue === "owner_not_staff" ? " · An owner isn’t staff" : org.issue === "no_active_owner" ? " · No active owner" : "";
    return `${org.id} · ${org.personal ? "Personal" : "Shared"} · ${org.plan || "No plan of its own"}${issue}`;
  }

  function select(org) {
    selected = org;
    form.hidden = false;
    form.reset();
    status.textContent = "";
    document.getElementById("plan-name").textContent = org.name;
    const dates = org.plan ? ` · From ${when(org.validFrom)}${org.validUntil ? ` to ${when(org.validUntil)}` : ""}` : "";
    document.getElementById("plan-current").textContent =
      `${descriptionFor(org)}${dates} · ${org.members} ${org.members === 1 ? "member" : "members"} · Revision ${org.revision}`;
    plan.value = org.plan || "";
    if (org.validUntil) {
      const date = new Date(org.validUntil);
      until.value = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    }
    resetReview();
  }

  async function run(message, action) {
    if (busy) return;
    busy = true;
    status.textContent = message;
    for (const area of [find, results, form]) area.inert = true;
    try {
      await action();
    } catch (error) {
      if (error.review) showReview(error.review);
      status.textContent = error.message;
    } finally {
      for (const area of [find, results, form]) area.inert = false;
      busy = false;
    }
  }

  function lookup(internal) {
    const query = value(find, "query");
    return run("Looking up organizations…", async () => {
      selected = null;
      form.hidden = results.hidden = true;
      results.replaceChildren();
      const { organizations } = internal
        ? await api(`${base}/internal`, undefined, "GET")
        : await api(`${base}/find`, query.includes("@") ? { email: query } : { id: query });
      status.textContent = organizations.length ? "" : "No organizations found.";
      if (organizations.length === 1) return select(organizations[0]);
      for (const org of organizations) {
        const row = document.createElement("div");
        row.className = "row";
        const description = document.createElement("span");
        description.className = "row-text";
        const name = document.createElement("span");
        name.className = "row-name";
        name.textContent = org.name;
        const hint = document.createElement("span");
        hint.className = "row-hint";
        hint.textContent = descriptionFor(org);
        description.append(name, hint);
        const open = document.createElement("button");
        open.type = "button";
        open.className = "button secondary";
        open.textContent = "Select";
        open.addEventListener("click", () => select(org));
        row.append(description, open);
        results.append(row);
      }
      results.hidden = !organizations.length;
    });
  }

  function summary(counts) {
    if (!Object.values(counts).some(Boolean)) return "No losses.";
    const n = (number, label) => `${number} ${label}${number === 1 ? "" : "s"}`;
    return `${n(counts.members, "member")} losing access or invitation capacity (${n(counts.rights, "right")}). ` +
      `${counts.held} newly on Hold. ${n(counts.workspaces, "workspace")} losing a creator. ${n(counts.invitations, "invitation")} newly over the limit.`;
  }

  function showReview(data) {
    resetReview();
    review = data;
    losses.textContent = summary(data.losses) + (data.expiryLosses ? ` When this plan ends — ${summary(data.expiryLosses)}` : "");
    approval.hidden = !data.lossesDigest;
    give.disabled = !!data.lossesDigest;
  }

  const proposal = () => ({ plan: plan.value || null, validUntil: until.value ? new Date(until.value).toISOString() : null });
  find.addEventListener("submit", event => { event.preventDefault(); return lookup(false); });
  document.getElementById("plan-internal").addEventListener("click", () => lookup(true));
  for (const field of [plan, until]) field.addEventListener("input", resetReview);
  accept.addEventListener("change", () => { give.disabled = !review || !accept.checked; });
  document.getElementById("plan-look").addEventListener("click", () => {
    if (!selected || !until.reportValidity()) return;
    return run("Checking access…", async () => {
      resetReview();
      const data = await api(`${base}/${selected.id}/plan/preview`, proposal());
      if (selected.revision !== data.revision) throw new Error("The plan changed. Find the organization again.");
      showReview(data);
      status.textContent = "";
    });
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (!review || !selected || (review.lossesDigest && !accept.checked)) return;
    return run("Saving plan…", async () => {
      await api(`${base}/${selected.id}/plan`, { ...proposal(), reason: reason.value.trim(),
        expectedRevision: review.revision, lossesDigest: review.lossesDigest }, "PUT");
      resetReview();
      status.textContent = plan.value ? "Plan saved." : "The account rules apply again.";
      form.hidden = results.hidden = true;
      selected = null;
      results.replaceChildren();
      form.reset();
    });
  });
}

const planFind = document.getElementById("plan-find");
if (role === "platform_owner" && planFind) setupPlans(planFind);
