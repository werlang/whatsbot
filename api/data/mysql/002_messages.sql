CREATE TABLE IF NOT EXISTS messages (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    session_id VARCHAR(64) NOT NULL,
    chat_jid VARCHAR(128) NOT NULL,
    message_id VARCHAR(128) NOT NULL,
    from_me BOOLEAN NOT NULL,
    participant VARCHAR(128) DEFAULT NULL,
    push_name VARCHAR(255) DEFAULT NULL,
    message_type VARCHAR(128) NOT NULL,
    body MEDIUMTEXT NOT NULL,
    sent_at DATETIME(3) DEFAULT NULL,
    raw JSON NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    UNIQUE KEY uk_messages_session_message (session_id, message_id),
    INDEX idx_messages_chat_sent (session_id, chat_jid, sent_at, id)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
