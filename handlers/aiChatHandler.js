// ==========================================
// AIチャット処理（Groq × 和紙ペルソナ）
// ==========================================
// 発火条件:
//  1. 和紙のメッセージへのリプライ
//  2. 和紙へのメンション + 本文あり（メンションのみは既存のランダム返信に任せる）
//  3. AI専用チャンネル（AI_CHANNEL_IDS）での発言
//  4. Bot同士の会話（BOT_TALK_CHANNEL_ID 内での相方Botの発言へ、間隔を空けて応答）
// エラーが起きても Bot 本体は絶対に落とさない（必ず握りつぶしてフォールバックする）。

const aiConfig = require('../config/ai');
const { generateReply } = require('../ai/provider');
const { stripBotMention, splitMessage, splitStandaloneLinks } = require('../ai/textUtils');
const { isBotTalkTarget, botTalkWaitMs, nextSlotMs, isBotTalkActiveTime } = require('../ai/botTalk');
const replyData = require('../data/replies');
const {
  getAiHistory,
  saveAiHistory,
  clearAiHistory,
  isChannelDisabled,
  getCustomReplies,
  getBotTalkIntervalMinutes,
  saveBotTalkIntervalMinutes
} = require('../db/database');

// エラー時のフォールバック文（和紙口調）
const FALLBACK_TEXT = '…今は頭が働かないのだ。少し待ってから話しかけるのだ';

// /wappa の語彙（静的データ＋DBの追加分）を全てAIへ渡すための文脈
// 毎回DBを引かないよう5分間キャッシュする
let wappaPhrasesCache = { at: 0, list: null };
const WAPPA_PHRASES_CACHE_MS = 5 * 60 * 1000;

async function getWappaPhrases() {
  const now = Date.now();
  if (wappaPhrasesCache.list && now - wappaPhrasesCache.at < WAPPA_PHRASES_CACHE_MS) {
    return wappaPhrasesCache.list;
  }

  let custom = [];
  try {
    custom = await getCustomReplies('adaReplies');
  } catch (error) {
    console.error('AIチャット: /wappa追加分の取得に失敗:', error);
  }

  const list = [...new Set(
    [...(replyData.adaReplies || []), ...custom]
      .map((phrase) => String(phrase).trim())
      .filter(Boolean)
  )];

  wappaPhrasesCache = { at: now, list };
  return list;
}

function buildWappaPhraseContext(phrases) {
  if (!phrases || phrases.length === 0) return '';
  return [
    '',
    '【和紙の記憶の言葉（/wappaの語彙）】',
    '以下は和紙が覚えている言葉・言い回しの全リストなのだ。会話の流れに合う時だけ、自然に織り交ぜたり話題にしたりしてよいのだ。リストをそのまま読み上げたり、一度に全部出したりはしないのだ。',
    ...phrases.map((phrase) => `- ${phrase}`)
  ].join('\n');
}

// /wappa の語彙文脈を取得（失敗してもAI応答自体は止めない）
async function getWappaPhraseContext() {
  try {
    return buildWappaPhraseContext(await getWappaPhrases());
  } catch (error) {
    console.error('AIチャット: /wappa語彙の構築に失敗:', error);
    return '';
  }
}

// Bot同士の会話: 自分が最後にボットトークを送信した時刻と、予約中の返信タイマー
let lastBotTalkSentAt = 0;
let botTalkTimer = null;

// ユーザー単位クールダウン（userId -> 最終応答時刻）
const lastReplyAtByUser = new Map();
// フォールバック文を最後に送った時刻（userId -> 時刻）。連投防止用
const lastFallbackAtByUser = new Map();
// ギルド単位の日次カウンタ { date: 'YYYY-MM-DD', counts: Map<guildId, number> }
let dailyCounter = { date: null, counts: new Map() };

// 今日の日次カウンタを取得（日付が変わっていたらリセット）
function getTodayCounts() {
  const today = new Date().toISOString().slice(0, 10);
  if (dailyCounter.date !== today) {
    dailyCounter = { date: today, counts: new Map() };
  }
  return dailyCounter.counts;
}

