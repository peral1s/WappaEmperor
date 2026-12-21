const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const replyData = require('../data/replies');

const {
  getAllStats,
  addDisabledChannel,
  isChannelDisabled,
  removeDisabledChannel,
  addCustomReply,
  removeCustomReply,
  getCustomReplies,
  setMusicStatusName,
  getMusicStatusSong,
  getLatestMusicStatusSong,
  setMusicStatusTargetChannel,
  getMusicStatusTargetChannel,
  removeCustomReplyForUndo,
  createReplyUndoAction,
  undoReplyAction,
  getImageForwardConfig,
  saveImageForwardConfig,
  deleteImageForwardConfig
} = require('../db/database');

const { handleAiChatApp, getGuildDailyCount, getBotTalkIntervalMinutesNow, setBotTalkIntervalMinutes } = require('./aiChatHandler');
const { getUsageSnapshot } = require('../ai/provider');
const handleHarvest = require('./harvestHandler');
const handleTarot = require('../data/tarot');
const { createFortune } = require('../data/fortuneGenerator');
const { handleHoroscope } = require('../data/horoscope');
const { startPoker, handlePokerInteraction } = require('./pokerHandler');
const { showLevel } = require('./levelHandler');
const { handleGifApp, handleGifCommand } = require('./gifHandler');

// 返信カテゴリーと元データの対応
const replyCategories = {
  all: 'replies',
  tomato: 'tomatoReplies',
  ao: 'aoReplies',
  wappa: 'adaReplies',
  mgm: 'megamiReplies',
  cpc: 'helloReplies',
  gal_tomato: 'gyarutomatoReplies'
};

// DBの追加文章と元の返信文章を合体させる
async function getReplyList(category) {
  const originalReplies = replyData[category] || [];
  const customReplies = await getCustomReplies(category);

  return [...originalReplies, ...customReplies];
}

// ランダム返信を取得
async function getRandomReply(category) {
  const replies = await getReplyList(category);

  if (replies.length === 0) {
    return '…まだ記憶がないのだ';
  }

  return replies[Math.floor(Math.random() * replies.length)];
}

async function handleReplyButtons(interaction) {
  const [action, token, ownerId] = interaction.customId.split(':');

  if (action === 'reply_delete') {
    if (interaction.user.id !== token) {
      return interaction.reply({ content: 'この操作を実行した本人だけが使えるのだ。', ephemeral: true });
    }
    await interaction.deferUpdate();
    return interaction.message.delete().catch(() => {});
  }

  if (action === 'reply_undo') {
    if (interaction.user.id !== ownerId) {
      return interaction.reply({ content: 'この操作を実行した本人だけが使えるのだ。', ephemeral: true });
    }

    const result = await undoReplyAction(token, ownerId);
    if (!result) {
      return interaction.reply({ content: '…この操作は既に取り消されたか、有効期限が切れているのだ。', ephemeral: true });
    }

    const deleteRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`reply_delete:${ownerId}`)
        .setLabel('このメッセージを削除')
        .setEmoji('🗑️')
        .setStyle(ButtonStyle.Secondary)
    );

    return interaction.update({
      content: result === 'add'
        ? '↩️ 追加した記憶を取り消したのだ。'
        : '↩️ 削除した記憶を復元したのだ。',
      components: [deleteRow]
    });
  }
}

function createReplyActionRow(token, userId) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`reply_undo:${token}:${userId}`)
      .setLabel('操作を取り消す')
      .setEmoji('↩️')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`reply_delete:${userId}`)
      .setLabel('このメッセージを削除')
      .setEmoji('🗑️')
      .setStyle(ButtonStyle.Secondary)
  );
}

