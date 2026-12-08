// ==========================================
// AIチャット設定（環境変数から読み込み）
// ==========================================

// 数値系の環境変数を安全に読む（不正な値なら既定値を使う）
function readPositiveInt(name, defaultValue) {
  const value = Number.parseInt(process.env[name], 10);
  if (Number.isNaN(value) || value <= 0) return defaultValue;
  return value;
}

// カンマ区切りのチャンネルID一覧を読む
function readChannelIds() {
  const raw = process.env.AI_CHANNEL_IDS || '';
  const ids = raw
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  return new Set(ids);
}

const aiConfig = {
  // AIチャット全体のON/OFF（'true' のときだけ有効）
  enabled: process.env.AI_ENABLED === 'true',

  // Groq APIキー（Renderの環境変数にだけ入れる。コードやGitHubには書かない）
  apiKey: process.env.GROQ_API_KEY || '',

  // 使用モデル（llama-3.1-8b-instant は2026-08-16にGroq側で廃止されたため、
  // Groq公式の移行先である gpt-oss-120b を既定にする。AI_MODEL で差し替え可能）
  model: process.env.AI_MODEL || 'openai/gpt-oss-120b',

  // メンションなしでもAIが応答する専用チャンネルのID一覧
  channelIds: readChannelIds(),

  // 同じ人が連続で話しかけられる間隔（ミリ秒）
  cooldownMs: readPositiveInt('AI_COOLDOWN_MS', 5000),

  // サーバー（ギルド）単位の1日あたり応答上限
  dailyLimitPerGuild: readPositiveInt('AI_DAILY_LIMIT', 300),

  // 会話履歴として覚えるターン数（1ターン = ユーザー発言 + 和紙の返答）
  maxHistoryTurns: readPositiveInt('AI_MAX_HISTORY_TURNS', 10),

  // 1回の入力として受け付ける最大文字数（超過分は切り捨て）
  maxInputChars: readPositiveInt('AI_MAX_INPUT_CHARS', 2000),

  // Bot同士の会話（専用チャンネルで相方Botとおしゃべりする機能）
  // 専用チャンネルのID（未設定ならボットトーク無効）
  botTalkChannelId: process.env.BOT_TALK_CHANNEL_ID || '',

  // 相方BotのユーザーID（このBotの発言にだけ反応する）
  botTalkPartnerId: process.env.BOT_TALK_PARTNER_ID || '',

  // 自分がボットトークを送る最小間隔（ミリ秒）
  botTalkIntervalMs: readPositiveInt('BOT_TALK_INTERVAL_MS', 600000),

  // 会話が止まった時に口火を切る役（片方のBotだけ true にする）
  botTalkStarter: process.env.BOT_TALK_STARTER === 'true'
};

module.exports = aiConfig;