// このサーバーの今日のAI応答回数と上限（/capa の表示用）
function getGuildDailyCount(guildId) {
  const counts = getTodayCounts();
  return { used: counts.get(guildId) || 0, limit: aiConfig.dailyLimitPerGuild };
}

// クールダウン中かどうか
function isOnCooldown(userId, now) {
  const last = lastReplyAtByUser.get(userId);
  return last !== undefined && now - last < aiConfig.cooldownMs;
}

// フォールバック文を送る（クールダウン中は送らず静かにする）
async function sendFallbackOnce(message, now) {
  const last = lastFallbackAtByUser.get(message.author.id);
  if (last !== undefined && now - last < aiConfig.cooldownMs) return;
  lastFallbackAtByUser.set(message.author.id, now);
  await message.reply(FALLBACK_TEXT).catch(() => {});
}

// 返答を順番に送る（先頭だけ元の発言へのリプライにする）
// URLだけの行は独立した発言として送る（RPGリンクの二段構え用）
async function sendReplyInChunks(message, text) {
  const blocks = splitStandaloneLinks(text);
  let isFirst = true;
  for (const block of blocks) {
    for (const chunk of splitMessage(block, 2000)) {
      if (isFirst) {
        await message.reply(chunk);
        isFirst = false;
      } else {
        await message.channel.send(chunk);
      }
    }
  }
}

// AI生成と送信の共通処理（通常のAIチャットとボットトークで共用）
// カウンタとクールダウンの記録は呼び出し側が済ませてから呼ぶこと

// ボットトークでの役割: 和紙1は「答える側」
// 相方（闇の和紙）が質問を投げてくるので、考えて答える。RPG勧誘はしない
const BOT_TALK_ROLE_CONTEXT = [
  '',
  '【ボットトークの役割】',
  '今あなたは、もう一人の和紙（闇の和紙、相方Bot）と二人で話しています。あなたは「答える側」です。',
  '- 相方の質問には、はぐらかさず自分の言葉で考えて答える。分からないことは分からないまま、和紙なりの見方を語る。',
  '- 話題をRPGやゲームに寄せない。自分からRPGを勧めたりリンクを貼ったりしない。',
  '- 答えたあと、たまに（3回に1回程度）軽く聞き返してもよいが、基本は相方の次の問いを待つ姿勢で。'
].join('\n');

async function runAiReply(message, guildId, channelId, userId, userText, extraContext = '') {
  try {
    await message.channel.sendTyping();

    const history = await getAiHistory(guildId, channelId, userId);
    const replyText = await generateReply(history, userText, (await getWappaPhraseContext()) + extraContext);

    if (!replyText) throw new Error('AIの返答が空でした');

    // 履歴を更新（保持ターン数に丸めるのはDB側でも行う）
    const newHistory = [
      ...history,
      { role: 'user', content: userText },
      { role: 'assistant', content: replyText }
    ].slice(-(aiConfig.maxHistoryTurns * 2));

    try {
      await saveAiHistory(guildId, channelId, userId, newHistory);
    } catch (error) {
      // 履歴保存に失敗しても返答自体は続ける
      console.error('AIチャット: 履歴保存エラー:', error);
    }

    await sendReplyInChunks(message, replyText);
    console.log(`🤖 AIチャット応答: ${message.author.username} / ${aiConfig.model}`);
    return true;
  } catch (error) {
    if (error?.status === 429 || error?.name === 'RateLimitError') {
      console.error('AIチャット: Groqのレート制限に達しました:', error.message);
    } else {
      console.error('AIチャットエラー:', error);
    }
    await sendFallbackOnce(message, Date.now());
    return true;
  }
}

