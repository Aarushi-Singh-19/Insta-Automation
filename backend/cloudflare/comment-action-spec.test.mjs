import test from "node:test";
import assert from "node:assert/strict";
import { buildCommentActionSpec } from "./comment-action-spec.js";
const comment = { eventId: "123", entryId: "999" };
const campaign = { status: "active", settings: { enableDM: true, enableReply: true, dmMessage: "Thanks!" } };
const rule = { isActive: true, replies: ["check your dm", "sent"] };
const build = overrides => buildCommentActionSpec({ comment, campaign, rule, ...overrides });
test("plans reply and comment-triggered DM without authorizing sends", () => {
  const result = build();
  assert.equal(result.ready, true);
  assert.equal(result.spec.dm.message, "Thanks!");
  assert.equal(result.spec.authorized, false);
  assert.equal(result.spec.requiresAtomicQuotaReservation, true);
  assert.equal(result.spec.reply.message, build().spec.reply.message);
});
test("respects per-campaign reply and DM toggles", () => {
  const result = build({ campaign: { ...campaign, settings: { enableDM: false, enableReply: true } } });
  assert.equal(result.ready, true);
  assert.equal(result.spec.dm, null);
  assert.equal(result.spec.requiresAtomicQuotaReservation, false);
  assert.equal(build({ campaign: { ...campaign, settings: { enableDM: false, enableReply: false } } }).ready, false);
});
test("requires Follow Gate workflow when configured", () => {
  const result = build({ campaign: { ...campaign, gate: { gateType: "FOLLOW", status: "enabled" } } });
  assert.equal(result.spec.followGateRequired, true);
});
test("fails closed on missing DM text and malformed buttons", () => {
  assert.equal(build({ campaign: { ...campaign, settings: { enableDM: true, dmMessage: "" } } }).reason, "DM_MESSAGE_MISSING");
  assert.equal(build({ campaign: { ...campaign, settings: { ...campaign.settings, dmButtons: [{ title: "Bad", url: "http://example.com" }] } } }).reason, "INVALID_DM_BUTTONS");
});
test("fails closed for inactive rule and invalid comment ID", () => {
  assert.equal(build({ rule: { ...rule, isActive: false } }).ready, false);
  assert.equal(build({ comment: { ...comment, eventId: "invalid" } }).ready, false);
});

test("uses the planner-assigned round-robin slot for each commenter", () => {
  const replies = ["reply one", "reply two", "reply three"];
  const resultFor = replyIndex => build({
    comment: { ...comment, replyIndex },
    rule: { ...rule, replies, replyMode: "round_robin" }
  });
  assert.equal(resultFor(0).spec.reply.message, "reply one");
  assert.equal(resultFor(1).spec.reply.message, "reply two");
  assert.equal(resultFor(2).spec.reply.message, "reply three");
  assert.equal(resultFor(3).spec.reply.message, "reply one");
});

test("sends only the welcome CTA first, then leaves configured main-DM buttons for the CTA response", () => {
  const result = build({ campaign: { ...campaign, settings: {
    ...campaign.settings, followUpEnabled: true, welcomeMessageEnabled: true,
    welcomeMessage: "Welcome — tap below for the details.", welcomeCtaText: "Send details",
    dmButtons: [{ title: "click", url: "https://example.com/details" }]
  } } });
  assert.equal(result.ready, true);
  assert.equal(result.spec.dm.message, "Welcome — tap below for the details.");
  assert.deepEqual(result.spec.dm.buttons, [{
    type: "postback", title: "Send details", payload: "TRIGGERDM:FOLLOWUP:999:123"
  }]);
  assert.notEqual(result.spec.dm.message, campaign.settings.dmMessage);
});

test("keeps the main DM unchanged when welcome messaging is disabled", () => {
  const result = build();
  assert.equal(result.spec.dm.message, "Thanks!");
  assert.deepEqual(result.spec.dm.buttons, []);
});

test("fails closed when an enabled welcome message is blank", () => {
  const result = build({ campaign: { ...campaign, settings: {
    ...campaign.settings, welcomeMessageEnabled: true, welcomeMessage: " "
  } } });
  assert.equal(result.ready, false);
  assert.equal(result.reason, "WELCOME_MESSAGE_MISSING");
});
test("welcome CTA is the only first-message button; main DM buttons are kept for the details DM", () => {
  const result = build({ campaign: { ...campaign, settings: {
    ...campaign.settings, followUpEnabled: true, welcomeMessageEnabled: true,
    welcomeMessage: "Welcome first",
    dmButtons: [
      { title: "First", url: "https://example.com/1" },
      { title: "Second", url: "https://example.com/2" },
      { title: "Third", url: "https://example.com/3" }
    ]
  } } });
  assert.equal(result.ready, true);
  assert.deepEqual(result.spec.dm.buttons, [{
    type: "postback", title: "Send me the details",
    payload: "TRIGGERDM:FOLLOWUP:999:123"
  }]);
});

test("rejects welcome button-template messages over Instagram's 640-character limit", () => {
  const result = build({ campaign: { ...campaign, settings: {
    ...campaign.settings, welcomeMessageEnabled: true, welcomeMessage: "x".repeat(641)
  } } });
  assert.equal(result.ready, false);
  assert.equal(result.reason, "WELCOME_MESSAGE_TOO_LONG");
});

test("follow-up settings do not force welcome DM when the creator disables it", () => {
  const result = build({ campaign: { ...campaign, settings: { ...campaign.settings, followUpEnabled: true, welcomeMessageEnabled: false, dmButtons: [{ title: "Main link", url: "https://example.com" }] } } });
  assert.equal(result.spec.dm.message, "Thanks!");
  assert.deepEqual(result.spec.dm.buttons, [{ title: "Main link", url: "https://example.com" }]);
});
