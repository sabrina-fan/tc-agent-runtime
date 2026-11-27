const labels = { image: '图片', video: '视频', voice: '语音' };
const element = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
export function pauseHistoryMedia(container = document, except) {
  for (const player of container.querySelectorAll('video,audio')) {
    if (player !== except) player.pause();
  }
}
function mediaError(container, reload) {
  const status = element('div', 'media-failure');
  status.setAttribute('role', 'status');
  status.hidden = true;
  const retry = element('button', 'button compact', '重新加载');
  retry.type = 'button';
  retry.addEventListener('click', () => {
    status.hidden = true;
    reload();
  });
  status.append(element('span', '', '媒体加载失败。'), retry);
  container.append(status);
  return status;
}

/** Files use the same-origin scoped message endpoint; storage URLs never reach the DOM. */
export function renderHistoryMedia(message) {
  const label = labels[message.type];
  if (!label) return undefined;
  const media = message.media,
    box = element('figure', 'history-media');
  if (!media || media.status !== 'ready') {
    const text =
      media?.status === 'pending'
        ? `${label}正在同步…`
        : media?.reason === 'checksum_mismatch'
          ? `${label}校验未通过，暂不展示。`
          : `${label}原文件暂不可用。`;
    box.append(element('p', 'media-status', text));
    return box;
  }
  // Treat API-supplied URLs as data: accept only this message's exact local path.
  const expected = `/internal/history/v1/media/${message.id}`;
  if (media.url !== expected || !/^m-[a-f0-9]{20}$/u.test(message.id)) {
    box.append(element('p', 'media-status', `${label}来源不可用。`));
    return box;
  }
  if (message.type === 'image') {
    const link = element('a', 'history-image');
    link.href = media.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.setAttribute('aria-label', '查看聊天原图');
    const image = document.createElement('img');
    image.alt = '聊天原图';
    image.loading = 'lazy';
    image.decoding = 'async';
    if (media.width && media.height) {
      image.width = media.width;
      image.height = media.height;
    }
    image.src = media.url;
    link.append(image);
    box.append(link, element('figcaption', '', '点击图片查看原图'));
    const status = mediaError(box, () => {
      image.src = media.url + '?reload=' + Date.now();
    });
    image.addEventListener('error', () => {
      status.hidden = false;
    });
    image.addEventListener('load', () => {
      status.hidden = true;
    });
    return box;
  }
  const player = document.createElement(message.type === 'video' ? 'video' : 'audio');
  player.controls = true;
  player.preload = 'none';
  player.src = media.url;
  if (message.type === 'video') {
    player.playsInline = true;
    if (media.width && media.height) {
      player.width = media.width;
      player.height = media.height;
    }
  }
  const duration = media.duration
    ? ` · ${Math.floor(media.duration / 60)}:${String(Math.floor(media.duration % 60)).padStart(2, '0')}`
    : '';
  box.append(element('figcaption', '', `${label}${duration}`), player);
  const status = mediaError(box, () => player.load());
  player.addEventListener('error', () => {
    status.hidden = false;
  });
  player.addEventListener('loadedmetadata', () => {
    status.hidden = true;
  });
  player.addEventListener('play', () => pauseHistoryMedia(document, player));
  return box;
}