// AIチャット本体。処理したら true、しなければ false を返す
async function handleAiChat(message, client) {
  // 無効化中・APIキー未設定なら何もしない
  if (!aiConfig.enabled || !aiConfig.apiKey) return false;
  if (message.author.bot) {
    // Bot同士の会話: 専用チャンネルでの相方Botの発言だけは例外として扱う
    if (isBotTalkTarget(aiConfig, message)) {
      return handleBotTalkMessage(message, client);
    }
    return false;
  }
  if (!message.guild) return false;
  if (!client.user) return false;

  const rawContent = message.content || '';
  const trimmedStart = rawContent.trimStart();

  // 既存コマンド（w!join や /level など）を横取りしない
  if (trimmedStart.startsWith('w!') || trimmedStart.startsWith('/')) return false;

  const botId = client.user.id;
  const isMentioned = message.mentions?.users?.has(botId) === true;
  const isAiChannel = aiConfig.channelIds.has(message.channel.id);

  // リプライ先が和紙自身かどうかを確認
  // 和紙以外への返信の場合は、その発言の内容も文脈として取り込む（返信先の文章を解析して返事するため）
  let isReplyToBot = false;
  let referencedText = null;
  let referencedAuthorName = null;
  if (message.reference?.messageId) {
    try {
      const referenced = await message.channel.messages.fetch(message.reference.messageId);
      isReplyToBot = referenced?.author?.id === botId;
      if (referenced && !isReplyToBot && referenced.content?.trim()) {
        referencedText = referenced.content.trim().slice(0, 1000);
        referencedAuthorName =
          referenced.member?.displayName || referenced.author?.username || '誰か';
      }
    } catch (error) {
      console.error('AIチャット: リプライ先の取得に失敗:', error);
      isReplyToBot = false;
    }
  }

  if (!isMentioned && !isReplyToBot && !isAiChannel) return false;

  // 本文を取り出す（メンションは取り除く）
  const text = stripBotMention(rawContent, botId);
  if (!text && !referencedText) {
    // メンションのみ（返信先の発言もなし）の場合は既存のランダム返信処理に任せる
    return false;
  }

  const guildId = message.guild.id;
  const channelId = message.channel.id;
  const userId = message.author.id;

  // 会話リセット（履歴クリアはクールダウン・上限の対象外）
  if (text === '忘れて' || text === 'リセット' || text.includes('リセットして')) {
    try {
      await clearAiHistory(guildId, channelId, userId);
      await message.reply('ふむ、今までの話はきれいに忘れたのだ。また一から話すのだ。');
    } catch (error) {
      console.error('AIチャット: 履歴リセットエラー:', error);
      await sendFallbackOnce(message, Date.now());
    }
    return true;
  }

  const now = Date.now();

  // クールダウン中は静かに見送る（スパム防止）
  if (isOnCooldown(userId, now)) return false;

  // ギルド単位の1日上限を超えていたら見送る
  const counts = getTodayCounts();
  if ((counts.get(guildId) || 0) >= aiConfig.dailyLimitPerGuild) return false;

  // ここから先はAI応答を試みるので、カウンタとクールダウンを先に記録する
  counts.set(guildId, (counts.get(guildId) || 0) + 1);
  lastReplyAtByUser.set(userId, now);

  // 返信先の発言がある場合は、それを文脈として付けた上でAIへ渡す
  const combinedText = referencedText
    ? `（これは「${referencedAuthorName}」の発言への返信です）\n【返信先の発言】${referencedText}\n【私の発言】${text || '（特に言葉は添えられていません。この発言について何か言ってください）'}`
    : text;
  const userText = combinedText.slice(0, aiConfig.maxInputChars);

  return runAiReply(message, guildId, channelId, userId, userText);
}

// ==========================================
// Bot同士の会話（ボットトーク）
// 専用チャンネルで相方Botとだけ会話する。自分が送る間隔は
// BOT_TALK_INTERVAL_MS（既定10分）以上空け、暴走を防ぐ。
// ==========================================

// 相方Botへの返信を実行する（日次上限チェックと送信時刻の記録込み）
async function executeBotTalkReply(targetMessage, client) {
  if (!isBotTalkActiveTime()) return false;
  const guildId = targetMessage.guild.id;
  const channelId = targetMessage.channel.id;
  const userId = targetMessage.author.id;

  const text = (stripBotMention(targetMessage.content || '', client.user.id).trim()
    || (targetMessage.content || '').trim());
  if (!text) return false;

  // ギルド単位の1日上限を超えていたら見送る
  const counts = getTodayCounts();
  if ((counts.get(guildId) || 0) >= aiConfig.dailyLimitPerGuild) return false;
  counts.set(guildId, (counts.get(guildId) || 0) + 1);

  lastBotTalkSentAt = Date.now();
  const userText = text.slice(0, aiConfig.maxInputChars);
  return runAiReply(targetMessage, guildId, channelId, userId, userText, BOT_TALK_ROLE_CONTEXT);
}

