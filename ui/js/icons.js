// 線條圖示（24×24，跟隨文字顏色）。

const NS = 'http://www.w3.org/2000/svg';

const PATHS = {
  receipt: ['M6 3h12v18l-3-2-3 2-3-2-3 2z', 'M9 8h6', 'M9 12h6', 'M9 16h3'],
  chart: ['M3 20h18', 'M6 16v-5', 'M11 16V6', 'M16 16v-8'],
  settings: ['M4 6h9', 'M17 6h3', 'M4 12h3', 'M11 12h9', 'M4 18h11', 'M19 18h1', 'C15 6 2', 'C9 12 2', 'C17 18 2'],
  box: ['M3 7.5 12 3l9 4.5v9L12 21l-9-4.5z', 'M3 7.5 12 12l9-4.5', 'M12 12v9'],
  gift: ['M4 11h16v9H4z', 'M3 7h18v4H3z', 'M12 7v13', 'M12 7c-1-2.5-4.5-3.5-4.5-1.5S10 7 12 7', 'M12 7c1-2.5 4.5-3.5 4.5-1.5S14 7 12 7'],
  percent: ['M19 5 5 19', 'C7 7 2.2', 'C17 17 2.2'],
  trash: ['M4 7h16', 'M10 7V4h4v3', 'M6 7l1 13h10l1-13', 'M10 11v5', 'M14 11v5'],
  x: ['M6 6l12 12', 'M18 6 6 18'],
  minus: ['M5 12h14'],
  plus: ['M12 5v14', 'M5 12h14'],
  backspace: ['M9 5h11v14H9l-6-7z', 'M12.5 9.5l5 5', 'M17.5 9.5l-5 5'],
  bag: ['M5 8h14l-1 12H6z', 'M9 8V7a3 3 0 0 1 6 0v1'],
  pencil: ['M4 20h4L19 9l-4-4L4 16z', 'M13 7l4 4'],
  alert: ['M12 3 2 20h20z', 'M12 10v4', 'M12 17h.01'],
  check: ['M5 12.5l4.5 4.5L19 7'],
  search: ['C11 11 6.5', 'M16 16l4.5 4.5'],
  bell: ['M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15z', 'M10 20.5a2 2 0 0 0 4 0'],
  arrowLeft: ['M20 12H5', 'M11 6l-6 6 6 6'],
  chevronRight: ['M9 6l6 6-6 6'],
  chevronLeft: ['M15 6l-6 6 6 6'],
  chevronDown: ['M6 9l6 6 6-6'],
  chevronsLeft: ['M12 6l-6 6 6 6', 'M18 6l-6 6 6 6'],
  chevronsRight: ['M6 6l6 6-6 6', 'M12 6l6 6-6 6'],
  filter: ['M4 5h16l-6 7.5V19l-4-2v-4.5z'],
  download: ['M12 4v11', 'M7 10l5 5 5-5', 'M5 20h14'],
  hash: ['M10 4 8 20', 'M16 4l-2 16', 'M5 9h15', 'M4 15h15'],
  calendar: ['M6 5h12a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z', 'M4 10h16', 'M8 3v4', 'M16 3v4'],
};

/** 建立圖示：icon('box')、icon('x', 16) */
export function icon(name, size = 20) {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('icon');
  for (const d of PATHS[name] || []) {
    if (d.startsWith('C')) {
      const [cx, cy, r] = d.slice(1).trim().split(/\s+/);
      const c = document.createElementNS(NS, 'circle');
      c.setAttribute('cx', cx); c.setAttribute('cy', cy); c.setAttribute('r', r);
      svg.append(c);
    } else {
      const p = document.createElementNS(NS, 'path');
      p.setAttribute('d', d);
      svg.append(p);
    }
  }
  return svg;
}

/** 把頁面上 <i data-icon="名稱"></i> 換成圖示 */
export function hydrateIcons(root = document) {
  for (const el of root.querySelectorAll('i[data-icon]')) {
    el.replaceWith(icon(el.dataset.icon, Number(el.dataset.size) || 20));
  }
}
