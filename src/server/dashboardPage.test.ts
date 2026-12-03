import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import test from "node:test";
import { loadDashboardPageProps } from "./dashboardPage";

const response = () => new ServerResponse(new IncomingMessage(new Socket()));

test("a signed phone setup link preserves the target watch through verification and removes the credential on arrival", async () => {
  const key = "test-verification-key";
  const phoneFor = "target-watch";
  const query = { key, phoneFor, unrelated: "discard-me" };
  for (const validAccount of [false, true]) {
    const res = response();
    const result = await loadDashboardPageProps({ query, res }, async (suppliedKey) => {
      assert.equal(suppliedKey, key);
      return { validAccount };
    });
    assert.ok("redirect" in result && result.redirect);
    const destination = new URL(result.redirect.destination, "https://usc.example");
    assert.equal(destination.pathname, validAccount ? "/dashboard" : "/verify");
    assert.deepEqual(Object.fromEntries(destination.searchParams), validAccount ? { phoneFor } : { key, phoneFor });
    assert.match(String(res.getHeader("Set-Cookie")), /^verificationKey=test-verification-key;/);
  }

  assert.deepEqual(
    await loadDashboardPageProps({ query: { phoneFor }, res: response() }, () => assert.fail("no credential")),
    { props: { phoneFor } },
  );
});

test("ordinary dashboard links keep their existing destination without a phone setup target", async () => {
  const res = response();
  const result = await loadDashboardPageProps({ query: { key: "test-login-key" }, res }, async () => ({
    validAccount: true,
  }));
  assert.deepEqual(result, { redirect: { destination: "/dashboard", permanent: false } });
  assert.deepEqual(await loadDashboardPageProps({ query: {}, res }, () => assert.fail("no credential")), { props: {} });
});

test("an invalid setup credential issues no cookie or phone editor target", async () => {
  const res = response();
  const result = await loadDashboardPageProps(
    { query: { key: "unknown-key", phoneFor: "target-watch" }, res },
    async () => null,
  );
  assert.deepEqual(result, { props: {} });
  assert.equal(res.getHeader("Set-Cookie"), undefined);
});