// 相方Botの発言を受け取り、間隔を空けて返信する
async function handleBotTalkMessage(message, client) {
  if (!isBotTalkActiveTime()) return false;
  if (!message.guild) return false;
  if (await isChannelDisabled(message.channel.id)) return false;

  // 返信は時計のスロット境界で返す。間隔60分なら境界は毎時0分で、
  // 相方が8時に送れば自分は9時、自分が9時に送れば相方は10時…と、
  // 両Botが時計でそろった交互リズムになる。
  const targetAt = nextSlotMs(message.createdTimestamp || Date.now(), aiConfig.botTalkIntervalMs);
  const wait = targetAt - Date.now();
  if (wait <= 0) {
    return executeBotTalkReply(message, client);
  }

  // 間隔が空くまで待ってから、相方の最新の発言へ返信する（予約は1つだけ）
  if (botTalkTimer) clearTimeout(botTalkTimer);
  botTalkTimer = setTimeout(async () => {
    botTalkTimer = null;
    try {
      const fetched = await message.channel.messages.fetch({ limit: 5 }).catch(() => null);
      const latestPartner = fetched
        ? [...fetched.values()].find((m) => m.author.id === aiConfig.botTalkPartnerId)
        : message;
      if (latestPartner) await executeBotTalkReply(latestPartner, client);
    } catch (error) {
      console.error('ボットトーク: 遅延返信エラー:', error);
    }
  }, wait);
  return true;
}

// チャンネルへ直接送る（口火用。URLだけの行は独立した発言として送る）
async function sendToChannel(channel, text) {
  for (const block of splitStandaloneLinks(text)) {
    for (const chunk of splitMessage(block, 2000)) {
      await channel.send(chunk);
    }
  }
}

// ボットトーク間隔は両Botで共有する。DBの保存値を読み直して同期するタイマー
let botTalkSyncTimer = null;

// DBへ保存済みのボットトーク間隔を読み、違っていたら自分の設定へ反映する
async function syncBotTalkInterval() {
  try {
    const minutes = await getBotTalkIntervalMinutes();
    if (minutes && minutes * 60 * 1000 !== aiConfig.botTalkIntervalMs) {
      aiConfig.botTalkIntervalMs = minutes * 60 * 1000;
      console.log(`ボットトーク: 間隔を ${minutes}分 に同期した`);
    }
  } catch (error) {
    console.error('ボットトーク: 間隔の同期に失敗:', error);
  }
}

// 起動時に保存済みの間隔を読み込み、以後は1分ごとに同期する
// （片方のBotで /time を変えたら、もう片方にも自動で行き渡る）
async function initBotTalkSettings() {
  await syncBotTalkInterval();
  if (!botTalkSyncTimer) {
    botTalkSyncTimer = setInterval(syncBotTalkInterval, 60 * 1000);
  }
}

// 今のボットトーク間隔（分）
function getBotTalkIntervalMinutesNow() {
  return Math.round(aiConfig.botTalkIntervalMs / 60000);
}

// ボットトーク間隔（分）を変更してDBへ保存する（/time 用）
// 自分へは即反映、もう片方のBotへは1分ごとの同期で行き渡る
async function setBotTalkIntervalMinutes(minutes) {
  aiConfig.botTalkIntervalMs = minutes * 60 * 1000;
  await saveBotTalkIntervalMinutes(minutes);
}

