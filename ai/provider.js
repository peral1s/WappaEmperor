// ==========================================
// AIプロバイダ（Groq API 呼び出し）
// ==========================================
// Groq は OpenAI 互換の Chat Completions API を提供している。
// 新しい npm 依存は増やさず、Node 標準の https だけで呼ぶ。

const https = require('https');
const aiConfig = require('../config/ai');
const { SYSTEM_PROMPT } = require('./persona');

const GROQ_HOST = 'api.groq.com';
const GROQ_PATH = '/openai/v1/chat/completions';
const TIMEOUT_MS = 15000;

// レート制限（HTTP 429）かどうかを呼び出し側で判別できるようにするエラー
class RateLimitError extends Error {
  constructor(message, retryAfterMs = null) {
    super(message);
    this.name = 'RateLimitError';
    this.status = 429;
    this.retryAfterMs = retryAfterMs;
  }
}

// 429のとき待って再試行する回数と待ち時間（TPM=1分あたり上限の回復を待つ）
const RATE_LIMIT_RETRIES = 2;
const RATE_LIMIT_WAIT_MS = [15000, 30000];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 直近のGroq応答ヘッダーに含まれていたレート制限情報（/capa の残量表示用）
let lastRateLimit = null;
// 日次の利用集計（Bot側で数えた応答回数とトークン合計）
let dailyUsage = { date: null, requests: 0, totalTokens: 0 };

function captureRateLimitHeaders(headers) {
  if (!headers) return;
  const parse = (value) => {
    const n = Number.parseInt(value, 10);
    return Number.isNaN(n) ? null : n;
  };
  // Groqのヘッダーの意味（公式ドキュメント）:
  //  requests系 = 1日あたり（RPD）、tokens系 = 1分あたり（TPM）。日次のトークン上限（TPD）は通常ヘッダーに無い
  const limitRequests = parse(headers['x-ratelimit-limit-requests']);
  const remainingRequests = parse(headers['x-ratelimit-remaining-requests']);
  const limitTokens = parse(headers['x-ratelimit-limit-tokens']);
  const remainingTokens = parse(headers['x-ratelimit-remaining-tokens']);
  // 一部の応答に含まれる日次トークンのヘッダー（あれば拾う）
  const limitTokensDay = parse(headers['x-ratelimit-limit-tokens-day']);
  const remainingTokensDay = parse(headers['x-ratelimit-remaining-tokens-day']);
  if (limitRequests === null && limitTokens === null) return;
  lastRateLimit = {
    limitRequests,
    remainingRequests,
    limitTokens,
    remainingTokens,
    limitTokensDay,
    remainingTokensDay,
    resetRequests: headers['x-ratelimit-reset-requests'] || null,
    resetTokens: headers['x-ratelimit-reset-tokens'] || null,
    at: new Date()
  };
}

function recordUsage(usage) {
  const today = new Date().toISOString().slice(0, 10);
  if (dailyUsage.date !== today) {
    dailyUsage = { date: today, requests: 0, totalTokens: 0 };
  }
  dailyUsage.requests += 1;
  dailyUsage.totalTokens += usage?.total_tokens || 0;
}

// /capa 用：直近のレート制限情報と今日の利用集計を返す
// dailyTokenLimit は1日あたりのトークン上限（TPD）の目安。Groq無料枠の公表値で、
// ヘッダーからは取得できないためモデルごとに既知の値だけを返す
function getUsageSnapshot() {
  const today = new Date().toISOString().slice(0, 10);
  const usage = dailyUsage.date === today
    ? dailyUsage
    : { date: today, requests: 0, totalTokens: 0 };
  const dailyTokenLimit = aiConfig.model.startsWith('openai/gpt-oss') ? 200000 : null;
  return { lastRateLimit, dailyUsage: { ...usage }, dailyTokenLimit };
}

// Groq API にリクエストを送り、応答テキスト（JSON文字列）を返す
function postToGroq(requestBody) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(requestBody);

    const request = https.request(
      {
        hostname: GROQ_HOST,
        path: GROQ_PATH,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          Authorization: `Bearer ${aiConfig.apiKey}`
        },
        timeout: TIMEOUT_MS
      },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          captureRateLimitHeaders(response.headers);
          const body = Buffer.concat(chunks).toString('utf8');

          if (response.statusCode === 429) {
            const retryAfterSec = Number.parseFloat(response.headers['retry-after']);
            const retryAfterMs = Number.isNaN(retryAfterSec)
              ? null
              : Math.ceil(retryAfterSec * 1000);
            reject(
              new RateLimitError('Groq API のレート制限（429）に達しました', retryAfterMs)
            );
            return;
          }

          if (response.statusCode < 200 || response.statusCode >= 300) {
            reject(
              new Error(`Groq API エラー: HTTP ${response.statusCode} / ${body.slice(0, 200)}`)
            );
            return;
          }

          resolve(body);
        });
      }
    );

    request.on('timeout', () => {
      request.destroy(new Error(`Groq API が ${TIMEOUT_MS}ms 以内に応答しませんでした`));
    });
    request.on('error', reject);

    request.write(payload);
    request.end();
  });
}

