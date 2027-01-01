import test from "node:test";
import assert from "node:assert/strict";
import { shouldUseTargetedFollowPostbackDrain } from "./production-automation.js";

test("welcome CTA postbacks use the full follow-up drain", () => {
  assert.equal(shouldUseTargetedFollowPostbackDrain({
    comments: [],
    postbacks: [{ postback: { payload: "TRIGGERDM:FOLLOWUP:123:456" } }]
  }), false);
});

test("Follow Gate postbacks retain the targeted verification path", () => {
  assert.equal(shouldUseTargetedFollowPostbackDrain({
    comments: [],
    postbacks: [{ postback: { payload: "VERIFY:follow:comment:123:456" } }]
  }), true);
});

test("comment webhooks use the normal automation drain", () => {
  assert.equal(shouldUseTargetedFollowPostbackDrain({
    comments: [{ eventId: "456" }],
    postbacks: [{ postback: { payload: "VERIFY:follow:comment:123:456" } }]
  }), false);
});
