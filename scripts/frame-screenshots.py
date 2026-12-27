# /// script
# requires-python = ">=3.11"
# dependencies = ["pillow>=11", "fonttools[woff]>=4.55", "numpy>=2"]
# ///
"""Run with uv run scripts/frame-screenshots.py ios/build/screenshots.
Supply native PNG captures under raw/iphone and raw/ipad. Pass --tour to update the README and website too.
"""

import argparse
import io
import subprocess
from functools import cache
from pathlib import Path
from zipfile import ZipFile

import numpy as np
from fontTools.ttLib import TTFont
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "cloud/assets"
SIZES = {"iphone": (1320, 2868), "ipad": (2064, 2752)}
# Source name, feature, and the two lines of each headline.
SCENES = [
    ("markup", "Markup", "Show your agent", "what to change."),
    ("compare", "Yay/Nay", "Compare designs", "side by side."),
    ("preview", "Live previews", "Try the build", "on your {device}."),
    ("notes", "Notes", "Send feedback", "with screenshots."),
    ("decision", "Yay/Nay", "Give an answer", "with a swipe."),
    ("copy", "Copy · Self-hosted", "See the edit.", "Read the reason."),
    ("inbox", "Inbox", "Every preview", "in one place."),
]


@cache
def typeface(stem):
    # Reuse the OFL typefaces from slipway.link without installing system fonts.
    font = TTFont(ASSETS / (stem + ".woff2"))
    font.flavor = None
    data = io.BytesIO()
    font.save(data)
    return data.getvalue()


def face(stem, size):
    return ImageFont.truetype(io.BytesIO(typeface(stem)), size)


def headline(draw, text, y, width, size, italic=False):
    style = "italic" if italic else "normal"
    font = face("instrument-serif-latin-400-" + style, size)
    size = min(size, round(size * width * 0.88 / font.getlength(text)))
    font = font.font_variant(size=size)
    color = "#80eff2" if italic else "#fff9ec"
    draw.text((width / 2, y), text, color, font, anchor="ms")


def overline(draw, label, y, width, size):
    font = face("dm-sans-latin-wght-normal", size)
    font.set_variation_by_name("Bold")
    letters = label.upper()
    gap = size * 0.18
    start = (width - sum(font.getlength(c) for c in letters) - gap * (len(letters) - 1)) / 2
    x = start
    for letter in letters:
        draw.text((x, y), letter, "#c2dae6", font, anchor="lm")
        x += font.getlength(letter) + gap
    for a, b in [(start - 101, start - 34), (width - start + 34, width - start + 101)]:
        draw.line((a, y, b, y), "#548498", width=2)


@cache
def sea(width, height):
    # Light on the water at the screen edges, with a pair of faint lines like contours on a chart.
    y, x = np.mgrid[0:height:4, 0:width:4].astype("f")
    x, y = x / width, y / height
    rgb = np.zeros((*x.shape, 3), dtype="f") + [4, 13, 27]
    for cx, cy, rx, ry, color in [(1.05, 0.32, 0.5, 0.3, [0, 63, 83]),
                                   (0, 0.73, 0.55, 0.32, [4, 64, 87]),
                                   (0.32, 0.16, 0.48, 0.21, [4, 22, 38])]:
        distance = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2
        rgb += np.exp(-distance[:, :, None]) * color
    bg = Image.fromarray(rgb.astype("uint8")).resize((width, height), Image.Resampling.BICUBIC)
    lines = Image.new("L", (width * 2, height * 2))
    draw = ImageDraw.Draw(lines)
    for cx, cy, r in [(1.28, 0.38, 0.35), (-0.35, 0.65, 0.44)]:
        for i in range(13):
            radius = width * r + 29 * i
            draw.ellipse(((cx * width - radius) * 2, (cy * height - radius) * 2,
                          (cx * width + radius) * 2, (cy * height + radius) * 2),
                         outline=42 - i * 3, width=3)
    bg.paste("#93e8fc", mask=lines.resize(bg.size, Image.Resampling.LANCZOS))
    return bg