async function handleInteraction(interaction, client) {
  if ((interaction.isButton() || interaction.isStringSelectMenu()) && interaction.customId.startsWith('poker_')) return handlePokerInteraction(interaction);
  if (interaction.isButton()) return handleReplyButtons(interaction);
  // /rem... の入力候補をMongoDBから取得
  if (interaction.isAutocomplete()) {
    const autocompleteCategories = {
      remall: 'replies',
      remwappa: 'adaReplies',
      remtomato: 'tomatoReplies',
      remao: 'aoReplies',
      remcpc: 'helloReplies',
      remmgm: 'megamiReplies',
      remgal_tomato: 'gyarutomatoReplies',
      remfugen: 'fugenReplies'
    };

    const category = autocompleteCategories[interaction.commandName];
    if (!category) return interaction.respond([]);

    const allowedUsers = ['768022305279574067'];
    if (!allowedUsers.includes(interaction.user.id)) {
      return interaction.respond([]);
    }

    const focused = interaction.options.getFocused();
    const customReplies = await getCustomReplies(category);
    const normalized = focused.toLocaleLowerCase();
    const choices = [...new Set(customReplies)]
      .filter(word => word.toLocaleLowerCase().includes(normalized))
      .filter(word => word.length <= 100)
      .slice(0, 25)
      .map(word => ({ name: word, value: word }));

    return interaction.respond(choices);
  }

  if (!interaction.isCommand()) return;

  const { commandName } = interaction;

  // 💬 メッセージ用アプリ「和紙に話させる」：選んだ発言に和紙がAIで返信する
  if (interaction.isMessageContextMenuCommand()) {
    if (commandName === '和紙に話させる') {
      return handleAiChatApp(interaction, client);
    }
    if (commandName === 'gif') {
      return handleGifApp(interaction);
    }
    return;
  }

  // /clear：自分の発言を指定件数だけ消す
  if (commandName === 'clear') {
    const count = interaction.options.getInteger('count', true);
    await interaction.deferReply({ ephemeral: true });
    try {
      const channel = interaction.channel;
      if (!channel || !channel.messages) {
        return interaction.editReply('…この場所では発言を消せないのだ。');
      }
      const targets = [];
      let before;
      let scanned = 0;
      while (targets.length < count && scanned < 1000) {
        const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
        if (batch.size === 0) break;
        scanned += batch.size;
        for (const msg of batch.values()) {
          if (msg.author.id === interaction.user.id && msg.deletable) {
            targets.push(msg);
            if (targets.length >= count) break;
          }
        }
        before = batch.last().id;
        if (batch.size < 100) break;
      }
      let deleted = 0;
      for (const msg of targets) {
        try { await msg.delete(); deleted++; } catch {}
      }
      return interaction.editReply(`…自分の発言を **${deleted}件** 消したのだ。`);
    } catch (error) {
      console.error('/clear エラー:', error);
      return interaction.editReply('…消せなかったのだ。和紙に「メッセージの管理」権限があるか確認するのだ。');
    }
  }

  // /gif：添付画像をGIF化
  if (commandName === 'gif') {
    return handleGifCommand(interaction);
  }

  // /time: ボットトークの返信間隔（分）を見る・変える
  if (commandName === 'time') {
    const minutes = interaction.options.getInteger('minutes');

    if (minutes === null) {
      return interaction.reply({
        content: `…今のボットトークの間隔は **${getBotTalkIntervalMinutesNow()}分** なのだ。変える時は /time minutes:＜分＞ と入れるのだ。`,
        ephemeral: true
      });
    }

    try {
      await setBotTalkIntervalMinutes(minutes);
      return interaction.reply({
        content: `…ボットトークの間隔を **${minutes}分** にしたのだ。もう片方の和紙にも1分くらいで行き渡るのだ。`,
        ephemeral: true
      });
    } catch (error) {
      console.error('/time: 間隔の保存に失敗:', error);
      return interaction.reply({
        content: '…間隔の保存に失敗したのだ。少し待ってから試すのだ。',
        ephemeral: true
      });
    }
  }

  // /imageforward: サーバー全体の画像を自分のDMへ転送
  if (commandName === 'imageforward') {
    if (!interaction.guild) {
      return interaction.reply({ content: '…サーバーの中で使うのだ。', ephemeral: true });
    }
    const sub = interaction.options.getSubcommand();
    try {
      const current = await getImageForwardConfig(interaction.guild.id);
      const isManager = interaction.memberPermissions?.has('ManageGuild');
      if (sub === 'status') {
        return interaction.reply({
          content: current
            ? `…画像転送は有効なのだ。転送先は <@${current.userId}> なのだ。`
            : '…画像転送は無効なのだ。/imageforward on で有効にできるのだ。',
          ephemeral: true
        });
      }
      if (current && current.userId !== interaction.user.id && !isManager) {
        return interaction.reply({
          content: '…既に別の人の転送先が設定されているのだ。変更は転送先本人かサーバー管理者だけなのだ。',
          ephemeral: true
        });
      }
      if (sub === 'on') {
        await saveImageForwardConfig(interaction.guild.id, interaction.user.id);
        return interaction.reply({
          content: '…画像転送を有効にしたのだ。このサーバーで画像が送られたら、貴方のDMへ転送するのだ。DMを受け取れる設定か確認するのだ。',
          ephemeral: true
        });
      }
      await deleteImageForwardConfig(interaction.guild.id);
      return interaction.reply({ content: '…画像転送を無効にしたのだ。', ephemeral: true });
    } catch (error) {
      console.error('/imageforward エラー:', error);
      return interaction.reply({ content: '…設定に失敗したのだ。少し待ってから試すのだ。', ephemeral: true });
    }
  }

  // /capa: Groqの残量表示
  if (commandName === 'capa') {
    const snapshot = getUsageSnapshot();
    const guildUsage = interaction.guild ? getGuildDailyCount(interaction.guild.id) : null;

    const percent = (remaining, limit) =>
      remaining === null || remaining === undefined || !limit
        ? null
        : Math.max(0, Math.min(100, (remaining / limit) * 100));

    const lines = [];
    const rl = snapshot.lastRateLimit;

    if (rl) {
      // Groqのヘッダー: requests系は1日あたり（RPD）、tokens系は1分あたり（TPM）の枠
      const reqPct = percent(rl.remainingRequests, rl.limitRequests);
      const tokPct = percent(rl.remainingTokens, rl.limitTokens);
      const tokDayPct = percent(rl.remainingTokensDay, rl.limitTokensDay);
      if (reqPct !== null) {
        lines.push(`**リクエスト（1日あたり）**\n残り **${rl.remainingRequests.toLocaleString()}** / ${rl.limitRequests.toLocaleString()} 回（残り **${reqPct.toFixed(1)}%**）`);
      }
      if (tokDayPct !== null) {
        lines.push(`**トークン（1日あたり）**\n残り **${rl.remainingTokensDay.toLocaleString()}** / ${rl.limitTokensDay.toLocaleString()}（残り **${tokDayPct.toFixed(1)}%**）`);
      }
      if (tokPct !== null) {
        const resetNote = rl.resetTokens ? `・約${rl.resetTokens}で全回復` : '・毎分回復';
        lines.push(`**トークン（1分あたり）**\n残り **${rl.remainingTokens.toLocaleString()}** / ${rl.limitTokens.toLocaleString()}（残り **${tokPct.toFixed(1)}%**${resetNote}）`);
      }
      lines.push('（Groq側の残量は、直近のAI応答時点のものなのだ）');
    } else {
      lines.push('Groq側の残量はまだ不明なのだ（Bot再起動後、AIが1回応答すると表示されるのだ）');
    }

    const usedTokens = snapshot.dailyUsage.totalTokens;
    const tpdNote = snapshot.dailyTokenLimit
      ? `（1日の上限 ${snapshot.dailyTokenLimit.toLocaleString()} に対して残り約 **${percent(snapshot.dailyTokenLimit - usedTokens, snapshot.dailyTokenLimit).toFixed(1)}%** の目安）`
      : '';
    lines.push(`**今日の利用（全サーバー合計）**\n応答 **${snapshot.dailyUsage.requests}** 回 / トークン合計 **${usedTokens.toLocaleString()}**${tpdNote}`);

    if (guildUsage) {
      const leftPct = percent(guildUsage.limit - guildUsage.used, guildUsage.limit);
      lines.push(`**このサーバーのAI応答**\n今日 **${guildUsage.used}** / ${guildUsage.limit} 回（残り **${leftPct.toFixed(1)}%**）`);
    }

    const embed = new EmbedBuilder()
      .setColor(0x8B5A2B)
      .setTitle('Groqの残り具合')
      .setThumbnail(client.user.displayAvatarURL())
      .setDescription(lines.join('\n\n'))
      .setFooter({ text: '…大事に使うのだ' });

    return interaction.reply({ embeds: [embed] });
  }

  // /status clear: 手動ステータスを削除
  if (commandName === 'status' && interaction.options.getSubcommand() === 'clear') {
    if (!interaction.guild) {
      return interaction.reply({ content: '…サーバー内で使うのだ。', ephemeral: true });
    }

    // 先に応答を確保してからDB・API処理をする
    // （処理の途中で失敗したり3秒を超えたりすると「アプリケーションが反応しない」になるため）
    await interaction.deferReply();

    try {
      const targetChannelId = await getMusicStatusTargetChannel(interaction.guild.id);
      if (!targetChannelId) {
        return interaction.editReply({ content: '…削除する手動ステータスは設定されていないのだ。' });
      }

      const latestMusic = await getLatestMusicStatusSong(interaction.guild.id);
      const currentSong = latestMusic?.channelId === targetChannelId ? latestMusic.song : null;

      await setMusicStatusName(interaction.guild.id, '');
      await setMusicStatusTargetChannel(interaction.guild.id, null);

      // チャンネル側の表示更新は、失敗しても応答自体は返す（対象チャンネルが消えている場合など）
      let putFailed = false;
      try {
        await client.rest.put(`/channels/${targetChannelId}/voice-status`, {
          body: { status: currentSong || null }
        });
      } catch (error) {
        putFailed = true;
        console.error('/status clear: voice-statusの更新に失敗:', error);
      }

      await interaction.editReply({
        content: putFailed
          ? '…記録は消したのだ。ただしチャンネル側の表示の更新に失敗したのだ（チャンネルが消えているか、権限がないのかもしれないのだ）。'
          : '…左側のステータスを削除したのだ。'
      });
      setTimeout(() => interaction.deleteReply().catch(() => {}), 5000);
    } catch (error) {
      console.error('/status clear エラー:', error);
      await interaction.editReply({ content: '…削除に失敗したのだ。' }).catch(() => {});
    }
    return;
  }

  // /status name: で設定
  if (commandName === 'status') {
    if (!interaction.guild) {
      return interaction.reply({ content: '…サーバー内で使うのだ。', ephemeral: true });
    }

    const voiceChannelId = interaction.member?.voice?.channelId;
    if (!voiceChannelId) {
      return interaction.reply({ content: '…先にボイスチャンネルへ入るのだ。', ephemeral: true });
    }

    const name = interaction.options.getString('name', true).trim();
    if (!name) {
      return interaction.reply({ content: '…空っぽの彩りは設定できないのだ。', ephemeral: true });
    }

    // 先に応答を確保してからDB・API処理をする（「反応しない」対策は /status clear と同じ）
    await interaction.deferReply();

    try {
      const previousTargetChannelId = await getMusicStatusTargetChannel(interaction.guild.id);
      if (previousTargetChannelId && previousTargetChannelId !== voiceChannelId) {
        const previousMusic = await getLatestMusicStatusSong(interaction.guild.id);
        const previousSong = previousMusic?.channelId === previousTargetChannelId ? previousMusic.song : null;
        try {
          await client.rest.put(`/channels/${previousTargetChannelId}/voice-status`, {
            body: { status: previousSong || null }
          });
        } catch (error) {
          console.error('/status name: 前チャンネルのvoice-status更新に失敗:', error);
        }
      }

      await setMusicStatusName(interaction.guild.id, name);
      await setMusicStatusTargetChannel(interaction.guild.id, voiceChannelId);

      const latestMusic = await getLatestMusicStatusSong(interaction.guild.id);
      const currentSong = latestMusic?.channelId === voiceChannelId ? latestMusic.song : null;
      const status = [name, currentSong].filter(Boolean).join('┊︎').slice(0, 500);

      let putFailed = false;
      try {
        await client.rest.put(`/channels/${voiceChannelId}/voice-status`, {
          body: { status }
        });
      } catch (error) {
        putFailed = true;
        console.error('/status name: voice-statusの更新に失敗:', error);
      }

      await interaction.editReply({
        content: putFailed
          ? '…記録はしたのだ。ただしチャンネル側の表示の更新に失敗したのだ（権限がないのかもしれないのだ）。'
          : '…左側の彩りを設定したのだ。'
      });
      setTimeout(() => interaction.deleteReply().catch(() => {}), 5000);
    } catch (error) {
      console.error('/status name エラー:', error);
      await interaction.editReply({ content: '…設定に失敗したのだ。' }).catch(() => {});
    }
    return;
  }

  // 🛑 出現無効化コマンド (/leave)：コマンドを実行したチャンネルを無効化
  if (commandName === 'leave') {
    if (!interaction.guild || !interaction.channelId) {
      return interaction.reply({
        content: '…サーバー内のチャンネルで使うのだ。',
        ephemeral: true
      });
    }

    const channelId = interaction.channelId;
    await addDisabledChannel(channelId);

    return interaction.reply({
      content: `…このチャンネル（<#${channelId}>）では今後和紙が出現しないように設定したのだ。…和紙、嫌われてるんかなぁ`
    });
  }

  // 🟢 出現再有効化コマンド (/unleave)：コマンドを実行したチャンネルを再有効化
  if (commandName === 'unleave') {
    if (!interaction.guild || !interaction.channelId) {
      return interaction.reply({
        content: '…サーバー内のチャンネルで使うのだ。',
        ephemeral: true
      });
    }

    const channelId = interaction.channelId;
    await removeDisabledChannel(channelId);

    return interaction.reply({
      content: `…このチャンネル（<#${channelId}>）で再び和紙が出現するように設定したのだ！`
    });
  }

  // レベルカード
  if (commandName === 'level') {
    if (!interaction.guild) {
      return interaction.reply({ content: '…サーバー内で使うのだ。', ephemeral: true });
    }
    const targetUser = interaction.options.getUser('user') || interaction.user;
    const targetMember = await interaction.guild.members.fetch(targetUser.id).catch(() => null);
    if (!targetMember) {
      return interaction.reply({ content: '…その者はこのサーバーに見当たらないのだ。', ephemeral: true });
    }
    return showLevel(interaction, targetMember);
  }

  // 5カードドロー
  if (commandName === 'poker') return startPoker(interaction);

  // 発言ログ抽出
  if (commandName === 'harvest') {
    return handleHarvest(interaction);
  }

  // タロット占い
  if (commandName === 'tarot') {
    return handleTarot(interaction, client);
  }

  // 星座×血液型の今日の運勢
  if (commandName === 'horo') {
    return handleHoroscope(interaction);
  }

  // 和紙のおみくじ・恋みくじ
  if (commandName === 'omikuji' || commandName === 'koi') {
    const isLove = commandName === 'koi';
    const fortune = createFortune(isLove);
    const avatarUrl = interaction.client?.user?.displayAvatarURL() ||
      (client && client.user ? client.user.displayAvatarURL() : '');

    // タイトル左端に絵文字を固定し、運勢名は太字、本文はタロット同様の引用線で表示
    const quotedDescription = fortune.description
      .split('\n\n')
      .map(paragraph => `> ${paragraph.replace(/\n/g, '\n> ')}`)
      .join('\n> \n');

    const embed = new EmbedBuilder()
      .setColor(fortune.color)
      .setTitle(`${isLove ? '💗' : '🥠'} ${interaction.user.username}の運勢`)
      .setThumbnail(avatarUrl)
      .setDescription(`# ${fortune.name}\n\n${quotedDescription}`)
      .setFooter({ text: fortune.footer });

    return interaction.reply({ embeds: [embed] });
  }

  // 1. log コマンド
  if (commandName === 'log') {
    await interaction.deferReply();

    const stats = (await getAllStats()) || {};

    const target =
      interaction.options.getUser('user') || interaction.user;

    const data = stats[target.id];

    if (!data) {
      return interaction.editReply({
        content: '…和紙をまだ呼び出していないのだ'
      });
    }

    let serverName = target.username;

    if (interaction.guild) {
      const member = interaction.guild.members.cache.get(target.id);
      if (member) serverName = member.displayName;
    }

    const embed = new EmbedBuilder()
      .setColor(0x8B5A2B)
      .setTitle(`${serverName}の記録`)
      .setThumbnail(client.user.displayAvatarURL())
      .setDescription(
        `**和紙を呼び出した回数**
**${data.mention}**回

**和紙が応じた回数**
**${data.lucky}**回`
      )
      .setFooter({
        text: '…もっと和紙を呼び出すのだ\nあ〜せや、貴方RPGって得意？'
      });

    return interaction.editReply({ embeds: [embed] });
  }

  // 2. rank コマンド
  if (commandName === 'rank') {
    await interaction.deferReply();

    const stats = (await getAllStats()) || {};

    const ranking = Object.values(stats)
      .sort((a, b) => b.mention - a.mention)
      .slice(0, 5);

    const total = Object.values(stats).reduce(
      (sum, u) => sum + u.mention,
      0
    );

    const medals = ['🥇', '🥈', '🥉', '🏅', '🏅'];

    let text = `累計 **${total}**回 和紙を呼び出したのだ\n\n`;

    for (let i = 0; i < ranking.length; i++) {
      const u = ranking[i];

      let displayName = u.name;

      if (interaction.guild) {
        try {
          const member = await interaction.guild.members.fetch(u.id);
          if (member) displayName = member.displayName;
        } catch (err) {}
      }

      text += `**${medals[i]} 第${i + 1}位：${u.mention}回**\n${displayName}\n\n`;
    }

    const embed = new EmbedBuilder()
      .setColor(0x8B5A2B)
      .setTitle('和紙を呼び出したランキング')
      .setThumbnail(client.user.displayAvatarURL())
      .setDescription(text)
      .setFooter({
        text: '…もっと和紙を呼び出すのだ'
      });

    return interaction.editReply({ embeds: [embed] });
  }

  // 3. luck コマンド
  if (commandName === 'luck') {
    await interaction.deferReply();

    const stats = (await getAllStats()) || {};

    const ranking = Object.values(stats)
      .sort((a, b) => b.lucky - a.lucky)
      .filter(u => u.lucky > 0)
      .slice(0, 5);

    const total = Object.values(stats).reduce(
      (sum, u) => sum + u.lucky,
      0
    );

    const medals = ['🥇', '🥈', '🥉', '🏅', '🏅'];

    let text = `累計 **${total}**回 和紙が応じてあげたのだ\n\n`;

    for (let i = 0; i < ranking.length; i++) {
      const u = ranking[i];

      let displayName = u.name;

      if (interaction.guild) {
        try {
          const member = await interaction.guild.members.fetch(u.id);
          if (member) displayName = member.displayName;
        } catch (err) {}
      }

      text += `**${medals[i]} 第${i + 1}位：${u.lucky}回**\n${displayName}\n\n`;
    }

    const embed = new EmbedBuilder()
      .setColor(0x8B5A2B)
      .setTitle('和紙が応じたランキング')
      .setThumbnail(client.user.displayAvatarURL())
      .setDescription(text)
      .setFooter({
        text: '…日頃の行いが足りないのだ'
      });

    return interaction.editReply({ embeds: [embed] });
  }

  // tomato
  if (commandName === 'tomato') {
    return interaction.reply({
      content: await getRandomReply('tomatoReplies')
    });
  }

  // kiwi
  if (commandName === 'kiwi') {
    return interaction.reply({
      content: 'きぅいくってー\nあげりしゃすーwwwあげりしゃすーwww\nあげあげりしゃすーwww\nきぶんをあげるでりしゃすなきぅいーwww\nあげりしゃすーwww\nあげあげりしゃすーwww'
    });
  }

  // asa
  if (commandName === 'asa') {
    return interaction.reply({
      content: 'あーたーらしーいーあーさがっきったwww\nきぼーおのっあーさーだwww\nよろこーびにむねをひーらけwww\nおーぞーらあーおーげーwww\nらーじおーのーこーえにーwww\nすこやーかなーむーねをーwww\nこのかっおーるかっぜーにひらーけよwww\nそれいっちにっさーんwwwww'
    });
  }

  // ao
  if (commandName === 'ao') {
    return interaction.reply({
      content: await getRandomReply('aoReplies')
    });
  }

  // all
  if (commandName === 'all') {
    return interaction.reply({
      content: await getRandomReply('replies')
    });
  }

  // wappa
  if (commandName === 'wappa') {
    return interaction.reply({
      content: await getRandomReply('adaReplies')
    });
  }

  // mgm
  if (commandName === 'mgm') {
    return interaction.reply({
      content: await getRandomReply('megamiReplies')
    });
  }

  // cpc
  if (commandName === 'cpc') {
    return interaction.reply({
      content: await getRandomReply('helloReplies')
    });
  }

  // fugen
  if (commandName === 'fugen') {
    return interaction.reply({
      content: await getRandomReply('fugenReplies')
    });
  }

  // gal_tomato
  if (commandName === 'gal_tomato') {
    // 1%の確率で真・最終話
    if (Math.random() < 0.01) {
      await interaction.reply({
        content: `真・最終話 童帝
???「童帝と名乗るのは求める事すら捨てた者達のみ、邪念が有るなら消し去る事を極めてから申しなさい」

全てを失ったジェヨンの元に、どこからともなく、一人の老人がジェヨンの前へ静かに降り立った。

???「…もう一度、やり直す覚悟は…お有りかしら？」

ジェヨンは目を見開く。

「あ、貴方は…」

老人は穏やかに微笑み、こう言った。

「和紙は生涯童帝を誓った漢,崩せる様な人は相当な人格者で無いと無理よ」

そう言うと、老人は指を鳴らした。

次の瞬間、世界がきしむような音を立て、時間そのものが逆行を始める。

???「あ、和紙はレズもせーへきにはなりません」

そんなことを話している間に時間逆行は完了し
気がつくと俺は、トマトと幸せに暮らしていたあの頃へ戻っていた。

???「他者への幸福を邪魔する様な気持ちも捨てれる事こそが童帝の第一歩なのです」

そして少しだけ表情を険しくし、静かに続けた。

「……その幸せを邪魔するような不届き者は――」

老人は再び指を鳴らし、不敵に笑う。

???「…和紙が犯す`
      });

      setTimeout(() => {
        interaction.deleteReply().catch(() => {});
      }, 30000);

      return;
    }

    return interaction.reply({
      content: await getRandomReply('gyarutomatoReplies')
    });
  }

  // 記憶追加用コマンド
  const addCommands = {
    addall: {
      category: 'replies',
      name: '全体（all）'
    },
    addwappa: {
      category: 'adaReplies',
      name: '和紙（wappa）'
    },
    addtomato: {
      category: 'tomatoReplies',
      name: '的トマト（tomato）'
    },
    addao: {
      category: 'aoReplies',
      name: 'あお（ao）'
    },
    addcpc: {
      category: 'helloReplies',
      name: 'カートゥーンポテチ（cpc）'
    },
    addmgm: {
      category: 'megamiReplies',
      name: '女神（mgm）'
    },
    addgal_tomato: {
      category: 'gyarutomatoReplies',
      name: 'ギャルトマト列伝（gal_tomato）'
    },
    addfugen: {
      category: 'fugenReplies',
      name: 'ふげん（fugen）'
    }
  };

  // 記憶削除用コマンド
  const remCommands = {
    remall: { category: 'replies', name: '全体（all）' },
    remwappa: { category: 'adaReplies', name: '和紙（wappa）' },
    remtomato: { category: 'tomatoReplies', name: '的トマト（tomato）' },
    remao: { category: 'aoReplies', name: 'あお（ao）' },
    remcpc: { category: 'helloReplies', name: 'カートゥーンポテチ（cpc）' },
    remmgm: { category: 'megamiReplies', name: '女神（mgm）' },
    remgal_tomato: { category: 'gyarutomatoReplies', name: 'ギャルトマト列伝（gal_tomato）' },
    remfugen: { category: 'fugenReplies', name: 'ふげん（fugen）' }
  };

  const remCommand = remCommands[commandName];

  if (remCommand) {
    const allowedUsers = ['768022305279574067'];

    if (!allowedUsers.includes(interaction.user.id)) {
      return interaction.reply({
        content: '…貴方に和紙の記憶を弄る素質がないんだにょwww 出直してくるのだ',
        ephemeral: true
      });
    }

    const word = interaction.options.getString('word');

    if (!word || !word.trim()) {
      return interaction.reply({
        content: '…空っぽの記憶は消せないのだ',
        ephemeral: true
      });
    }

    const removedDocs = await removeCustomReplyForUndo(remCommand.category, word);

    if (removedDocs.length === 0) {
      return interaction.reply({
        content: `…「${word}」は和紙の【${remCommand.name}】の記憶に見つからなかったのだ。`,
        ephemeral: true
      });
    }

    const token = await createReplyUndoAction(interaction.user.id, 'remove', removedDocs);
    return interaction.reply({
      content: `…「${word}」を和紙の【${remCommand.name}】の記憶から${removedDocs.length}件消したのだ。`,
      components: [createReplyActionRow(token, interaction.user.id)]
    });
  }

  const addCommand = addCommands[commandName];

  if (addCommand) {
    const allowedUsers = ['768022305279574067'];

    if (!allowedUsers.includes(interaction.user.id)) {
      return interaction.reply({
        content: '…貴方に和紙の記憶を弄る素質がないんだにょwww 出直してくるのだ',
        ephemeral: true
      });
    }

    const newWord = interaction.options.getString('word');

    if (!newWord || !newWord.trim()) {
      return interaction.reply({
        content: '…空っぽの記憶は刻めないのだ',
        ephemeral: true
      });
    }

    // MongoDBに保存し、取り消し用の情報も保存
    const insertedDoc = await addCustomReply(addCommand.category, newWord);
    const token = await createReplyUndoAction(interaction.user.id, 'add', [insertedDoc]);

    return interaction.reply({
      content: `…「${newWord}」を和紙の【${addCommand.name}】の記憶に刻んだのだ。次から喋るかもしれないのだ`,
      components: [createReplyActionRow(token, interaction.user.id)],
      ephemeral: true
    });
  }
}

module.exports = handleInteraction;
