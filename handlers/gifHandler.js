const { AttachmentBuilder } = require('discord.js');

// 画像をGIF形式に変換する（静止画→GIF。既にGIFならそのまま返す）
async function convertToGif(url, name) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed: ${res.status}`);
  const buffer = Buffer.from(await res.arrayBuffer());

  const isGif = buffer.length > 6 && buffer.slice(0, 6).toString('ascii').startsWith('GIF8');
  const baseName = (name || 'image').replace(/\.[^.]+$/, '') || 'image';

  if (isGif) {
    return new AttachmentBuilder(buffer, { name: `${baseName}.gif` });
  }

  const { createCanvas, loadImage } = require('@napi-rs/canvas');
  const img = await loadImage(buffer);

  // 大きすぎる画像は長辺1280pxまで縮小（GIFは重くなりやすい）
  const maxSide = 1280;
  const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
  const width = Math.max(1, Math.round(img.width * scale));
  const height = Math.max(1, Math.round(img.height * scale));

  const canvas = createCanvas(width, height);
  canvas.getContext('2d').drawImage(img, 0, 0, width, height);
  const gifBuffer = await canvas.encode('gif');

  return new AttachmentBuilder(gifBuffer, { name: `${baseName}.gif` });
}

function collectImages(message) {
  const images = [];
  for (const attachment of message.attachments.values()) {
    if (attachment.contentType && attachment.contentType.startsWith('image/')) {
      images.push({ url: attachment.url, name: attachment.name });
    }
  }
  for (const embed of message.embeds || []) {
    const url = embed.image?.url || embed.thumbnail?.url;
    if (url) images.push({ url, name: 'image' });
  }
  return images;
}

// メッセージ用アプリ「gif」：選んだメッセージの画像をGIF化して返す
async function handleGifApp(interaction) {
  const message = interaction.targetMessage;
  const images = collectImages(message);

  if (images.length === 0) {
    return interaction.reply({ content: '…このメッセージには画像がないのだ。', ephemeral: true });
  }

  await interaction.deferReply();

  const files = [];
  for (const image of images.slice(0, 10)) {
    try {
      files.push(await convertToGif(image.url, image.name));
    } catch (error) {
      console.error('GIF化に失敗:', error);
    }
  }

  if (files.length === 0) {
    return interaction.editReply('…GIF化に失敗したのだ。別の画像で試すのだ。');
  }

  return interaction.editReply({ content: '…GIFにしたのだ。', files });
}

// /gif：添付した画像をGIF化して返す
async function handleGifCommand(interaction) {
  const attachment = interaction.options.getAttachment('image', true);

  if (!attachment.contentType || !attachment.contentType.startsWith('image/')) {
    return interaction.reply({ content: '…画像を添付するのだ。', ephemeral: true });
  }

  await interaction.deferReply();

  try {
    const file = await convertToGif(attachment.url, attachment.name);
    return interaction.editReply({ content: '…GIFにしたのだ。', files: [file] });
  } catch (error) {
    console.error('/gif GIF化に失敗:', error);
    return interaction.editReply('…GIF化に失敗したのだ。別の画像で試すのだ。');
  }
}

module.exports = { handleGifApp, handleGifCommand };
