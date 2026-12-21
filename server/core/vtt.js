'use strict';

/**
 * 文本字幕（WebVTT）后处理：时间轴平移 + 倍速压缩 + 「双语字幕」合并 + 行位置。
 *
 * 纯字符串处理（不碰 ffmpeg / 文件系统），方便单测。
 *
 * 为什么需要「合并」：
 * 双语字幕（ASS 两条同时间轴的 Dialogue、或 SRT 两个同时间的 block）经
 * ffmpeg → webvtt 之后会变成**两条时间完全相同的 cue**。而 Media3 的
 * SubtitlePainter 是逐条 cue 各自算 y 坐标画上去的，WebvttSubtitle 的自动
 * 上下叠放（line = -1、-2…）只在 cue 没有写 line 时才生效 —— 我们为了把字幕
 * 抬到画面 88% 处给每条 cue 都补了 line:88%，等于把自动叠放关掉了，
 * 于是两条 cue 落在同一个 y 上 → 完全重叠，谁也看不清。
 *
 * 所以这里把「同一条字幕的多个语言版本」合并成**一条多行 cue**：
 * StaticLayout 天然把多行文本上下排开，line:88% 依旧生效，双语各占一行。
 *
 * 判定条件（缺一不可，宁可不合也不乱合）：
 * - 起点几乎一致：|Δstart| ≤ 0.5s —— 同一句台词的不同语言版本同时出现；
 *   靠它断掉「一条长画面说明把后面好几条台词一路吞进同一组」的链式合并
 * - 重叠够多：重叠时长 ≥ 较短那条的 50% —— 前后相接的字幕取整毛刺不会误合并
 * - 长度同一量级：较长 ≤ 较短 × 3 —— 排除「30 秒的画面说明 + 2 秒台词」
 * - 一组最多 4 条 —— 中/英/日 三语足够，再多多半是误并
 *
 * 合并后的行序是**中文在上、译文在下**。不能照抄原文件里的 cue 顺序：双语
 * 字幕常见「原文在前、译文在后」的写法（英文在那条、中文在这条），按原顺序
 * 拼出来中文就跑到下面去了。所以合并后按「汉字占比」重排（orderBilingualLines）。
 *
 * 合并不完的怎么办：有「备注 / 同时说话」时同一时刻会出现好几块（时长差太多、
 * 起点也对不上，合并条件不成立），两块都拿 line:88% 还是会叠在同一处。
 * 而 Media3 的自动叠放（WebvttSubtitle：line = -1、-2…）只在 cue 没写 line 时
 * 才生效 —— 写了 line:88% 就全关了。所以最后还有一道 stackOverlappingCues：
 * 还有时间重叠的 cue，按先后从下往上用行号 line:-2、-6… 排开。
 */

const CUE_TIME = /^(\d{2}:\d{2}(?::\d{2})?\.\d{3})\s*-->\s*(\d{2}:\d{2}(?::\d{2})?\.\d{3})/;

/** 叠放时最下面那块的 line 行号基数：-2 → 块底 = 画面底往上 1 行（≈88% 那块的位置） */
const STACK_BASE_LINE = 2;

/** 重叠时长占「较短那条」的比例下限 */
const MERGE_OVERLAP_RATIO = 0.5;
/** 起点允许相差多少秒：同一句台词的不同语言版本起点几乎一致 */
const MERGE_START_TOLERANCE = 0.5;
/** 时长最多相差几倍：排除「长时间的画面说明 + 一句台词」这种误并 */
const MERGE_DURATION_RATIO = 3;
/** 一条 cue 最多并进几条记录（中/英/日 三语就够用了，再多多半是误并） */
const MAX_MERGE_CUES = 4;
/** 汉字（只代表意文字，**不含**假名与全角标点）：用来量「这一行有多中文」 */
const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;

/** 汉字占「非空白字符」的比例（0~1）：中文行≈1，英文行≈0（夹着全角标点也是 0） */
function hanRatio(line) {
  const chars = Array.from(String(line).replace(/\s+/g, ''));
  if (!chars.length) return 0;
  let n = 0;
  for (const ch of chars) if (HAN_RE.test(ch)) n++;
  return n / chars.length;
}

/** 假名：行里只要有假名，就是日文行（哪怕汉字占绝大多数） */
const KANA_RE = /[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f]/;

/**
 * 中文在上、译文在下：按「中文程度」从高到低稳定排序（分数相同保持原顺序）。
 * 只判「含不含 CJK 字符」是不够的：英文行里一旦出现全角标点（，！？（））或
 * 假名，就会被当成中文行，两行一起「算中文」→ 整组不重排 → 中文又跑到下面。
 * 分数 = 汉字占非空白字符的比例；含假名的行再乘 0.3（日文，排到中文后面）。
 * 所有行都不像中文（最高分 < 0.3）时不做任何改动。
 *
 * heights（可选）：源 ASS 里读出来的「每行本来该在的上下位置」（见 asspos.js）。
 * 有它就听作者的排版：高度大的在上；只有位置缺 / 都相同时才退回「按内容猜」。
 */
