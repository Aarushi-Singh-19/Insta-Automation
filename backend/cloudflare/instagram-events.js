// Pure Instagram webhook normalizer. No database writes or external calls.
// Preserve the existing TriggerDM rule: replies and own-account comments
// must never trigger another automation. Incoming messages and postbacks are
// separate event types: a Follow Gate postback is not a welcome CTA reply.
export function extractInstagramEvents(payload) {
  if (!payload || payload.object !== "instagram" || !Array.isArray(payload.entry)) {
    throw new TypeError("Invalid Instagram webhook payload");
  }
  if (payload.entry.length > 1000) throw new TypeError("Too many Instagram webhook entries");
  const comments = [];
  const postbacks = [];
  const messages = [];
  for (const entry of payload.entry) {
    const ownerId = String(entry?.id || "");
    const changeCount = Array.isArray(entry?.changes) ? entry.changes.length : 0;
    const messageCount = Array.isArray(entry?.messaging) ? entry.messaging.length : 0;
    if (changeCount + messageCount > 1000 ||
        comments.length + postbacks.length + messages.length + changeCount + messageCount > 1000) {
      throw new TypeError("Too many Instagram webhook events");
    }
    for (const item of Array.isArray(entry?.changes) ? entry.changes : []) {
      if (item?.field !== "comments") continue;
      const value = item.value;
      if (!value || value.parent_id) continue;
      const authorId = String(value.from?.id || "");
      if (ownerId && authorId && ownerId === authorId) continue;
      const eventId = value.id == null ? "" : String(value.id);
      const postId = value.media?.id ?? value.media_id;
      if (!/^\\d+$/.test(ownerId) || !/^\\d+$/.test(eventId) || !/^\\d+$/.test(String(postId || ""))) continue;
      comments.push({
        entryId: ownerId, eventId, postId: String(postId),
        commentText: typeof value.text === "string" ? value.text : "",
        username: typeof value.from?.username === "string" ? value.from.username : "unknown",
        recipientId: authorId || null, commentTimestamp: value.timestamp || null,
      });
    }
    for (const item of Array.isArray(entry?.messaging) ? entry.messaging : []) {
      if (!/^\\d+$/.test(ownerId) ||
          !/^\\d+$/.test(String(item?.sender?.id || "")) ||
          !/^\\d+$/.test(String(item?.recipient?.id || ""))) continue;
      // A business echo is an outbound event, never a qualifying user action.
      if (item?.message && item.message.is_echo !== true &&
          typeof item.message.mid === "string" && item.message.mid.trim()) {
        const message = item.message;
        messages.push({
          entryId: ownerId,
          senderId: String(item.sender.id),
          recipientId: String(item.recipient.id),
          messageId: message.mid.trim(),
          text: typeof message.text === "string" ? message.text : "",
          quickReplyPayload: typeof message.quick_reply?.payload === "string"
            ? message.quick_reply.payload : null,
          attachments: Array.isArray(message.attachments)
            ? message.attachments.slice(0, 10).map(attachment => ({
              type: typeof attachment?.type === "string" ? attachment.type : "",
              payloadUrl: typeof attachment?.payload?.url === "string" ? attachment.payload.url : null,
            })) : [],
          ...(Number.isSafeInteger(item.timestamp) ? { timestamp: item.timestamp } : {}),
        });
      }
      if (item?.postback) {
        // Preserve full postback metadata for Follow Gate and welcome CTA
        // routing. Consumers must validate the payload against their own session.
        postbacks.push({
          entryId: ownerId, senderId: String(item.sender.id),
          recipientId: String(item.recipient.id), postback: item.postback,
          ...(Number.isSafeInteger(item.timestamp) ? { timestamp: item.timestamp } : {}),
        });
      }
    }
  }
  return { comments, postbacks, messages };
}
