'use strict';
// VTT 后处理单测：双语字幕合并 / 时间轴平移 / 倍速 / line 注入。
// 纯函数单测，不依赖 ffmpeg 与服务器：node tools/vtt-test.js
const { rebaseVtt, mergeOverlappingCues } = require('../server/core/vtt');

let pass = 0, fail = 0;
function check(name, cond) {
  if (cond) { pass++; console.log(`  ok    ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}`); }
}
const countCues = (vtt) => (vtt.match(/-->/g) || []).length;
const vtt = (...lines) => lines.join('\n');

// ffmpeg 从双语 ASS 转出来的真实 VTT：同时间轴的 cue 是两条独立 cue（0 秒设置）
const BILINGUAL_TWO_CUES = vtt(
  'WEBVTT', '',
  '00:01.000 --> 00:04.000', '这是中文字幕', '',
  '00:01.000 --> 00:04.000', 'This is English subtitle', '',
  '00:05.000 --> 00:08.000', '第二句中文', 'Second line in same event', ''
);

console.log('== 双语字幕（同时间的两条 cue）合并成一条多行 cue ==');
{
  const out = rebaseVtt(BILINGUAL_TWO_CUES, 0, 88, 1);
  check('2 条 cue 合并后只剩 2 条（时间重叠的那两条并成 1 条）', countCues(out) === 2);
  check(
    '中英两行落在同一条 cue 里',
    out.includes('00:00:01.000 --> 00:00:04.000 line:88%\n这是中文字幕\nThis is English subtitle')
  );
  check('中文在上、英文在下', out.indexOf('这是中文字幕') < out.indexOf('This is English subtitle'));
  check('每条 cue 只带一个 line:88%', (out.match(/line:88%/g) || []).length === 2);
  check('原本就是多行的 cue 不变', out.includes('00:00:05.000 --> 00:00:08.000 line:88%\n第二句中文\nSecond line in same event'));
  check('以 WEBVTT 开头', out.startsWith('WEBVTT'));
}

console.log('== 行序：中文在上、译文在下 ==');
{
  // 有些双语字幕是「原文（英文）在前、中文在后」，合并后中文必须排到上面
  const enFirst = vtt('WEBVTT', '',
    '00:01.000 --> 00:04.000', 'This is English subtitle', '',
    '00:01.000 --> 00:04.000', '这是中文字幕', '');
  check('原文件英文在前 → 合并后中文在上',
    rebaseVtt(enFirst, 0, 88, 1).includes('line:88%\n这是中文字幕\nThis is English subtitle'));
}
{
  // 本来就是一条多行 cue 的（没参与合并）不动行序
  const single = vtt('WEBVTT', '', '00:01.000 --> 00:04.000', 'English line', '中文行');
  check('单条多行 cue 不重排行序',
    rebaseVtt(single, 0, 88, 1).includes('line:88%\nEnglish line\n中文行'));
}
{
  // 英文行里带全角标点（，！？（））不能被当「中文行」：以前 CJK 判定只看有没有
  // CJK 字符，两边都算中文 → 不重排 → 中文仍然在下面
  const fullwidth = vtt('WEBVTT', '',
    '00:01.000 --> 00:04.000', '这是中文字幕', '',
    '00:01.000 --> 00:04.000', 'Hello，world！This is English.', '');
  check('英文行带全角标点 → 仍中文在上',
    rebaseVtt(fullwidth, 0, 88, 1).includes('line:88%\n这是中文字幕\nHello，world！This is English.'));
}
{
  // 文件里中文在前、且中文比英文长（英文先结束）→ 不能因为按 end 排序把英文顶上去
  const cnFirstLong = vtt('WEBVTT', '',
    '00:01.000 --> 00:04.400', '这是中文字幕', '',
    '00:01.000 --> 00:04.000', 'This is English subtitle', '');
  check('同 start、英文先结束 → 仍中文在上',
    rebaseVtt(cnFirstLong, 0, 88, 1).includes('line:88%\n这是中文字幕\nThis is English subtitle'));
}
{
  // 中日双语：日文带假名（哪怕汉字很多）→ 仍中文在上
  const cnjp = vtt('WEBVTT', '',
    '00:01.000 --> 00:04.000', '日本語の字幕です', '',
    '00:01.000 --> 00:04.000', '这是中文字幕', '');
  check('中日双语（日文在前）→ 中文在上',
    rebaseVtt(cnjp, 0, 88, 1).includes('line:88%\n这是中文字幕\n日本語の字幕です'));
}
{
  // 日文行汉字多、假名少（日本国憲法第九条の規定）：汉字占比 0.91，仍不能让日文压过中文
  const cnjp2 = vtt('WEBVTT', '',
    '00:01.000 --> 00:04.000', '日本国憲法第九条の規定', '',
    '00:01.000 --> 00:04.000', '中文字幕', '');
  check('日文行汉字多、假名少 → 仍中文在上',
    rebaseVtt(cnjp2, 0, 88, 1).includes('line:88%\n中文字幕\n日本国憲法第九条の規定'));
}
{
  // 三语：中文在上，日文（汉字占比低一些）其次，英文最后
  const tri = vtt('WEBVTT', '',
    '00:01.000 --> 00:04.000', 'English', '',
    '00:01.000 --> 00:04.000', '日本語の字幕', '',
    '00:01.000 --> 00:04.000', '中文字幕', '');
  check('三语合并：中文、日文在前，英文在后',
    rebaseVtt(tri, 0, 88, 1).includes('line:88%\n中文字幕\n日本語の字幕\nEnglish'));
}

