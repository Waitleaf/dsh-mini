"""把一张插画转成终端可渲染的像素数据（src/art.ts）。

终端上用「半块字符」U+2580 承载两个像素：前景色画上半块，背景色透过下半块，
一格顶两格，48x48 的图像只占 48 列 x 24 行。

会同时生成 48 和 32 两档：终端行数不够时用小号，否则头像会把卡片顶出屏幕。

用法：
    python scripts/gen-art.py <图片路径>
"""

import base64
import sys

from PIL import Image, ImageDraw

SRC = sys.argv[1]
SIZES = [48, 32]


def cut_background(im: Image.Image) -> Image.Image:
    """从四周泛洪去白底。

    只从图像边缘往里填，角色内部的白色（围裙、头饰褶边）因为有深色描边
    挡着，不会被波及——这是白底立绘能直接用的关键。
    """
    im = im.convert("RGBA")
    w, h = im.size
    seeds = [(0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)]
    seeds += [(x, 0) for x in range(0, w, 8)] + [(x, h - 1) for x in range(0, w, 8)]
    seeds += [(0, y) for y in range(0, h, 8)] + [(w - 1, y) for y in range(0, h, 8)]
    for s in seeds:
        r, g, b, a = im.getpixel(s)
        if a and r > 235 and g > 235 and b > 235:
            ImageDraw.floodfill(im, s, (0, 0, 0, 0), thresh=28)
    return im


def square_headshot(im: Image.Image) -> Image.Image:
    """裁成正方形：横向按角色包围盒居中，纵向从头顶往下取。

    Q 版立绘的头占的高度不到一半，整只塞进 48x48 会糊成一团，
    所以只取头肩——头像的意义是「认得出是谁」。
    """
    box = im.getbbox()
    x0, y0, x1, y1 = box
    side = min(im.width, int((y1 - y0) * 0.78))
    cx = (x0 + x1) / 2
    left = max(0, min(im.width - side, cx - side / 2))
    top = max(0, y0 - side * 0.02)
    return im.crop((int(left), int(top), int(left + side), int(top + side)))


def to_pixels(im: Image.Image, size: int) -> Image.Image:
    # 先缩到 size-4 再放进画布：贴边的角色在终端里像被框住，留点呼吸空间更像头像
    inner = size - 4
    small = im.resize((inner * 6, inner * 6), Image.LANCZOS).resize((inner, inner), Image.LANCZOS)
    px = small.load()
    for y in range(inner):
        for x in range(inner):
            r, g, b, a = px[x, y]
            px[x, y] = (r, g, b, 255) if a >= 110 else (0, 0, 0, 0)

    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    canvas.paste(small, ((size - inner) // 2, (size - inner) // 2))
    return canvas


def ts_block(name: str, im: Image.Image) -> str:
    size = im.width
    b64 = base64.b64encode(im.tobytes()).decode()
    chunks = [b64[i : i + 96] for i in range(0, len(b64), 96)]
    body = "\n".join(f"    '{c}'," for c in chunks)
    return f"""export const {name}: Art = {{
  w: {size},
  h: {size},
  pixels: Buffer.from(
  [
{body}
  ].join(''),
    'base64',
  ),
}};
"""


def preview(im: Image.Image, path: str) -> None:
    """按终端最终观感出图：黑底、每格上下两像素、无抗锯齿。"""
    s = 12
    W = im.width
    H = im.height
    out = Image.new("RGB", (W * s, H * s), (12, 12, 14))
    px, op = im.load(), out.load()
    for y in range(H):
        for x in range(W):
            r, g, b, a = px[x, y]
            if a == 0:
                continue
            for dy in range(s):
                for dx in range(s):
                    op[x * s + dx, y * s + dy] = (r, g, b)
    out.save(path)


if __name__ == "__main__":
    base = square_headshot(cut_background(Image.open(SRC)))
    imgs = {size: to_pixels(base, size) for size in SIZES}

    head = f"""/**
 * 鲸鱼娘像素图（由 scripts/gen-art.py 生成，勿手改）。
 *
 * 数据是 RGBA 原始字节的 base64。终端把上下两个像素合成一个「半块字符」
 * 渲染，所以 w x w 的图像占 w 列 x w/2 行。
 *
 * 生成 {len(SIZES)} 档：终端行数够用大图，不够时换小图，避免头像把信息卡顶出屏幕。
 */
export interface Art {{
  w: number;
  h: number;
  pixels: Buffer;
}}
"""
    body = "\n".join(ts_block(f"ART_{s}", imgs[s]) for s in SIZES)
    open("dsh-mini/src/art.ts", "w", encoding="utf-8").write(head + "\n" + body)

    for size in SIZES:
        preview(imgs[size], f"photo/whale-{size}-preview.png")
    print("ok", {s: f"{s}x{s}" for s in SIZES})
