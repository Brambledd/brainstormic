let worker;
let queue = Promise.resolve();

// Serialize jobs so a slow diagram can be terminated without losing later ones.
function renderSvg(source) {
  return new Promise((resolve, reject) => {
    const renderer = worker ??= new Worker(new URL('./mermaid-worker.js', import.meta.url));
    const abort = () => {
      clearTimeout(timer);
      renderer.terminate();
      worker = null;
      reject(new Error('Mermaid renderer unavailable'));
    };
    const timer = setTimeout(abort, 10000);
    renderer.onerror = abort;
    renderer.onmessage = ({ data }) => {
      clearTimeout(timer);
      renderer.onerror = renderer.onmessage = null;
      resolve(data);
    };
    renderer.postMessage(source);
  });
}

async function renderBlock(block, updateLayout) {
  if (!block.isConnected) return;
  const pre = block.querySelector('pre');
  const label = block.querySelector('.code-head span');
  const source = pre.textContent;
  if (source.length > 50000) {
    label.textContent = 'Mermaid · 图表过大，已显示源码';
    return;
  }
  label.textContent = 'Mermaid · 正在绘制';
  try {
    const result = await renderSvg(source);
    if (!result) {
      label.textContent = 'Mermaid · 无法解析，请检查语法';
      return;
    }
    // Keep untrusted SVG out of the conversation DOM, including links and styles.
    const image = new Image();
    image.alt = 'Mermaid 图表';
    image.width = Math.ceil(result.width);
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(result.svg);
    await image.decode();
    if (!block.isConnected) return;

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'code-copy';
    toggle.textContent = '查看源码';
    toggle.addEventListener('click', () => updateLayout(() => {
      pre.hidden = !pre.hidden;
      image.hidden = !pre.hidden;
      toggle.textContent = pre.hidden ? '查看源码' : '查看图表';
    }));
    updateLayout(() => {
      label.textContent = 'Mermaid';
      label.after(toggle);
      pre.hidden = true;
      pre.after(image);
    });
  } catch {
    label.textContent = 'Mermaid · 渲染失败，已显示源码';
  }
}

export function renderMermaidBlocks(card, updateLayout) {
  for (const block of card.querySelectorAll('[data-mermaid]')) {
    queue = queue.then(() => renderBlock(block, updateLayout));
  }
}
