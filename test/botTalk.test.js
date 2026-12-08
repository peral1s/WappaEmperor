// ==========================================
// ボットトーク判定ヘルパーのオフラインテスト
// ネットワーク・Discordログイン・DB接続は一切使わない。
// 実行: node test/botTalk.test.js
// ==========================================

const assert = require('node:assert');
const { isBotTalkTarget, botTalkWaitMs } = require('../ai/botTalk');

const CONFIG = { botTalkChannelId: 'chan-1', botTalkPartnerId: 'partner-1' };
const msg = (authorId, isBot, channelId) => ({
  author: { id: authorId, bot: isBot },
  channel: { id: channelId }
});

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

check('相方Botの専用チャンネル発言は対象', () => {
  assert.strictEqual(isBotTalkTarget(CONFIG, msg('partner-1', true, 'chan-1')), true);
});

check('相方でも人間（bot=false）は対象外', () => {
  assert.strictEqual(isBotTalkTarget(CONFIG, msg('partner-1', false, 'chan-1')), false);
});

check('別のBotは対象外', () => {
  assert.strictEqual(isBotTalkTarget(CONFIG, msg('other-bot', true, 'chan-1')), false);
});

check('別のチャンネルは対象外', () => {
  assert.strictEqual(isBotTalkTarget(CONFIG, msg('partner-1', true, 'chan-2')), false);
});

check('未設定（空文字）なら常に対象外', () => {
  const empty = { botTalkChannelId: '', botTalkPartnerId: '' };
  assert.strictEqual(isBotTalkTarget(empty, msg('partner-1', true, 'chan-1')), false);
});

check('未送信なら待ち時間0', () => {
  assert.strictEqual(botTalkWaitMs(100000, 0, 600000), 0);
});

check('間隔を過ぎていれば待ち時間0', () => {
  assert.strictEqual(botTalkWaitMs(700000, 100000, 600000), 0);
});

check('間隔内なら残り時間を返す', () => {
  assert.strictEqual(botTalkWaitMs(400000, 100000, 600000), 300000);
});

console.log(`\n全 ${passed} 件のテストに合格しました`);
