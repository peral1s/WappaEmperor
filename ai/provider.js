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
  constructor(message) {
    super(message);
    this.name = 'RateLimitError';
    this.status = 429;
  }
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
          const body = Buffer.concat(chunks).toString('utf8');

          if (response.statusCode === 429) {
            reject(new RateLimitError('Groq API のレート制限（429）に達しました'));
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

  const body = await postToGroq(requestBody);

  const data = JSON.parse(body);
  const reply = data?.choices?.[0]?.message?.content;

  if (!reply || typeof reply !== 'string') {
    throw new Error('Groq API の応答に返答テキストが含まれていませんでした');
  }

  return reply.trim();
}

module.exports = { generateReply, RateLimitError };