console.log('== 合并窗口 ==');
check('三语同时间 → 1 条 3 行',
  countCues(rebaseVtt(vtt('WEBVTT', '', '00:01.000 --> 00:02.000', 'A', '', '00:01.000 --> 00:02.000', 'B', '', '00:01.000 --> 00:02.000', 'C', ''), 0, 88)) === 1);
check('同时间同文本的两条 → 去重成 1 行',
  rebaseVtt(vtt('WEBVTT', '', '00:01.000 --> 00:02.000', 'X', '', '00:01.000 --> 00:02.000', 'X', ''), 0, 88).split('X').length === 2);
{
  const out = rebaseVtt(vtt('WEBVTT', '', '00:01.000 --> 00:04.000', '中文', '', '00:01.000 --> 00:04.500', 'English', ''), 0, 88);
  check('一条略长 → 合并后结束时间取较长的', countCues(out) === 1 && out.includes('00:00:01.000 --> 00:00:04.500'));
}
{
  // 前后相接（9% 重叠）不合并：取整毛刺不能把两句字幕粘起来
  const out = rebaseVtt(vtt('WEBVTT', '', '00:00.000 --> 00:10.000', 'A', '', '00:09.000 --> 00:12.000', 'B', ''), 0, 88);
  check('轻微重叠（<50%）不合并', countCues(out) === 2);
}
{
  // 合并后的组不再继续吞并下一条
  const out = rebaseVtt(vtt('WEBVTT', '',
    '00:00.000 --> 00:04.000', '中文', '',
    '00:00.000 --> 00:04.500', 'English', '',
    '00:04.300 --> 00:08.000', '下一句', ''), 0, 88);
  check('链式：合并后的组不吞并下一条', countCues(out) === 2);
}
{
  const cues = [
    { id: [], start: 0, end: 4, settings: [], text: ['A'] },
    { id: [], start: 0, end: 4, settings: [], text: ['B'] }
  ];
  check('mergeOverlappingCues 直接调用：2 条 → 1 条 2 行',
    mergeOverlappingCues(cues).length === 1 && mergeOverlappingCues(cues)[0].text.length === 2);
}

console.log('== 时间轴平移 delta ==');
check('delta=-4：10s→6s',
  rebaseVtt(vtt('WEBVTT', '', '00:00:10.000 --> 00:00:12.000', 'A', ''), -4, 0, 1)
    .includes('00:00:06.000 --> 00:00:08.000'));
check('delta=-20：整条已过去 → 丢弃',
  countCues(rebaseVtt(vtt('WEBVTT', '', '00:00:10.000 --> 00:00:12.000', 'A', ''), -20, 0, 1)) === 0);
check('start 被夹到 0',
  rebaseVtt(vtt('WEBVTT', '', '00:00:00.500 --> 00:00:03.000', 'A', ''), -1, 0, 1)
    .includes('00:00:00.000 --> 00:00:02.000'));
check('极短 cue 保底 0.05s',
  rebaseVtt(vtt('WEBVTT', '', '00:00:01.000 --> 00:00:01.010', 'A', ''), 0, 0, 1)
    .includes('00:00:01.000 --> 00:00:01.050'));

console.log('== 倍速 speed ==');
check('speed=2：10s→5s',
  rebaseVtt(vtt('WEBVTT', '', '00:00:10.000 --> 00:00:12.000', 'A', ''), 0, 0, 2)
    .includes('00:00:05.000 --> 00:00:06.000'));
check('speed 无效值(0) → 按 1 处理',
  rebaseVtt(vtt('WEBVTT', '', '00:00:10.000 --> 00:00:12.000', 'A', ''), 0, 0, 0)
    .includes('00:00:10.000 --> 00:00:12.000'));

