import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { VenmoPaymentPanel } from "./VenmoPaymentPanel";
import { buildVenmoPaymentUrl } from "@/utils/venmoPayment";

test("renders one payment-specific Venmo handoff and an exact-note fallback", () => {
  const html = renderToStaticMarkup(
    <VenmoPaymentPanel courseNumber="CSCI 104" paidId="01234567" section="12345" semester="20263" showQr />,
  );

  assert.match(html, /Pay @JonLuca \$1\.00 on Venmo/);
  assert.match(html, /Required payment note/);
  assert.match(html, /01234567/);
  assert.match(html, /separate \$1 payment for every section/);
  assert.match(html, /Never use 9020 as the payment note/);
  assert.ok(html.includes(`href="${buildVenmoPaymentUrl("01234567").replaceAll("&", "&amp;")}"`));
  assert.doesNotMatch(html, /venmo\.com\/u\/jonluca/);
  assert.match(html, /Show QR code to scan in Venmo/);
  assert.match(html, /Scan with Venmo to open @JonLuca’s profile/);
  assert.doesNotMatch(html, /<svg/);
});

test("does not show a QR when the compact handoff does not request one", () => {
  const html = renderToStaticMarkup(
    <VenmoPaymentPanel paidId="87654321" section="54321" semester="20263" showQr={false} />,
  );

  assert.doesNotMatch(html, /<svg/);
  assert.doesNotMatch(html, /Show QR code/);
  assert.match(html, /87654321/);
});