def frame(screen, device, category, first, second):
    w, h = screen.size
    ipad = device == "ipad"
    out = sea(w, h).copy()
    draw = ImageDraw.Draw(out)
    top, bottom, radius = (516, 94, 58) if ipad else (536, 93, 140)
    overline(draw, category, 85, w, 37 if ipad else 34)
    headline(draw, first, 260, w, 166 if ipad else 154)
    headline(draw, second.format(device="iPad" if ipad else "phone"), 410, w, 170 if ipad else 156, italic=True)
    sh = h - top - bottom
    sw = round(w * sh / h)
    x = (w - sw) // 2

    def silhouette(inset):
        k = 2
        mask = Image.new("L", (w * k, h * k))
        bounds = (x - inset, top - inset, x + sw + inset - 1, top + sh + inset - 1)
        ImageDraw.Draw(mask).rounded_rectangle([n * k for n in bounds], k * (radius + inset), fill=255)
        return mask.resize(out.size, Image.Resampling.LANCZOS)

    edge = silhouette(22)
    shadow = edge.filter(ImageFilter.GaussianBlur(40)).point(lambda n: n * 0.54)
    out.paste("#010617", mask=shadow)
    out.paste("#80a7b9", mask=edge)
    out.paste("#22394e", mask=silhouette(19))
    out.paste("#010611", mask=silhouette(13))
    mask = silhouette(0).crop((x, top, x + sw, top + sh))
    out.paste(screen.resize((sw, sh), Image.Resampling.LANCZOS), (x, top), mask)
    return out


def archives(directory, output):
    # PNGs are already compressed. Keep the same upload order in both sets and strip the simulator's
    # redundant alpha channel from the unframed exports without editing the original captures.
    output.mkdir(exist_ok=True, parents=True)
    with (ZipFile(output / "Slipway-App-Store.zip", "w") as framed,
          ZipFile(output / "Slipway-Unframed.zip", "w") as unframed):
        for device in SIZES:
            for i, (name, *_) in enumerate(SCENES, start=1):
                filename = f"{device}/{i:02}-{name}.png"
                framed.write(directory / "store" / filename, filename)
                with Image.open(directory / "raw" / device / (name + ".png")) as capture:
                    data = io.BytesIO()
                    capture.convert("RGB").save(data, "PNG")
                    unframed.writestr(filename, data.getvalue())


def render(directory, tour):
    for device, dims in SIZES.items():
        dest = directory / "store" / device
        dest.mkdir(parents=True, exist_ok=True)
        for i, (name, label, first, second) in enumerate(SCENES, start=1):
            if device == "ipad" and name == "notes":
                label, first, second = "Markup", "Pin a note", "to any detail."
            source = directory / "raw" / device / (name + ".png")
            with Image.open(source) as image:
                if image.size != dims:
                    raise ValueError(f"{source} must be {dims[0]} × {dims[1]}")
                if "A" in image.getbands() and image.getchannel("A").getextrema() != (255, 255):
                    raise ValueError(f"{source} has transparent pixels. Use an opaque full-screen capture.")
                screen = image.convert("RGB")
            poster = frame(screen, device, label, first, second)
            poster.save(dest / f"{i:02}-{name}.png")
            if not tour:
                continue
            if device == "iphone" and name in ("inbox", "markup", "notes", "compare", "copy"):
                slug = "iphone-" + ("yaynay" if name == "compare" else name)
                size = (540, 1174)
            elif device == "ipad" and name == "markup":
                slug, size = "ipad-inspector", (1100, 1467)
            else:
                continue
            scaled = screen.resize(size, Image.Resampling.LANCZOS)
            scaled.save(ASSETS / (slug + ".webp"), quality=89, method=6)
            if name != "copy":
                scaled.save(ROOT / "docs/assets" / (slug + ".png"), optimize=True)
    if tour:
        subprocess.run(["node", str(ROOT / "cloud/scripts/gen-assets.mjs")], check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--tour", action="store_true", help="Refresh README and website images")
    parser.add_argument("--archives", type=Path, help="Write framed and unframed ZIP files to this directory")
    args = parser.parse_args()
    render(args.directory, args.tour)
    if args.archives:
        archives(args.directory, args.archives)