console.log('== cue 设置 / 结构 ==');
{
  const out = rebaseVtt(vtt('WEBVTT', '', '00:00:01.000 --> 00:00:02.000 line:10% align:center', '字幕', ''), 0, 88, 1);
  check('原有 line: 被替换、其他设置保留', out.includes('--> 00:00:02.000 align:center line:88%'));
  check('不出现两个 line:', (out.match(/line:10%/g) || []).length === 0);
}
check('linePercent=0 时不注入 line:',
  !rebaseVtt(vtt('WEBVTT', '', '00:00:01.000 --> 00:00:02.000', '字幕', ''), 0, 0, 1).includes('line:'));
check('cue id 行保留',
  rebaseVtt(vtt('WEBVTT', '', 'cue-1', '00:00:01.000 --> 00:00:02.000', '字幕', ''), 0, 88, 1)
    .includes('cue-1\n00:00:01.000 --> 00:00:02.000 line:88%'));
check('NOTE 块被跳过且不产生 cue',
  countCues(rebaseVtt(vtt('WEBVTT', '', 'NOTE 这是注释', '', '00:00:01.000 --> 00:00:02.000', '字幕', ''), 0, 88, 1)) === 1);
check('带 BOM 的 VTT 正常处理',
  rebaseVtt('\uFEFF' + vtt('WEBVTT', '', '00:00:01.000 --> 00:00:02.000', '字幕', ''), 0, 88, 1)
    .startsWith('WEBVTT'));
check('CRLF 换行正常处理',
  countCues(rebaseVtt(vtt('WEBVTT', '', '00:00:01.000 --> 00:00:02.000', 'A', '', '00:00:01.000 --> 00:00:02.000', 'B', '').replace(/\n/g, '\r\n'), 0, 88, 1)) === 1);

console.log('== 误并防线（不是同一句字幕就别并） ==');
{
  // 「长画面说明 + 一句台词」：起点差 5s
  const out = rebaseVtt(vtt('WEBVTT', '',
    '00:00:00.000 --> 00:00:30.000', '固定说明文字', '',
    '00:00:05.000 --> 00:00:07.000', '台词', ''), 0, 88, 1);
  check('长说明 + 台词（起点差 5s）不合并', countCues(out) === 2);
}
{
  // 起点差 0.4s、时长一致：同一句字幕的两个语言版本，仍合并
  const out = rebaseVtt(vtt('WEBVTT', '',
    '00:00:01.000 --> 00:00:04.000', '中文', '',
    '00:00:01.400 --> 00:00:04.400', 'English', ''), 0, 88, 1);
  check('起点差 0.4s 的双语仍合并', countCues(out) === 1 && out.includes('中文\nEnglish'));
  check('合并后时间取并集', out.includes('00:00:01.000 --> 00:00:04.400'));
}
{
  // 起点相同但时长差 15 倍：超过 3 倍上限，不并
  const out = rebaseVtt(vtt('WEBVTT', '',
    '00:00:00.000 --> 00:00:30.000', '说明', '',
    '00:00:00.000 --> 00:00:02.000', '台词', ''), 0, 88, 1);
  check('起点相同但时长差 15 倍不合并', countCues(out) === 2);
}
{
  // 同时间 5 条：最多并 4 条，第 5 条另起一组
  const lines = ['WEBVTT', ''];
  for (const t of ['中', 'EN', '日本語', '한국어', 'Fifth']) {
    lines.push('00:00:01.000 --> 00:00:04.000', t, '');
  }
  check('同时间 5 条 → 一组最多 4 条', countCues(rebaseVtt(lines.join('\n'), 0, 88, 1)) === 2);
}
{
  // 链式：并掉近邻台词A 之后，不能再把后面的台词B 拖进同一组
  const out = rebaseVtt(vtt('WEBVTT', '',
    '00:00:00.000 --> 00:00:03.000', '说明', '',
    '00:00:00.000 --> 00:00:02.500', '台词A', '',
    '00:00:02.600 --> 00:00:05.000', '台词B', ''), 0, 88, 1);
  check('并掉近邻台词A 后不再把台词B 拖进同一组',
    countCues(out) === 2 && !out.includes('台词A\n台词B'));
}

