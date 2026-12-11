// ==========================================
// Bot同士の会話（ボットトーク）の判定ヘルパー
// handlers/aiChatHandler.js から使う。
// 単体テストしやすいよう、副作用のない純粋関数だけを置く。
// ==========================================

// そのメッセージが「相方Botからのボットトーク対象」かどうか
// 条件: 設定済み / Botの発言 / 相方Bot本人 / 専用チャンネル
function isBotTalkTarget(config, message) {
  if (!config.botTalkChannelId || !config.botTalkPartnerId) return false;
  if (!message?.author?.bot) return false;
  if (message.author.id !== config.botTalkPartnerId) return false;
  return message.channel?.id === config.botTalkChannelId;
}

// 次にボットトークを送信できるまでの待ち時間（ミリ秒）。0なら即送信可
function botTalkWaitMs(now, lastSentAt, intervalMs) {
  if (!lastSentAt) return 0;
  const elapsed = now - lastSentAt;
  return elapsed >= intervalMs ? 0 : intervalMs - elapsed;
}

// 時刻 afterTs の直後に来るスロット境界（epoch から intervalMs ごとの区切り）
// 間隔60分なら毎時0分が境界になる。両Botが同じ計算をするので、
// 「相方が8時に送信 → 自分は9時 → 相方は10時」の交互リズムが時計でそろう
function nextSlotMs(afterTs, intervalMs) {
  if (!intervalMs || intervalMs <= 0) return afterTs;
  return (Math.floor(afterTs / intervalMs) + 1) * intervalMs;
}

// ボットトークの稼働時間帯（日本時間 0時〜12時）かどうか
// Groq無料枠の1日トークン上限を普通のチャット分に残すため、昼〜夜は止める
function isBotTalkActiveTime(now = Date.now()) {
  const jstHour = new Date(now + 9 * 60 * 60 * 1000).getUTCHours();
  return jstHour >= 0 && jstHour < 12;
}

module.exports = { isBotTalkTarget, botTalkWaitMs, nextSlotMs, isBotTalkActiveTime };