// 会話履歴と新しい発言を渡して、和紙の返答テキストを生成する
// history: [{ role: 'user' | 'assistant', content: string }, ...]（古い順）
// extraSystemContext: システムプロンプトへ追加で差し込む文脈（例：/wappaの語彙リスト）
async function generateReply(history, userText, extraSystemContext = '') {
  const systemContent = extraSystemContext
    ? `${SYSTEM_PROMPT}\n${extraSystemContext}`
    : SYSTEM_PROMPT;

  const messages = [
    { role: 'system', content: systemContent },
    ...(Array.isArray(history) ? history : []),
    { role: 'user', content: userText }
  ];

  const requestBody = {
    model: aiConfig.model,
    messages,
    temperature: 0.8,
    // gpt-oss は推論トークンも max_tokens を消費するため、余裕を持たせる
    max_tokens: 1024
  };

  // gpt-oss 系は推論モデル。雑談用途では推論を浅くして応答を速く・安定させる
  // （他モデルにこのパラメータを渡すとエラーになるため、対象モデルだけに付ける）
  if (aiConfig.model.startsWith('openai/gpt-oss')) {
    requestBody.reasoning_effort = 'low';
  }

  // 429（TPM上限）は少し待てば回復することが多いので、予備文に落とす前に再試行する
  let body;
  for (let attempt = 0; ; attempt += 1) {
    try {
      body = await postToGroq(requestBody);
      break;
    } catch (error) {
      if (!(error instanceof RateLimitError) || attempt >= RATE_LIMIT_RETRIES) {
        throw error;
      }
      // retry-after が長い場合は日次上限（TPD）なので、待っても回復しない。再試行しない
      if (error.retryAfterMs && error.retryAfterMs > 90000) {
        console.log(
          `AIチャット: Groq 429（retry-after ${Math.round(error.retryAfterMs / 1000)}秒）のため再試行しません`
        );
        throw error;
      }
      const waitMs = Math.min(
        Math.max(error.retryAfterMs || 0, RATE_LIMIT_WAIT_MS[attempt]),
        60000
      );
      console.log(
        `AIチャット: Groq 429（retry-after ${error.retryAfterMs ? Math.round(error.retryAfterMs / 1000) : '?'}秒）のため${Math.round(waitMs / 1000)}秒待って再試行します`
      );
      await sleep(waitMs);
    }
  }

  const data = JSON.parse(body);
  recordUsage(data?.usage);
  const reply = data?.choices?.[0]?.message?.content;

  if (!reply || typeof reply !== 'string') {
    throw new Error('Groq API の応答に返答テキストが含まれていませんでした');
  }

  return reply.trim();
}


// ---- 予備プロバイダ（Gemini）----
// Groqが上限（429）で使えない時だけ切り替える。GEMINI_API_KEY 未設定なら無効。
const GEMINI_HOST = 'generativelanguage.googleapis.com';

function postToGemini(systemContent, history, userText) {
  return new Promise((resolve, reject) => {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) { reject(new Error('GEMINI_API_KEY 未設定')); return; }
    const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
    const contents = [
      ...(Array.isArray(history) ? history : []).map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: String(m.content || '') }]
      })),
      { role: 'user', parts: [{ text: userText }] }
    ];
    const payload = JSON.stringify({
      systemInstruction: { parts: [{ text: systemContent }] },
      contents,
      generationConfig: { temperature: 0.8, maxOutputTokens: 1024 }
    });
    const request = https.request(
      {
        hostname: GEMINI_HOST,
        path: `/v1beta/models/${model}:generateContent`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'x-goog-api-key': apiKey
        },
        timeout: TIMEOUT_MS
      },
      (response) => {
        const chunks = [];
        response.on('data', (c) => chunks.push(c));
        response.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          if (response.statusCode < 200 || response.statusCode >= 300) {
            reject(new Error(`Gemini API エラー: HTTP ${response.statusCode}`));
            return;
          }
          try {
            const data = JSON.parse(body);
            const text = data?.candidates?.[0]?.content?.parts
              ?.map((p) => p.text || '').join('').trim();
            if (!text) { reject(new Error('Gemini API の応答が空でした')); return; }
            resolve(text);
          } catch (e) { reject(e); }
        });
      }
    );
    request.on('timeout', () => request.destroy(new Error('Gemini API タイムアウト')));
    request.on('error', reject);
    request.write(payload);
    request.end();
  });
}

async function generateReplyWithFallback(history, userText, extraSystemContext = '') {
  try {
    return await generateReply(history, userText, extraSystemContext);
  } catch (error) {
    if (!(error instanceof RateLimitError)) throw error;
    const systemContent = extraSystemContext
      ? `${SYSTEM_PROMPT}\n${extraSystemContext}` : SYSTEM_PROMPT;
    try {
      const reply = await postToGemini(systemContent, history, userText);
      console.log('AIチャット: Groq上限のためGeminiへ切り替えました');
      return reply;
    } catch (fallbackError) {
      console.error('AIチャット: Gemini切り替えも失敗:', fallbackError.message);
      throw error;
    }
  }
}

module.exports = { generateReply: generateReplyWithFallback, RateLimitError, getUsageSnapshot };
