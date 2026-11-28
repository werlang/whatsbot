import { Model } from "./model.js";

/** Reads UTC dates returned by mysql2 as Date objects or DATETIME strings. */
function readDateTime(value) {
    if (typeof value === "string" && /^\d{4}-\d{2}-\d{2} /.test(value)) {
        return new Date(`${value.replace(" ", "T")}Z`);
    }

    return new Date(value);
}

/** Reads the numeric Baileys timestamp, including a serialized protobuf Long. */
function readMessageTimestamp(value, sentAt) {
    const timestamp = value && typeof value === "object"
        ? value.high * 2 ** 32 + (value.low >>> 0)
        : Number(value);
    return Number.isSafeInteger(timestamp) && timestamp > 0
        ? timestamp
        : Math.floor(readDateTime(sentAt).getTime() / 1000);
}

/** Stores the messages observed by one WhatsApp session. */
class Message extends Model {
    static table = "messages";
    static view = [
        "id", "session_id", "chat_jid", "message_id", "from_me", "participant",
        "push_name", "message_type", "body", "sent_at", "created_at", "updated_at",
    ];

    /** Upserts one observed message without changing its existing anchor. */
    static async upsert(row) {
        await this.driver.upsertMessage(row);
    }

    /** Returns the message fields exposed by the history API. */
    static normalize(row) {
        if (!row) return null;

        return {
            id: row.id,
            sessionId: row.session_id,
            chatJid: row.chat_jid,
            messageId: row.message_id,
            fromMe: Boolean(row.from_me),
            participant: row.participant,
            pushName: row.push_name,
            messageType: row.message_type,
            body: row.body,
            sentAt: row.sent_at == null ? null : readDateTime(row.sent_at).toISOString(),
            createdAt: row.created_at == null ? null : readDateTime(row.created_at).toISOString(),
            updatedAt: row.updated_at == null ? null : readDateTime(row.updated_at).toISOString(),
        };
    }

    /** Returns the latest bounded set for one chat, ordered oldest to newest. */
    static async listByChat(sessionId, chatJids, limit = 200) {
        const rows = await this.find({
            filter: { session_id: sessionId, chat_jid: chatJids },
            opt: { order: { sent_at: -1, id: -1 }, limit },
        });
        return rows.reverse();
    }

    /** Loads the oldest dated message and its original Baileys anchor key. */
    static async findOldest(sessionId, chatJids) {
        const [row] = await this.driver.find(this.table, {
            filter: { session_id: sessionId, chat_jid: chatJids, sent_at: { not: null } },
            view: ["chat_jid", "message_id", "from_me", "sent_at", "raw"],
            opt: { order: { sent_at: 1, id: 1 }, limit: 1 },
        });
        if (!row) return null;

        const raw = typeof row.raw === "string" ? JSON.parse(row.raw) : row.raw;
        return {
            key: {
                remoteJid: raw?.key?.remoteJid || row.chat_jid,
                fromMe: Boolean(row.from_me),
                id: row.message_id,
            },
            timestamp: readMessageTimestamp(raw?.messageTimestamp, row.sent_at),
        };
    }
}

export { Message };
