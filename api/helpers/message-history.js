import { BufferJSON, getContentType, jidNormalizedUser, normalizeMessageContent, toNumber } from "baileys";

/**
 * Uses one key for public phone JIDs and their equivalent Baileys wire JIDs.
 */
function normalizeHistoryChatJid(jid) {
    return typeof jid === "string" ? jidNormalizedUser(jid.trim().toLowerCase()) : "";
}

/**
 * Converts a Baileys timestamp to a UTC date, leaving undated envelopes out of anchor selection.
 */
function readMessageDate(timestamp) {
    const value = Number(toNumber(timestamp));
    const milliseconds = value < 1e12 ? value * 1000 : value;
    const date = new Date(milliseconds);
    return value > 0 && Number.isFinite(date.getTime()) && date.getUTCFullYear() <= 9999 ? date : null;
}

/**
 * Maps a keyed WhatsApp envelope to one history row, keeping the original wire key in raw.
 */
function mapHistoryMessage(sessionId, message, chatJid = normalizeHistoryChatJid(message?.key?.remoteJid)) {
    const key = message?.key;
    if (!chatJid || typeof key?.id !== "string" || !key.id) {
        return null;
    }

    const content = normalizeMessageContent(message.message);
    const type = getContentType(content) || (message.messageStubType ? "messageStub" : "unknown");
    const text = content?.conversation ?? content?.extendedTextMessage?.text ?? content?.[type]?.caption;
    const body = typeof text === "string" && text.length ? text : `[${type.replace(/Message$/, "")}]`;

    return {
        session_id: sessionId,
        chat_jid: chatJid,
        message_id: key.id,
        from_me: Boolean(key.fromMe),
        participant: key.participant || null,
        push_name: message.pushName || null,
        message_type: type,
        body,
        sent_at: readMessageDate(message.messageTimestamp),
        // Baileys adds alternate JIDs that the protobuf JSON encoder omits.
        raw: JSON.stringify({ ...message, key: { ...key } }, (name, value) => typeof value === "bigint"
            ? value.toString()
            : BufferJSON.replacer(name, value)),
    };
}

export { mapHistoryMessage, normalizeHistoryChatJid };
