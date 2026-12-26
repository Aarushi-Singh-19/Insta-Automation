# Reply-triggered follow-up DM

Automations can optionally send one follow-up DM after a recipient replies to the initial automation DM. The timer starts from the inbound reply and supports 1, 15, or 30 minutes. The feature is disabled by default, ignores message echoes, deduplicates by automation and recipient, and cancels delivery if the automation is no longer active or the Instagram 24-hour messaging window has expired.

The follow-up uses the existing Instagram messaging worker and subscription access check. No follow-up is scheduled when the recipient does not reply.