function orderBilingualLines(lines, heights) {
  if (lines.length < 2) return lines;
  if (heights) {
    const hs = lines.map((l) => lookupHeight(heights, l));
    if (hs.every((h) => h != null) && new Set(hs).size > 1) {
      return lines
        .map((line, i) => ({ line, i, h: hs[i] }))
        .sort((a, b) => b.h - a.h || a.i - b.i)
        .map((x) => x.line);
    }
  }
  const scored = lines.map((line, i) => ({ line, i, s: zhScore(line) }));
  if (Math.max(...scored.map((x) => x.s)) < 0.3) return lines; // 都不是中文行：保持原顺序
  return scored.sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.line);
}

/** 在 heights 里查这一行的位置分（查不到返回 null） */
function lookupHeight(heights, line) {
  const k = String(line).trim();
  if (!Object.prototype.hasOwnProperty.call(heights, k)) return null;
  const v = heights[k];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** 中文程度 0~1：汉字占比（不含假名），含假名的行按日文降权 */
function zhScore(line) {
  const r = hanRatio(line);
  return KANA_RE.test(line) ? r * 0.3 : r;
}

function tsToSec(ts) {
  const p = ts.split(':').map(Number);
  return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
}

function secToTs(sec) {
  const s = Math.max(0, sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = (s % 60).toFixed(3).padStart(6, '0');
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${rest}`;
}

/** 这条 cue 是否属于 group 所代表的「同一句字幕」 */
function shouldMerge(group, cue) {
  if (group.count >= MAX_MERGE_CUES) return false;
  if (Math.abs(cue.start - group.start) > MERGE_START_TOLERANCE) return false;
  const overlap = Math.min(group.end, cue.end) - Math.max(group.start, cue.start);
  if (overlap <= 0) return false;
  const shorter = Math.min(group.end - group.start, cue.end - cue.start);
  const longer = Math.max(group.end - group.start, cue.end - cue.start);
  if (shorter <= 0) return false;
  if (overlap < shorter * MERGE_OVERLAP_RATIO) return false;
  return longer <= shorter * MERGE_DURATION_RATIO;
}

/**
 * 合并时间重叠的 cue。已按 start 升序（同 start 保持原文件顺序）扫描：
 * 能并进当前组就扩时间 + 追加文本行，否则另起一组。
 * 文本行先去重，再按「中文在上、译文在下」重排（见 orderBilingualLines）。
 */
function mergeOverlappingCues(cues, heights) {
  if (cues.length < 2) return cues;
  // 只按 start 排；start 相同的**保持原文件顺序**（原文件通常是中文在前）。
  // 以前这里还拿 end 兜底，同 start 时结束早的排前面 → 双语行序被悄悄换掉，
  // 用户看到的「中文在下面」就是这么来的。
  const sorted = cues
    .map((c, i) => ({ c, i }))
    .sort((a, b) => a.c.start - b.c.start || a.i - b.i)
    .map((x) => x.c);
  const out = [];
  let cur = null;
  for (const c of sorted) {
    if (cur && shouldMerge(cur, c)) {
      cur.start = Math.min(cur.start, c.start);
      cur.end = Math.max(cur.end, c.end);
      cur.count += 1;
      for (const line of c.text) {
        if (!cur.text.includes(line)) cur.text.push(line);
      }
      continue;
    }
    if (cur) out.push(finishGroup(cur, heights));
    cur = { id: c.id.slice(), start: c.start, end: c.end, count: 1, settings: c.settings.slice(), text: c.text.slice() };
  }
  if (cur) out.push(finishGroup(cur, heights));
  return out;
}

/** 合并过的组（count>1）才重排行序；本来就多行的单条 cue 不动 */
function finishGroup(group, heights) {
  if (group.count > 1) group.text = orderBilingualLines(group.text, heights);
  return group;
}

/**
 * 合并完还有时间重叠的 cue（备注 / 同时说话 / 多于 4 条…）→ 按从下往上叠放。
 *
 * 位置用 line 的**行号**写法（line:-2、line:-6…，Cue.LINE_TYPE_NUMBER）而不是百分比：
 * SubtitlePainter 对行号是 `textTop = (line + 1) * firstLineHeight + parentBottom - textHeight`，
 * 也就是「块底 = 画面底往上 (line + 1) 行」，行高是画的时候实测的、不用猜
 * （line:-1 贴底，line:-2 上面留一行，≈ line:88% 的位置）。
 * 同一时间簇里的块都用行号，彼此间距就是实打实的行高。
 *
 * 只有「孤零零、不和别人撞」的 cue 才继续用 line:88%（原本的表现，不动）。
 */
function stackOverlappingCues(cues) {
  const n = cues.length;
  for (let i = 0; i < n; i++) {
    const c = cues[i];
    c.lines = Math.max(1, c.text.filter((l) => String(l).trim() !== '').length);
    c.rowsBelow = 0;
    c.stacked = false;
  }
  for (let i = 0; i < n; i++) {
    const c = cues[i];
    for (let j = 0; j < n; j++) {
      if (j === i) continue;
      if (cues[j].start < c.end && c.start < cues[j].end) {
        c.stacked = true;
        if (j < i) c.rowsBelow = Math.max(c.rowsBelow, cues[j].rowsBelow + cues[j].lines);
      }
    }
  }
  return cues;
}

/**
 * 把一段 VTT 的时间轴平移 `delta` 秒，并给每条 cue 标 `line:<pct>%`。
 *
 * 时间轴关系：`t_流时间 = t_文件时间 + (分片起点 - 流起点)`。
 * - 整轨缓存（分片起点 = 0）+ 流起点 682.6s → delta = -682.6（字幕减掉已过去的部分）；
 * - 窗口缓存（分片起点 600）+ 流起点 100s → delta = +500（字幕要往后推）。
 *
 * 服务端每次 seek 都重启 ffmpeg，新 HLS 流从 0 开始；而字幕 cue 是原片绝对时间。
 * 这里统一平移 + 丢掉已经过去的 cue —— 纯内存字符串处理（毫秒级），
 * 所以 seek 之后字幕是**立刻**跟上，不再需要等 ffmpeg 重新抽一遍。
 *
 * speed：倍速会话的输出流时间轴被压缩（ffmpeg setpts/ATempo，
 * 原片第 T 秒的内容出现在新流的 T/speed 秒处），cue 必须同样缩放：
 * t' = (t - start) / speed。客户端在字幕 URL 上带 &speed=（applySpeed 后重挂）。
 *
 * 时间重叠的双语 cue 会合并成一条多行 cue（见文件顶部说明）。
 *
 * heights：源 ASS 里的「每行默认上下位置」（asspos.parseAss 的结果），可选；
 * 有了它，合并后的行序听字幕作者的排版，不再只看内容猜。
 */
function rebaseVtt(text, delta, linePercent, speed = 1, heights = null) {
  const sp = Number(speed) > 0 ? Number(speed) : 1;
  const blocks = text.replace(/^\uFEFF/, '').split(/\r?\n\r?\n/);
  const cues = [];
  for (let i = 1; i < blocks.length; i++) {
    const b = blocks[i].trim();
    if (!b) continue;
    const lines = b.split(/\r?\n/);
    const tIdx = lines.findIndex((l) => /-->/.test(l));
    if (tIdx < 0) continue;
    const m = CUE_TIME.exec(lines[tIdx]);
    if (!m) continue;
    // 先平移到流时间轴，再按倍速压缩（speed=1 时除法为恒等，不影响正常播放）
    let start = (tsToSec(m[1]) + delta) / sp;
    let end = (tsToSec(m[2]) + delta) / sp;
    if (end <= 0) continue; // 整条已在流起点之前：丢弃
    if (start < 0) start = 0;
    if (end < start + 0.05) end = start + 0.05;
    // 原有 cue 设置（如 align/position）保留，只补 / 覆盖 line
    const settings = lines[tIdx].slice(m[0].length).trim();
    const keep = settings.split(/\s+/).filter((x) => x && !x.startsWith('line:'));
    cues.push({
      id: lines.slice(0, tIdx),
      start,
      end,
      settings: keep,
      text: lines.slice(tIdx + 1)
    });
  }

  const merged = mergeOverlappingCues(cues, heights);
  if (linePercent) stackOverlappingCues(merged);
  const out = [blocks[0] || 'WEBVTT', ''];
  for (const c of merged) {
    const keep = c.settings.slice();
    if (c.stacked) keep.push(`line:-${STACK_BASE_LINE + c.rowsBelow}`);
    else if (linePercent) keep.push(`line:${linePercent}%`);
    const timeLine = `${secToTs(c.start)} --> ${secToTs(c.end)}${keep.length ? ' ' + keep.join(' ') : ''}`;
    out.push([...c.id, timeLine, ...c.text].join('\n'), '');
  }
  return out.join('\n');
}

module.exports = { rebaseVtt, mergeOverlappingCues, stackOverlappingCues, tsToSec, secToTs };