console.log('== 位置优先：源 ASS 的 MarginV（ffmpeg 转 VTT 时丢了，回头读源文件）==');
{
  const two = vtt('WEBVTT', '',
    '00:01.000 --> 00:04.000', '这是中文字幕', '',
    '00:01.000 --> 00:04.000', 'This is English subtitle', '');
  const pos = { '这是中文字幕': 80, 'This is English subtitle': 20 };
  check('有位置 → 按位置排（中文在上）',
    rebaseVtt(two, 0, 88, 1, pos).includes('line:88%\n这是中文字幕\nThis is English subtitle'));
  // 作者把英文样式排在更高：听位置的，不再按内容猜
  const pos2 = { '这是中文字幕': 20, 'This is English subtitle': 80 };
  check('位置说英文在上 → 英文在上（不按内容猜）',
    rebaseVtt(two, 0, 88, 1, pos2).includes('line:88%\nThis is English subtitle\n这是中文字幕'));
  // 位置相同（同一样式）→ 退回按内容（汉字占比）
  const pos3 = { '这是中文字幕': 20, 'This is English subtitle': 20 };
  check('位置相同 → 退回按汉字占比（中文在上）',
    rebaseVtt(two, 0, 88, 1, pos3).includes('line:88%\n这是中文字幕\nThis is English subtitle'));
  const pos4 = { '这是中文字幕': 80 };
  check('位置表缺行 → 退回按内容',
    rebaseVtt(two, 0, 88, 1, pos4).includes('line:88%\n这是中文字幕\nThis is English subtitle'));
  // 中日：日文样式 MarginV 更高 → 日文在上
  const jp = vtt('WEBVTT', '',
    '00:01.000 --> 00:04.000', '这是中文字幕', '',
    '00:01.000 --> 00:04.000', '日本語の字幕です', '');
  check('中日：日文 MarginV 更高 → 日文在上',
    rebaseVtt(jp, 0, 88, 1, { '这是中文字幕': 20, '日本語の字幕です': 80 })
      .includes('line:88%\n日本語の字幕です\n这是中文字幕'));
}

console.log('== asspos.parseAss：从 ASS 源读位置 ==');
{
  const { parseAss } = require('../server/core/asspos');
  const ASS = [
    '[Script Info]', 'ScriptType: v4.00+', '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: CN,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,80,1',
    'Style: EN,Arial,36,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,20,1',
    '', '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Dialogue: 0,0:00:01.00,0:00:04.00,EN,,0,0,0,,This is English, with comma',
    'Dialogue: 0,0:00:01.00,0:00:04.00,CN,,0,0,0,,{\\an2}这是中文字幕',
    'Dialogue: 0,0:00:05.00,0:00:08.00,CN,,0,0,0,,{\\an8}顶部注释',
    ''
  ].join('\n');
  const m = parseAss(ASS);
  check('中文样式 MarginV 80 > 英文样式 20', m['这是中文字幕'] > m['This is English, with comma']);
  check('Dialogue 的 Text 里有逗号也切得对', typeof m['This is English, with comma'] === 'number');
  check('覆盖标签 {\\an2} 不进文本键', !!m['这是中文字幕']);
  check('\\an8 顶部对齐 → 分数最高', m['顶部注释'] > 1000);
}

console.log('== 叠放：合并完还重叠的块（备注 / 同时说话 / 多于 4 条）→ 行号从下往上排 ==');
{
  // 同一时刻 5 条（合并上限 4）：前 4 条并成一块，第 5 条另一块
  const five = vtt('WEBVTT', '',
    '00:01.000 --> 00:04.000', '甲', '',
    '00:01.000 --> 00:04.000', '乙', '',
    '00:01.000 --> 00:04.000', '丙', '',
    '00:01.000 --> 00:04.000', '丁', '',
    '00:01.000 --> 00:04.000', '戊', '');
  const out = rebaseVtt(five, 0, 88, 1);
  check('5 条同时间 → 2 块', countCues(out) === 2);
  check('下面那块用 line:-2（块底=画面底往上 1 行）', out.includes('line:-2\n'));
  check('上面那块用 line:-6（下面 4 行 + 基数 2）', out.includes('line:-6\n'));
  check('叠放时不再写 line:88%', !out.includes('line:88%'));
}
{
  // 长时间「备注」压着短台词：时长差 5 倍 → 不合并 → 两块叠放
  const note = vtt('WEBVTT', '',
    '00:01.000 --> 00:11.000', '♪ 背景音乐', '',
    '00:01.000 --> 00:03.000', '台词一句', '');
  const out = rebaseVtt(note, 0, 88, 1);
  check('备注 + 台词 2 块都保留（不硬并）', countCues(out) === 2);
  check('两块都用行号（-2 / -3，相邻不重叠）', out.includes('line:-2\n') && out.includes('line:-3\n'));
}
{
  // 不重叠的 cue 不动：仍是 line:88%
  const single = vtt('WEBVTT', '', '00:01.000 --> 00:04.000', '一句', '');
  check('不重叠 → 仍 line:88%', rebaseVtt(single, 0, 88, 1).includes('line:88%'));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
