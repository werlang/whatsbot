import { readFile } from "node:fs/promises";
import path from "node:path";
import { BufferJSON, getContentType, jidNormalizedUser, normalizeMessageContent, toNumber } from "baileys";

/**
 * Uses the same chat key for public JIDs and Baileys live or archived JIDs.
 */
function normalizeHistoryChatJid(jid) {
    if (typeof jid !== "string") return "";

    // Baileys cleans hosted JIDs on live messages, but history batches can retain them.
    const wireJid = jid.trim().toLowerCase().replace(/@hosted$/, "@s.whatsapp.net").replace(/@hosted\.lid$/, "@lid");
    return jidNormalizedUser(wireJid);
}

/** Reads Baileys rc14's PN/LID mapping locally, including before a socket exists. */
async function readStoredHistoryChatAlias(jid, { keys, authDirectory }) {
    const match = /^(\d{1,32})@(s\.whatsapp\.net|lid)$/.exec(jid);
    if (!match) return null;

    const [, user, server] = match;
    const key = server === "lid" ? `${user}_reverse` : user;
    try {
        // getLIDForPN can query WhatsApp on a miss. Use the local key store or its file instead.
        const aliasUser = keys
            ? (await keys.get("lid-mapping", [key]))?.[key]
            : JSON.parse(await readFile(path.join(authDirectory, `lid-mapping-${key}.json`), "utf8"));
        return typeof aliasUser === "string" && /^\d{1,32}$/.test(aliasUser)
            ? `${aliasUser}@${server === "lid" ? "s.whatsapp.net" : "lid"}`
            : null;
    } catch {
        return null;
    }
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
        // Keep alternate JIDs but leave app-state and group encryption keys in Baileys' key store.
        raw: JSON.stringify({ ...message, key: { ...key } }, (name, value) => {
            if (name === "appStateSyncKeyShare" || name === "senderKeyDistributionMessage"
                || name === "fastRatchetKeySenderKeyDistributionMessage") return undefined;
            return typeof value === "bigint" ? value.toString() : BufferJSON.replacer(name, value);
        }),
    };
}

export { mapHistoryMessage, normalizeHistoryChatJid, readStoredHistoryChatAlias };