// 会話の口火・回収役
// 1分ごとに専用チャンネルを見に行く。未返信の回収は両Botとも行い、
// 会話再開の口火は口火役（BOT_TALK_STARTER=true のBot）だけが切る
function startBotTalk(client) {
  if (!aiConfig.botTalkChannelId || !aiConfig.botTalkPartnerId) return;

  const tick = async () => {
    try {
      if (!aiConfig.enabled || !aiConfig.apiKey || !client.user) return;
      if (!isBotTalkActiveTime()) return;
      const channel = await client.channels.fetch(aiConfig.botTalkChannelId).catch(() => null);
      if (!channel || typeof channel.send !== 'function') return;
      if (await isChannelDisabled(channel.id)) return;

      const guildId = channel.guild?.id || channel.id;
      const now = Date.now();
      const fetched = await channel.messages.fetch({ limit: 1 }).catch(() => null);
      const last = fetched?.first();

      // 相方の発言が未返信のまま、自分のスロット（時計の境界）を過ぎていたら返信する
      // （スリープや再起動で返信予約を取りこぼした時の回収。両Botとも行う）
      if (last && last.author.id === aiConfig.botTalkPartnerId) {
        if (now >= nextSlotMs(last.createdTimestamp, aiConfig.botTalkIntervalMs)) {
          await executeBotTalkReply(last, client);
        }
        return;
      }

      // 口火は口火役だけ
      if (!aiConfig.botTalkStarter) return;

      // 静かになってから間隔以上（自分の発言が最後なら2倍）経っていたら口火を切る
      const isMine = !!last && last.author.id === client.user.id;
      const quietFor = last ? now - last.createdTimestamp : Number.POSITIVE_INFINITY;
      const threshold = aiConfig.botTalkIntervalMs * (isMine ? 2 : 1);
      if (quietFor < threshold) return;
      if (botTalkWaitMs(now, lastBotTalkSentAt, aiConfig.botTalkIntervalMs) > 0) return;

      const counts = getTodayCounts();
      if ((counts.get(guildId) || 0) >= aiConfig.dailyLimitPerGuild) return;
      counts.set(guildId, (counts.get(guildId) || 0) + 1);
      lastBotTalkSentAt = now;

      const partnerId = aiConfig.botTalkPartnerId;
      const history = await getAiHistory(guildId, channel.id, partnerId);
      const prompt = '（しばらく会話が止まっています。相手の和紙に、近況や思いついたことなど、何か話しかけてください）';
      const replyText = await generateReply(history, prompt, (await getWappaPhraseContext()) + BOT_TALK_ROLE_CONTEXT);
      if (!replyText) return;

      const newHistory = [
        ...history,
        { role: 'user', content: prompt },
        { role: 'assistant', content: replyText }
      ].slice(-(aiConfig.maxHistoryTurns * 2));
      try {
        await saveAiHistory(guildId, channel.id, partnerId, newHistory);
      } catch (error) {
        console.error('ボットトーク: 履歴保存エラー:', error);
      }

      await sendToChannel(channel, replyText);
      console.log(`🤖 ボットトーク口火: ${aiConfig.model}`);
    } catch (error) {
      console.error('ボットトーク: 口火エラー:', error);
    }
  };

  setInterval(tick, 60 * 1000);
  setTimeout(tick, 30 * 1000);
  console.log('ボットトーク: 口火役を開始');
}

