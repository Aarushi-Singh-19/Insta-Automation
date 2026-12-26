const axios = require("axios");

const GRAPH_VERSION = "v25.0";

async function replyToComment({ accessToken, commentId, message }) {
  try {
    console.log("REPLY ATTEMPT");
    console.log("COMMENT ID:", commentId);
    console.log("TOKEN LENGTH:", accessToken?.length);

    const url = `https://graph.instagram.com/${GRAPH_VERSION}/${commentId}/replies`;

    const res = await axios.post(url, null, {
 params: {
    message,
    access_token: accessToken,
},
    });

    console.log("REPLY SUCCESS:", res.data);

    return res.data;
  } catch (err) {
    console.log(
      "REPLY ERROR:",
      JSON.stringify(err.response?.data || err.message, null, 2)
    );

    throw err;
  }
}

async function sendDM({
  accessToken,
  instagramBusinessId,
  commentId,
  recipientId,
  message,
  buttons = [],
  followUpPromptEnabled = false,
}) {
  try {
    const recipient = commentId
      ? { comment_id: commentId }
      : recipientId
      ? { id: recipientId }
      : null;

    if (!recipient) {
      throw new Error("DM_RECIPIENT_REQUIRED");
    }

    // const url =  // temproray removing 
    //   `https://graph.facebook.com/${GRAPH_VERSION}/` +
    //   `${instagramBusinessId}/messages`;

    const url =
  `https://graph.instagram.com/${GRAPH_VERSION}/` +
  `${instagramBusinessId}/messages`;

    const validButtons = Array.isArray(buttons)
      ? buttons.slice(0, 3).filter((button) =>
          typeof button?.title === "string" &&
          button.title.trim() &&
          button.title.trim().length <= 20 &&
          typeof button?.url === "string" &&
          button.url.trim().toLowerCase().startsWith("https://")
        )
      : [];

    const outgoingMessage = validButtons.length
      ? {
          attachment: {
            type: "template",
            payload: {
              template_type: "button",
              text: message,
              buttons: validButtons.map((button) => ({
                type: "web_url",
                title: button.title.trim(),
                url: button.url.trim(),
              })),
            },
          },
        }
      : { text: message };

    if (followUpPromptEnabled) {
      outgoingMessage.quick_replies = [{
        content_type: "text",
        title: "Continue",
        payload: "TRIGGERDM_FOLLOWUP_CONTINUE",
      }];
    }

    const res = await axios.post(
      url,
      {
        recipient,
        message: outgoingMessage,
      },
      {
        params: {
          access_token: accessToken,
        },
      }
    );

    console.log("DM SUCCESS:", res.data);

    return res.data;
  } catch (err) {
    console.log(
      "DM ERROR:",
      JSON.stringify(err.response?.data || err.message, null, 2)
    );

    throw err;
  }
}

async function sendFollowGateMessage({
  accessToken,
  instagramBusinessId,
  commentId,
  recipientId,
  openingMessage,
  buttonText,
  profileUrl,
  mediaUrl,
  verificationToken,
}) {
  try {
    if (!commentId && !recipientId) {
      throw new Error("FOLLOW_GATE_RECIPIENT_REQUIRED");
    }

    if (!verificationToken) {
      throw new Error("FOLLOW_GATE_TOKEN_REQUIRED");
    }

    const url =
      `https://graph.instagram.com/${GRAPH_VERSION}/` +
      `${instagramBusinessId}/messages`;

    const recipient = commentId
      ? {
          comment_id: commentId,
        }
      : {
          id: recipientId,
        };

    const payload = {
      recipient,

      message: {
        attachment: {
          type: "template",

          payload: {
            template_type: "button",

            text:
              openingMessage ||
              "Follow us to unlock your DM.",

            buttons: [
              {
                type: "web_url",
                url: profileUrl,
                title: "Visit Profile",
              },
              ...(typeof mediaUrl === "string" && mediaUrl.trim().toLowerCase().startsWith("https://")
                ? [{
                    type: "web_url",
                    url: mediaUrl.trim(),
                    title: "Visit Reel",
                  }]
                : []),
              {
                type: "web_url",
                title: buttonText || "I'm Following",
                url: `https://triggerdm.in/follow/verify?token=${encodeURIComponent(
                  verificationToken
                )}`,
              },
            ],
          },
        },
      },
    };

    // ===============================
    // DEBUG RECIPIENT
    // ===============================
    console.log(
      "FOLLOW GATE RECIPIENT:",
      {
        commentId,
        recipientId,
        usingCommentId: Boolean(commentId),
      }
    );

    console.log(
      "FOLLOW GATE PAYLOAD:",
      JSON.stringify(payload, null, 2)
    );

    // ===============================
    // SEND MESSAGE
    // ===============================
    const res = await axios.post(
      url,
      payload,
      {
        params: {
          access_token: accessToken,
        },
      }
    );

    console.log(
      "FOLLOW GATE DM SUCCESS:",
      res.data
    );

    return res.data;
  } catch (err) {
    console.log(
      "FOLLOW GATE DM ERROR:",
      JSON.stringify(
        err.response?.data || err.message,
        null,
        2
      )
    );

    throw err;
  }
}
  async function getUserProfile({
  accessToken,
  instagramScopedUserId,
}) {
  try {
    const url =
      `https://graph.instagram.com/${GRAPH_VERSION}/` +
      instagramScopedUserId;

    const res = await axios.get(url, {
      params: {
        fields:
          "id,name,username,profile_pic,follower_count,is_user_follow_business,is_business_follow_user",
        access_token: accessToken,
      },
    });

    console.log("USER PROFILE RESPONSE:");
    console.dir(res.data, { depth: null });

    return res.data;
  } catch (err) {
    console.log(
      "USER PROFILE ERROR:",
      JSON.stringify(err.response?.data || err.message, null, 2)
    );

    throw err;
  }
}


module.exports = {
  replyToComment,
  sendDM,
  sendFollowGateMessage,
  getUserProfile,
};
