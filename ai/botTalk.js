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

module.exports = { isBotTalkTarget, botTalkWaitMs };
