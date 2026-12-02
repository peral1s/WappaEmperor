// ==========================================
// AIチャット用テキスト補助関数
// ==========================================
// 依存のない純粋関数だけをここに置く。
// （DBやDiscordに触らないので、単体テストでそのまま検証できる）

// Botへのメンションを取り除いて本文だけを返す
function stripBotMention(content, botId) {
  if (!content) return '';
  const mentionPattern = new RegExp(`<@!?${botId}>`, 'g');
  return content.replace(mentionPattern, '').trim();
}

// Discordの2,000字制限に合わせて文章を分割する
// できるだけ改行・文末で切り、無ければ制限文字数で強制的に切る
function splitMessage(text, limit = 2000) {
  const chunks = [];
  let rest = String(text || '');

  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    let cut = Math.max(window.lastIndexOf('\n'), window.lastIndexOf('。'));
    if (cut < limit * 0.5) cut = limit;
    else cut += 1;

    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }

  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

// URLだけの行を独立したブロックとして切り出す
// （RPGリンクなどを「次の発言として単独で送る」ために使う）
function splitStandaloneLinks(text) {
  const lines = String(text || '').split('\n');
  const blocks = [];
  let buffer = [];

  const flush = () => {
    const joined = buffer.join('\n').trim();
    if (joined) blocks.push(joined);
    buffer = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^https?:\/\/\S+$/.test(trimmed)) {
      flush();
      blocks.push(trimmed);
    } else {
      buffer.push(line);
    }
  }
  flush();

  return blocks;
}

module.exports = { stripBotMention, splitMessage, splitStandaloneLinks };
