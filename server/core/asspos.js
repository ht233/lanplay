'use strict';

/**
 * 从 ASS/SSA 源里读「每一行字幕本该在的上下位置」。
 *
 * 为什么需要它：ffmpeg 把 ASS 转 WebVTT 时会把位置信息（样式里的 MarginV /
 * Alignment、文本里的 \an / \pos）全部丢掉 —— 实测 `ffmpeg -i x.ass -f webvtt -`
 * 输出里没有任何 line: / align: 设置，只剩事件顺序。可双语字幕文件里，
 * 「谁在上、谁在下」本来是字幕作者用样式写死的：中文样式 MarginV 大（更靠上），
 * 译文样式 MarginV 小（更靠下）。既然源文件里有，就不该再靠「猜哪行是中文」。
 *
 * parseAss(text) → { [归一化行文本]: 高度 }，高度越大越靠上（只用于同组内比较，
 * 绝对值没有意义）。文本归一化：去掉 {…} 覆盖标签、\N/\n → 换行、\h → 空格、trim。
 */

/** 逗号切字段；给了 limit 就把最后一个字段整个收下（Dialogue 的 Text 里可能有逗号） */
function splitFields(s, limit) {
  if (!limit) return String(s).split(',').map((x) => x.trim());
  const out = [];
  let rest = String(s);
  for (let i = 0; i < limit - 1; i++) {
    const k = rest.indexOf(',');
    if (k < 0) break;
    out.push(rest.slice(0, k).trim());
    rest = rest.slice(k + 1);
  }
  out.push(rest.trim());
  return out;
}

/** 覆盖标签去掉后的可见文本（与 ffmpeg 转成 VTT 后的行文本对齐） */
function normText(t) {
  return String(t)
    .replace(/\{[^}]*\}/g, '')
    .replace(/\\[Nn]/g, '\n')
    .replace(/\\h/g, ' ')
    .split('\n')
    .map((x) => x.trim())
    .join('\n')
    .trim();
}

/** 垂直高度分数：顶部对齐 > 中部 > 底部，再加上 MarginV（越大越靠上） */
function heightOf(alignment, marginV) {
  const a = Number(alignment) || 2;
  const base = a >= 7 ? 1000 : a >= 4 ? 500 : 0;
  const mv = Number(marginV) || 0;
  return base + mv;
}

function parseAss(text) {
  const map = {};
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  let section = '';
  let styleFmt = null;
  let eventFmt = null;
  const styles = new Map();
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith(';')) continue;
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) { section = sec[1].trim().toLowerCase(); continue; }

    if (section.indexOf('styles') >= 0) {
      if (/^format\s*:/i.test(line)) {
        styleFmt = splitFields(line.slice(line.indexOf(':') + 1)).map((x) => x.toLowerCase());
        continue;
      }
      if (/^style\s*:/i.test(line)) {
        const f = styleFmt || ['name', 'fontname', 'fontsize', 'primarycolour', 'secondarycolour', 'outlinecolour', 'backcolour', 'bold', 'italic', 'underline', 'strikeout', 'scalex', 'scaley', 'spacing', 'angle', 'borderstyle', 'outline', 'shadow', 'alignment', 'marginl', 'marginr', 'marginv', 'encoding'];
        const vals = splitFields(line.slice(line.indexOf(':') + 1), f.length);
        const at = (name) => { const i = f.indexOf(name); return i >= 0 ? (vals[i] || '') : ''; };
        styles.set(at('name').toLowerCase(), { marginV: Number(at('marginv')) || 0, alignment: Number(at('alignment')) || 2 });
      }
      continue;
    }

    if (section === 'events') {
      if (/^format\s*:/i.test(line)) {
        eventFmt = splitFields(line.slice(line.indexOf(':') + 1)).map((x) => x.toLowerCase());
        continue;
      }
      if (/^dialogue\s*:/i.test(line)) {
        const f = eventFmt || ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];
        const vals = splitFields(line.slice(line.indexOf(':') + 1), f.length);
        const at = (name) => { const i = f.indexOf(name); return i >= 0 ? (vals[i] || '') : ''; };
        const txt = normText(at('text'));
        if (!txt) continue;
        const st = styles.get(at('style').toLowerCase()) || { marginV: 0, alignment: 2 };
        const evMv = Number(at('marginv')) || 0;
        // 文本里的 \an 覆盖样式对齐（{\an8} 顶部…）
        const an = /\\(?:an)\s*([1-9])/.exec(at('text'));
        const alignment = an ? Number(an[1]) : st.alignment;
        const h = heightOf(alignment, evMv > 0 ? evMv : st.marginV);
        map[txt] = h;
      }
    }
  }
  return map;
}

module.exports = { parseAss, normText, heightOf };
