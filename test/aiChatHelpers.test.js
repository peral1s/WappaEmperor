// ==========================================
// AIチャット補助関数のオフラインテスト
// ネットワーク・Discordログイン・DB接続は一切使わない。
// 実行: node test/aiChatHelpers.test.js
// ==========================================

const assert = require('node:assert');
// 補助関数は依存のない ai/textUtils.js から読む
// （handlers/aiChatHandler.js 経由だと DB ドライバ等の依存が必要になるため）
const { stripBotMention, splitMessage, splitStandaloneLinks } = require('../ai/textUtils');

const BOT_ID = '123456789012345678';

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log(`✅ ${name}`);
}

// ---------- stripBotMention ----------
check('通常のメンション <@id> を取り除く', () => {
  assert.strictEqual(stripBotMention(`<@${BOT_ID}> こんにちは`, BOT_ID), 'こんにちは');
});

check('ニックネーム形式メンション <@!id> を取り除く', () => {
  assert.strictEqual(stripBotMention(`<@!${BOT_ID}> 元気？`, BOT_ID), '元気？');
});

check('メンションのみの場合は空文字になる', () => {
  assert.strictEqual(stripBotMention(`<@${BOT_ID}>`, BOT_ID), '');
  assert.strictEqual(stripBotMention(`<@${BOT_ID}>  `, BOT_ID), '');
});

check('文中のメンションも取り除く', () => {
  assert.strictEqual(stripBotMention(`ねえ <@${BOT_ID}> 聞いて`, BOT_ID), 'ねえ  聞いて');
});

check('複数回出てくるメンションを全部取り除く', () => {
  assert.strictEqual(
    stripBotMention(`<@${BOT_ID}> あ <@${BOT_ID}> い`, BOT_ID),
    'あ  い'
  );
});

check('他のユーザーへのメンションは残す', () => {
  assert.strictEqual(
    stripBotMention(`<@999999999999999999> と <@${BOT_ID}> の話`, BOT_ID),
    '<@999999999999999999> と  の話'
  );
});

check('メンションが無い文章はそのまま返す', () => {
  assert.strictEqual(stripBotMention('普通の文章なのだ', BOT_ID), '普通の文章なのだ');
});

check('空文字・null・undefined は空文字になる', () => {
  assert.strictEqual(stripBotMention('', BOT_ID), '');
  assert.strictEqual(stripBotMention(null, BOT_ID), '');
  assert.strictEqual(stripBotMention(undefined, BOT_ID), '');
});

// ---------- splitMessage ----------
check('短い文章は分割しない', () => {
  assert.deepStrictEqual(splitMessage('短いのだ', 2000), ['短いのだ']);
});

check('ちょうど制限文字数なら分割しない', () => {
  const text = 'あ'.repeat(2000);
  assert.deepStrictEqual(splitMessage(text, 2000), [text]);
});

check('制限を超える文章は全チャンクが制限以下になる', () => {
  const text = 'あ'.repeat(4500);
  const chunks = splitMessage(text, 2000);
  assert.strictEqual(chunks.length, 3);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 2000, `チャンクが長すぎる: ${chunk.length}`);
  }
  assert.strictEqual(chunks.join(''), text);
});

check('文末（。）の近くで優先的に切る', () => {
  const sentence = 'これはテストの文なのだ。';
  const text = sentence.repeat(200); // 2400字
  const chunks = splitMessage(text, 2000);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks[0].endsWith('。'), '最初のチャンクが文末で終わっていない');
  assert.strictEqual(chunks.join(''), text);
});

check('改行の近くで優先的に切る', () => {
  const line = 'あ'.repeat(90) + '\n';
  const text = line.repeat(30); // 2730字
  const chunks = splitMessage(text, 2000);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 2000);
  }
});

check('空文字は空配列になる', () => {
  assert.deepStrictEqual(splitMessage('', 2000), []);
  assert.deepStrictEqual(splitMessage(null, 2000), []);
});

check('カスタム制限でも正しく分割できる', () => {
  const chunks = splitMessage('あ'.repeat(25), 10);
  assert.strictEqual(chunks.length, 3);
  assert.strictEqual(chunks.join(''), 'あ'.repeat(25));
});

// ---------- splitStandaloneLinks ----------
check('URLだけの行を独立ブロックに切り出す', () => {
  const text = 'あ〜せや、ところで貴方、RPGとかお好き？()\nhttps://plicy.net/GamePlay/180908';
  assert.deepStrictEqual(splitStandaloneLinks(text), [
    'あ〜せや、ところで貴方、RPGとかお好き？()',
    'https://plicy.net/GamePlay/180908'
  ]);
});

check('URLを含まない文章は1ブロックのまま', () => {
  assert.deepStrictEqual(splitStandaloneLinks('普通の文章なのだ\n次の行ぞい'), [
    '普通の文章なのだ\n次の行ぞい'
  ]);
});

check('文中のURLは切り出さない', () => {
  const text = 'この https://example.com は文中ぞい';
  assert.deepStrictEqual(splitStandaloneLinks(text), [text]);
});

console.log(`\n全 ${passed} 件のテストに合格しました`);
