import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

class ElementStub {
  constructor(id = "") {
    this.id = id;
    this.dataset = {};
    this.disabled = false;
    this.hidden = false;
    this.listeners = new Map();
    this.textContent = "";
    this.value = "";
    this.values = {};
  }

  addEventListener(type, listener) {
    this.listeners.set(type, listener);
  }

  append() {}

  focus() {}

  replaceChildren() {}

  async dispatch(type) {
    const listener = this.listeners.get(type);
    assert.ok(listener, `missing ${type} listener for #${this.id}`);
    await listener({
      currentTarget: this,
      preventDefault() {},
    });
  }
}

function deletionPayload(code) {
  return {
    target: {
      kind: "account",
      maskedEmail: "a***@example.com",
      memberCount: 0,
      businessOrganization: false,
    },
    deletion: {
      state: "scheduled",
      recoveryCode: code,
      requestedAt: "2026-09-03T00:00:00.000Z",
      purgeAfter: "2026-10-03T00:00:00.000Z",
    },
  };
}

test("a completed purge does not leave the next request confirmation disabled", async () => {
  const source = await readFile(new URL("../public/ops.js", import.meta.url), "utf8");
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, new ElementStub(id));
    return elements.get(id);
  };

  const root = element("root");
  root.dataset.role = "developer";
  const requestPanel = element("request-panel");
  const restoreButton = element("restore-button");
  const purgeButton = element("purge-button");
  const purgeConfirmButton = element("purge-confirm-button");
  requestPanel.querySelectorAll = (selector) => {
    assert.equal(selector, "button");
    return [restoreButton, purgeButton, purgeConfirmButton];
  };

  const lookupForm = element("lookup-form");
  lookupForm.values = {
    code: "ZD-AAAA-2222",
    supportCaseReference: "SUP-123456",
  };

  const responses = [
    deletionPayload("ZD-AAAA-2222"),
    { accepted: true },
    deletionPayload("ZD-BBBB-3333"),
  ];
  const context = vm.createContext({
    console,
    document: {
      createElement: () => new ElementStub(),
      getElementById: (id) => element(id),
      querySelector: (selector) => {
        assert.equal(selector, "main.layout");
        return root;
      },
    },
    fetch: async () => {
      const payload = responses.shift();
      assert.notEqual(payload, undefined, "unexpected request");
      return {
        ok: true,
        status: 200,
        async json() {
          return payload;
        },
      };
    },
    FormData: class {
      constructor(form) {
        this.form = form;
      }

      get(name) {
        return this.form.values[name] ?? null;
      }
    },
    HTMLSelectElement: class {},
    URL,
    window: {
      location: {
        assign() {},
        origin: "https://ops-alpha.zeros.build",
      },
    },
  });
  vm.runInContext(source, context, { filename: "ops.js" });

  await lookupForm.dispatch("submit");
  await purgeButton.dispatch("click");
  element("purge-input").value = "FORCE PURGE ZD-AAAA-2222";
  await purgeConfirmButton.dispatch("click");
  assert.equal(purgeConfirmButton.disabled, true);
  assert.equal(element("purge-confirmation").hidden, true);
  assert.equal(element("purge-input").value, "");

  lookupForm.values.code = "ZD-BBBB-3333";
  await lookupForm.dispatch("submit");
  assert.equal(element("purge-input").value, "");
  assert.equal(element("purge-confirmation").hidden, true);
  await purgeButton.dispatch("click");

  assert.equal(element("purge-confirmation").hidden, false);
  assert.equal(element("purge-phrase").textContent, "FORCE PURGE ZD-BBBB-3333");
  assert.equal(
    purgeConfirmButton.disabled,
    false,
    "the exact-confirmation action must be usable for the newly loaded request",
  );
});

test("a new plan review requires fresh approval, even with identical counts", async () => {
  const source = await readFile(new URL("../public/ops.js", import.meta.url), "utf8");
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, new ElementStub(id));
    return elements.get(id);
  };
  const find = element("plan-find"), form = element("plan-change"), give = element("plan-give");
  const plan = element("plan"), accept = element("accept"), until = element("until");
  form.elements = { plan, accept, until, reason: element("reason") };
  form.reset = () => {};
  until.reportValidity = () => true;
  find.values.query = "org";
  const losses = { members: 6, rights: 38, held: 5, workspaces: 2, invitations: 1 };
  const review = { losses, revision: 4, lossesDigest: "first", expiryLosses: null };
  const writes = [];
  vm.runInNewContext(source, {
    document: {
      querySelector: () => ({ dataset: { role: "platform_owner" } }),
      getElementById: element,
      createElement: () => new ElementStub(),
    },
    FormData: class {
      constructor(input) { this.input = input; }
      get(key) { return this.input.values[key]; }
    },
    fetch: async (path, options) => {
      const ok = data => ({ ok: true, status: 200, json: async () => data });
      if (path.endsWith("/session")) return { ok: false };
      if (path.endsWith("/find")) return ok({ organizations: [{ id: "org", name: "Shared", members: 6, revision: 4 }] });
      if (path.endsWith("/preview")) return ok(review);
      writes.push({ path, method: options.method, ...JSON.parse(options.body) });
      if (writes.length === 1) return {
        ok: false, status: 409,
        json: async () => ({ error: { code: "plan_change_loses_rights", details: { ...review, lossesDigest: "fresh" } } }),
      };
      return ok({ revision: 5 });
    },
  });
  await find.dispatch("submit");
  plan.value = "free";
  await plan.dispatch("input");
  form.elements.reason.value = "Review fixture";
  await element("plan-look").dispatch("click");
  assert.match(element("plan-losses").textContent, /5 newly on Hold/);
  assert.equal(give.disabled, true);
  const approve = async () => {
    accept.checked = true;
    await accept.dispatch("change");
    assert.equal(give.disabled, false);
  };
  await approve();
  await form.dispatch("submit");
  assert.equal(accept.checked, false);
  assert.equal(give.disabled, true);
  await form.dispatch("submit");
  assert.equal(writes.length, 1);
  await approve();
  await form.dispatch("submit");
  assert.deepEqual(writes, ["first", "fresh"].map(lossesDigest => ({
    path: "/api/v1/ops/organizations/org/plan", method: "PUT", plan: "free", validUntil: null,
    reason: "Review fixture", expectedRevision: 4, lossesDigest,
  })));
  assert.equal(form.hidden, true);
});