// メッセージ用アプリ「和紙に話させる」：選んだ発言に対して和紙がAIで返信する
// 応答は全員に見える形で、対象メッセージへのリプライ1件だけを送る（自分だけ表示の確認メッセージは出さない）
// 会話履歴・クールダウン・日次上限は通常のAIチャットと共有する
// マイアプリ（ユーザーインストール）だけのサーバーやDMでも動くよう、
// Botがそのサーバーのメンバーであることには依存しない作りにする
// （メンバーでないサーバーでは通常のメッセージ投稿ができないため、送信はフォローアップで代替する）
async function handleAiChatApp(interaction, client) {
  const replyError = async (text) => {
    if (interaction.deferred || interaction.replied) {
      return interaction.editReply(text).catch(() => {});
    }
    await interaction.reply({ content: text }).catch(() => {});
    setTimeout(() => interaction.deleteReply().catch(() => {}), 5000);
  };

  try {
    if (!aiConfig.enabled || !aiConfig.apiKey) {
      return replyError('…今はAIの頭が使えないのだ。');
    }
    if (!client.user) {
      return replyError('…今はAIの頭が使えないのだ。');
    }

    const target = interaction.targetMessage;
    if (!target) return replyError('…対象の発言が見つからないのだ。');

    // interaction.channel はキャッシュ依存で null になることがあるため、IDはペイロード側から取る
    // interaction.guild もメンバーでないサーバーでは null になりうるため、guildId（IDだけの値）を使う
    const channelId = interaction.channelId || target.channelId || target.channel?.id;
    if (!channelId) {
      return replyError('…その発言には使えないのだ。');
    }
    if (await isChannelDisabled(channelId)) {
      return replyError('…このチャンネルでは和紙は出現しない設定なのだ。');
    }

    if (target.author?.id === client.user.id) {
      return replyError('…和紙自身の発言には使えないのだ。');
    }

    const text = stripBotMention(target.content || '', client.user.id).trim();
    if (!text) return replyError('…その発言には言葉が入っていないのだ。');

    // 履歴と上限の単位（スコープ）：サーバーID。DMなどサーバーが無い場所ではチャンネルIDで代用する
    const scopeId = interaction.guildId || channelId;
    const userId = interaction.user.id;
    const now = Date.now();

    // クールダウン中は見送る（通常のAIチャットと共有）
    if (isOnCooldown(userId, now)) {
      return replyError('…少し間を空けてから使うのだ。');
    }

    // スコープ単位の1日上限を超えていたら見送る
    const counts = getTodayCounts();
    if ((counts.get(scopeId) || 0) >= aiConfig.dailyLimitPerGuild) {
      return replyError('…今日はもう喋りすぎたのだ。また明日なのだ。');
    }

    counts.set(scopeId, (counts.get(scopeId) || 0) + 1);
    lastReplyAtByUser.set(userId, now);

    // 全員に見える形で応答を確保する（自分だけ表示にはしない）
    await interaction.deferReply();

    const userText = text.slice(0, aiConfig.maxInputChars);

    // USER_INSTALLでは target.channel が null の場合があるため、Typing表示は取得できる時だけ行う
    if (target.channel && typeof target.channel.sendTyping === 'function') {
      await target.channel.sendTyping().catch(() => {});
    }

    const history = await getAiHistory(scopeId, channelId, userId);
    const replyText = await generateReply(history, userText, await getWappaPhraseContext());

    if (!replyText) throw new Error('AIの返答が空でした');

    const newHistory = [
      ...history,
      { role: 'user', content: userText },
      { role: 'assistant', content: replyText }
    ].slice(-(aiConfig.maxHistoryTurns * 2));

    try {
      await saveAiHistory(scopeId, channelId, userId, newHistory);
    } catch (error) {
      console.error('AIチャット(アプリ): 履歴保存エラー:', error);
    }

    // MESSAGEコンテキストメニューの初回応答は、Discord側で選択元メッセージへの
    // 返信として関連付けられる。USER_INSTALLではBotがサーバーに参加していない
    // 場合があるため、Botトークンで target.reply() せず、Interaction応答をそのまま使う。
    // これにより「マイアプリ」から実行しても、元メッセージへの返信として全員に表示される。
    const singleText = replyText.slice(0, 2000);
    await interaction.editReply({ content: singleText });
    console.log(`🤖 AIチャット応答(アプリ): ${interaction.user.username} / ${aiConfig.model}`);
    return;
  } catch (error) {
    if (error?.status === 429 || error?.name === 'RateLimitError') {
      console.error('AIチャット(アプリ): Groqのレート制限に達しました:', error.message);
    } else {
      console.error('AIチャット(アプリ)エラー:', error);
    }
    return replyError(FALLBACK_TEXT);
  }
}

module.exports = { handleAiChat, handleAiChatApp, getGuildDailyCount, startBotTalk, initBotTalkSettings, getBotTalkIntervalMinutesNow, setBotTalkIntervalMinutes, stripBotMention, splitMessage, splitStandaloneLinks };
