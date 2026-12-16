#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""XiumBrowser 的图标与字标源图生成。

从 assets/src/icon.svg、icon-browser.svg 渲染出：
  assets/icon.png          应用图标源图（1024，透明底），再由 assets/generate.sh 派生全套尺寸
  assets/icon-browser.png  内核（profile 浏览器）图标，浅色底，便于在 Dock 里与主应用区分
  assets/logo.png          浅色背景用字标（1920x819，深色字）
  assets/logo-dark.png     深色背景用字标（1920x819，浅色字）
  desktop/src-tauri/icons/tray-template.png  macOS 菜单栏模板图标（36x36，即 18pt @2x，单色黑 + 透明）
渲染用 Chrome 无头模式（ImageMagick 自带的 SVG 渲染器会丢弧线与描边）。
"""
import pathlib
import subprocess
from PIL import Image, ImageDraw, ImageFont

here = pathlib.Path(__file__).resolve().parent
assets = here.parent


def render(svg: str, out: pathlib.Path, w: int = 1024, h: int = 1024) -> None:
    subprocess.run([str(here / "render.sh"), str(here / svg), str(out), str(w), str(h)], check=True)


render("icon.svg", assets / "icon.png")
render("icon-browser.svg", assets / "icon-browser.png")

# 菜单栏模板图标：先按 1024 渲染再缩到 36，直接渲染小尺寸时 Chrome 的抗锯齿偏糊
tray_big = assets / "tray-template-1024.tmp.png"
render("tray-template.svg", tray_big)
tray = assets.parent / "desktop" / "src-tauri" / "icons" / "tray-template.png"
Image.open(tray_big).convert("RGBA").resize((36, 36), Image.LANCZOS).save(tray)
tray_big.unlink()
print("wrote", tray)

# 字标：图标 + 文字，图标裁去四周透明边
icon = Image.open(assets / "icon.png").convert("RGBA")
icon = icon.crop(icon.getbbox()).resize((560, 560), Image.LANCZOS)
FONT = "/System/Library/Fonts/Supplemental/Avenir Next.ttc"
# 字号按可用宽度自适应：文字从 x=690 开始，右侧留 70 像素边距
size = 230
while True:
    font = ImageFont.truetype(FONT, size, index=2)  # Demi Bold
    if font.getlength("XiumBrowser") <= 1920 - 690 - 70:
        break
    size -= 4
for name, colour, accent in [("logo.png", (18, 20, 58), (91, 108, 255)), ("logo-dark.png", (238, 240, 255), (46, 211, 183))]:
    card = Image.new("RGBA", (1920, 819), (0, 0, 0, 0))
    card.paste(icon, (70, (819 - 560) // 2), icon)
    draw = ImageDraw.Draw(card)
    # 「Xium」用正文色，「Browser」用强调色，与图标两片切面呼应
    x, y = 690, 819 // 2
    draw.text((x, y), "Xium", font=font, fill=colour, anchor="lm")
    x += draw.textlength("Xium", font=font)
    draw.text((x, y), "Browser", font=font, fill=accent, anchor="lm")
    card = card.crop(card.getbbox())
    out = Image.new("RGBA", (1920, 819), (0, 0, 0, 0))
    out.paste(card, ((1920 - card.width) // 2, (819 - card.height) // 2), card)
    out.save(assets / name)
    print("wrote", assets / name)
