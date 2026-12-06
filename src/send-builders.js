import { MessageType, MessageItemType, MessageState } from "./constants.js";

export function generateClientId(prefix = "wxb") {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Build sendmessage request for a text message. */
export function buildTextMessageReq({ to, text, contextToken, runId, clientId }) {
  return {
    msg: {
      from_user_id: "",
      to_user_id: to,
      client_id: clientId || generateClientId(),
      message_type: MessageType.BOT,
      message_state: MessageState.FINISH,
      item_list: text
        ? [{ type: MessageItemType.TEXT, text_item: { text } }]
        : undefined,
      context_token: contextToken || undefined,
      run_id: runId || undefined,
    },
  };
}

/** Build a single MessageItem send request. */
export function buildItemMessageReq({ to, item, contextToken, runId, clientId }) {
  return {
    msg: {
      from_user_id: "",
      to_user_id: to,
      client_id: clientId || generateClientId(),
      message_type: MessageType.BOT,
      message_state: MessageState.FINISH,
      item_list: [item],
      context_token: contextToken || undefined,
      run_id: runId || undefined,
    },
  };
}

export function buildImageItem(uploaded) {
  return {
    type: MessageItemType.IMAGE,
    image_item: {
      media: {
        encrypt_query_param: uploaded.downloadEncryptedQueryParam,
        aes_key: Buffer.from(uploaded.aeskey).toString("base64"),
        encrypt_type: 1,
      },
      mid_size: uploaded.fileSizeCiphertext,
    },
  };
}

export function buildFileItem(uploaded, fileName) {
  return {
    type: MessageItemType.FILE,
    file_item: {
      media: {
        encrypt_query_param: uploaded.downloadEncryptedQueryParam,
        aes_key: Buffer.from(uploaded.aeskey).toString("base64"),
        encrypt_type: 1,
      },
      file_name: fileName,
      len: String(uploaded.fileSize),
    },
  };
}

export function buildVideoItem(uploaded) {
  return {
    type: MessageItemType.VIDEO,
    video_item: {
      media: {
        encrypt_query_param: uploaded.downloadEncryptedQueryParam,
        aes_key: Buffer.from(uploaded.aeskey).toString("base64"),
        encrypt_type: 1,
      },
      video_size: uploaded.fileSizeCiphertext,
    },
  };
}
