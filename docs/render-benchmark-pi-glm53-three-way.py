"""Render the three-way GLM-5.3 Flash comparison from the accompanying JSON."""

import argparse
import json
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

SIZE = (2400, 1500)
BACKGROUND, PANEL, RULE = "#1f2634", "#262f3f", "#495568"
TEXT, MUTED, GOLD = "#f1f3f8", "#cad2df", "#fbe09c"
GREEN, PINK = "#b5eda0", "#ff91b5"
ARTIFACT = "benchmark-pi-glm53-three-way-0.1.5"


def find_font(selected, paths):
    if selected:
        return Path(selected)
    for candidate in map(Path, paths):
        if candidate.is_file():
            return candidate
    raise SystemExit("Provide a CJK sans font with --sans or a monospace font with --mono.")


def draw_chart(data, output, sans, mono):
    image = Image.new("RGB", SIZE, BACKGROUND)
    draw = ImageDraw.Draw(image)
    cjk = str(sans)
    display_index = 1 if sans.name == "Hiragino Sans GB.ttc" else 0
    title = ImageFont.truetype(cjk, 68, index=display_index)
    subtitle = ImageFont.truetype(cjk, 35)
    label = ImageFont.truetype(cjk, 35)
    heading = ImageFont.truetype(cjk, 36, index=display_index)
    number = ImageFont.truetype(str(mono), 36)
    note = ImageFont.truetype(cjk, 29)
    fine = ImageFont.truetype(cjk, 27)

    def word(value, x, y, font, color=TEXT, *, anchor="lm", bounds=(88, 2312)):
        left, top, right, bottom = draw.textbbox((x, y), value, font=font, anchor=anchor)
        assert bounds[0] <= left <= right <= bounds[1], (value, left, right, bounds)
        assert 36 <= top <= bottom <= 1462, (value, top, bottom)
        draw.text((x, y), value, font=font, fill=color, anchor=anchor)

    arms = data["arms"]
    ids = [arm["id"] for arm in arms]
    latest = ids == ["stock", "0.1.5", "0.1.6-default"]
    assert latest or ids == ["stock", "0.1.4", "0.1.5"]
    version = "0.1.6" if latest else "0.1.5"
    metrics = [arm["metrics"] for arm in arms]
    assert all(isinstance(values, dict) for values in metrics)
    setup = data["benchmark"]
    before, after = metrics[1:]
    count, checks = setup["taskCount"], setup["rubricChecks"]

    word(f"Pi Live Compact {version} 三组同题对照" if latest else "Pi Live Compact 三组同题对照", 90, 107, title, GOLD)
    word(f"{setup['modelLabel']}  ·  Pi {setup['piVersion']}  ·  WebUniverse 固定 {count} 题 / {checks} 项评分",
         90, 174, subtitle, MUTED)
    word("同一题序、夹具与评分器  ·  0.1.5 显式 20k，0.1.6 默认 48k  ·  最近 3 个工具轮保留" if latest else "同一题序、夹具与评分器  ·  插件 20,000 token 起切  ·  最近 3 个工具轮保留",
         90, 224, note, GREEN)
    draw.rounded_rectangle((80, 264, 2320, 1200), radius=24, fill=PANEL, outline=RULE, width=2)
    draw.rounded_rectangle((1743, 281, 2296, 1183), radius=13, fill="#2a3548")
    draw.line((114, 348, 2286, 348), fill="#657285", width=2)
    word("测评指标", 118, 311, heading, MUTED)
    anchors = (1141, 1710, 2268)
    columns = ((606, 1142), (1174, 1711), (1746, 2269))
    for index, arm in enumerate(arms):
        word(arm["label"], anchors[index], 311, heading, GOLD if index == 2 else MUTED,
             anchor="rm", bounds=columns[index])

    metrics_to_draw = [
        ("整题通过", "pass", lambda v: f"{v}/{count}", 1),
        ("Rubric", "rubricPassed", lambda v: f"{v}/{checks}   {v/checks:.1%}", 1),
        ("Reward", "reward", lambda v: f"{float(v):.4f}", 1),
        ("总墙钟", "wallMs", lambda v: f"{v/1000:,.3f} s", -1),
        ("平均 totalTokens", "contextAvg", lambda v: f"{v:,.1f}", -1),
        ("峰值 totalTokens", "contextMax", lambda v: f"{v:,}", -1),
        ("最终 totalTokens", "contextFinal", lambda v: f"{v:,}", -1),
        ("缓存读取 token", "cacheRead", lambda v: f"{v:,}", 0),
        ("未命中输入 token", "uncachedInput", lambda v: f"{v:,}", -1),
        ("缓存命中率", "cacheHit", lambda v: f"{v:.2%}", 1),
        ("实际小切", "realCuts", lambda v: f"{v:,}", 0),
        ("小切边界累计耗时", "cutBoundaryMs", lambda v: f"{v:,.1f} ms", -1),
        ("Pi 原生压缩", "nativeCompactions", lambda v: f"{v:,}", 0),
    ]
    groups = {2, 6, 9}
    for index, (name, key, format_value, direction) in enumerate(metrics_to_draw):
        y = 380 + index * 64
        word(name, 118, y, label, bounds=(112, 600))
        for j, values in enumerate(metrics):
            value = values[key]
            color = TEXT
            if j == 2 and direction:
                delta = direction * (float(after[key]) - float(before[key]))
                color = GREEN if delta > 0 else PINK if delta < 0 else TEXT
            word(format_value(value) if value is not None else "—", anchors[j], y, number,
                 MUTED if value is None else color, anchor="rm", bounds=columns[j])
        if index < len(metrics_to_draw) - 1:
            draw.line((114, y + 32, 2286, y + 32), fill="#566278" if index in groups else "#3c485d",
                      width=2 if index in groups else 1)

    draw.line((80, 1236, 2320, 1236), fill=RULE, width=2)
    for i, (ref_label, reference) in enumerate(((ids[1], before), ("原版 Pi", metrics[0]))):
        peak_delta = after["contextMax"] - reference["contextMax"]
        time_delta = (after["wallMs"] - reference["wallMs"]) / 1000
        cache_delta = (after["cacheHit"] - reference["cacheHit"]) * 100
        highlights = (f"{version} 对 {ref_label}    "
                      f"整题 {after['pass'] - reference['pass']:+d}"
                      f"   ·   Rubric {after['rubricPassed'] - reference['rubricPassed']:+d} 项"
                      f"   ·   峰值 {peak_delta:+,} token"
                      f"   ·   墙钟 {time_delta:+,.3f} s"
                      f"   ·   缓存命中 {cache_delta:+.2f} pp")
        word(highlights, 90, 1275 + i * 45, note, GOLD if i == 0 else MUTED)
    word("墙钟包含评分。上下文取自原始会话的 totalTokens。缓存命中率以缓存读取与未命中输入之和为分母。",
         90, 1380, fine, MUTED)
    word("每组完成 20 题、391 个评分项。小切次数取自实际写入的 context_edit。",
         90, 1425, fine, MUTED)
    image.save(output, optimize=True)


def main():
    here = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, default=here / f"{ARTIFACT}.json")
    parser.add_argument("--output", type=Path, default=here / f"{ARTIFACT}.png")
    parser.add_argument("--sans", help="CJK sans font path")
    parser.add_argument("--mono", help="Numeric monospace font path")
    args = parser.parse_args()
    sans = find_font(args.sans, ["/System/Library/Fonts/Hiragino Sans GB.ttc",
                                "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"])
    mono = find_font(args.mono, ["/System/Library/Fonts/Menlo.ttc",
                                "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"])
    draw_chart(json.loads(args.input.read_text()), args.output, sans, mono)


if __name__ == "__main__":
    main()
