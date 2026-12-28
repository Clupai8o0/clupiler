#!/usr/bin/env python3
"""Draws every Clupiler icon from one pixel creature: three blocks of code going in, one worker out. Run on a Mac: python3 scripts/brand-icons.py (needs Pillow and Xcode).

The Android app's vector icons come from phone/app/generate-assets.mjs, and the page's from site/icon.svg.
"""
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parent.parent
TILE = (23, 23, 23, 255)
WHITE = (255, 255, 255, 255)
BLACK = (0, 0, 0, 255)
CLEAR = (0, 0, 0, 0)
GOLD = (232, 197, 71, 255)
COLORS = {"b": (125, 211, 252, 255), "r": (239, 141, 132, 255), "g": (74, 222, 128, 255), "#": GOLD}
# Ten cells wide. The eyes are holes, so they show whatever is behind.
CREATURE = [
    "bb..rr..gg",
    "bb..rr..gg",
    "..........",
    ".########.",
    "##########",
    "##.####.##",
    "##.####.##",
    "##########",
    ".########.",
]


def creature(size, color=None, ground=CLEAR, share=0.5625):
    """The creature centred on a square, its pixels kept whole. One colour if given, else its own four."""
    image = Image.new("RGBA", (size, size), ground)
    draw = ImageDraw.Draw(image)
    cell = max(1, round(size * share / 10))
    x0, y0 = (size - cell * 10) // 2, (size - cell * 9) // 2
    for y, row in enumerate(CREATURE):
        for x, key in enumerate(row):
            if key != ".":
                left, top = x0 + x * cell, y0 + y * cell
                draw.rectangle((left, top, left + cell - 1, top + cell - 1), fill=color or COLORS[key])
    return image


def tile(size, inset=0.0, share=0.6667, shadow=False):
    """A rounded dark tile with the creature, drawn large and scaled down so the corners stay smooth."""
    big = 4 * size
    side = round(size * (1 - 2 * inset))
    image = Image.new("RGBA", (big, big), CLEAR)
    edge = round(big * inset)
    box = (edge, edge, big - edge - 1, big - edge - 1)
    radius = round((big - 2 * edge) * 0.2237)
    if shadow:
        ImageDraw.Draw(image).rounded_rectangle((box[0], box[1] + big // 100, box[2], box[3] + big // 100), radius, fill=(0, 0, 0, 90))
        image = image.filter(ImageFilter.GaussianBlur(big / 90))
    ImageDraw.Draw(image).rounded_rectangle(box, radius, fill=TILE)
    image = image.resize((size, size), Image.LANCZOS)
    mark = creature(side, share=share)
    image.alpha_composite(mark, ((size - side) // 2, (size - side) // 2))
    return image


def save(image, path, **options):
    target = ROOT / path
    target.parent.mkdir(parents=True, exist_ok=True)
    image.save(target, **options)


def desktop():
    icons = "src-tauri/icons"
    mac = lambda size: tile(size, inset=0.0977, share=0.6, shadow=True)
    save(mac(32), f"{icons}/32x32.png")
    save(mac(128), f"{icons}/128x128.png")
    save(mac(256), f"{icons}/128x128@2x.png")
    save(mac(256), f"{icons}/icon.png")
    for size in (30, 44, 71, 89, 107, 142, 150, 284, 310):
        save(tile(size), f"{icons}/Square{size}x{size}Logo.png")
    save(tile(50), f"{icons}/StoreLogo.png")
    sizes = (16, 24, 32, 48, 64, 128, 256)
    frames = [tile(size) for size in sizes]
    save(frames[-1], f"{icons}/icon.ico", sizes=[(s, s) for s in sizes], append_images=frames[:-1])
    with tempfile.TemporaryDirectory() as work:
        folder = Path(work) / "icon.iconset"
        folder.mkdir()
        for size in (16, 32, 128, 256, 512):
            mac(size).save(folder / f"icon_{size}x{size}.png")
            mac(size * 2).save(folder / f"icon_{size}x{size}@2x.png")
        subprocess.run(["iconutil", "-c", "icns", folder, "-o", ROOT / icons / "icon.icns"], check=True)

    side = Image.new("RGB", (164, 314), TILE[:3])
    mark = creature(96, share=0.84)
    side.paste(mark, (34, 72), mark)
    font = ImageFont.truetype(str(next(Path("/System/Library/Fonts").glob("SFNSRounded.ttf"), "/System/Library/Fonts/Helvetica.ttc")), 22)
    ImageDraw.Draw(side).text((82, 204), "Clupiler", font=font, fill=WHITE[:3], anchor="mm")
    save(side, f"{icons}/installer-sidebar.bmp")

    save(tile(1024), "public/clupiler.png")
    # Only how light each spot is counts here: mono_chat.rs turns it into the menu bar's mask.
    save(creature(1024, WHITE), "src-tauri/macos/menu-bar.png")
    composer("src-tauri/macos/AppIcon.icon")
    with tempfile.TemporaryDirectory() as work:
        subprocess.run(["xcrun", "actool", ROOT / "src-tauri/macos/AppIcon.icon", "--compile", work, "--platform", "macosx",
                        "--minimum-deployment-target", "12.0", "--app-icon", "AppIcon",
                        "--output-partial-info-plist", os.path.join(work, "partial.plist")], check=True, stdout=subprocess.DEVNULL)
        shutil.copyfile(Path(work) / "Assets.car", ROOT / "src-tauri/macos/Assets.car")


def composer(folder):
    """An Icon Composer document: macOS and iOS add the shape and light themselves."""
    save(creature(1024), f"{folder}/Assets/icon.png")
    path = ROOT / folder / "icon.json"
    icon = json.loads(path.read_text())
    icon["fill"] = {"solid": "extended-srgb:0.09020,0.09020,0.09020,1.00000"}
    path.write_text(json.dumps(icon, indent=2, separators=(",", " : ")) + "\n")


def phones():
    assets = "phone/ios/MonoCode/Assets.xcassets"
    save(creature(1024, ground=TILE).convert("RGB"), f"{assets}/AppIcon.appiconset/icon-1024.png")
    save(creature(168, ground=TILE, share=0.6667).convert("RGB"), f"{assets}/AppMark.imageset/app-mark@3x.png")

    old = "mobile/assets/images"
    save(creature(1024, ground=TILE).convert("RGB"), f"{old}/icon.png")
    save(tile(48), f"{old}/favicon.png")
    save(Image.new("RGBA", (512, 512), TILE), f"{old}/android-icon-background.png")
    save(creature(512, share=0.44), f"{old}/android-icon-foreground.png")
    save(creature(432, WHITE, share=0.44), f"{old}/android-icon-monochrome.png")
    save(creature(456, share=0.98), f"{old}/splash-icon.png")
    save(creature(1024, share=0.72), f"{old}/monocode-mark.png")
    black = creature(512, BLACK, share=0.72)
    save(black, f"{old}/monocode-mark-black.png")
    # The inverse is everything around the mark.
    inverse = Image.new("RGBA", (512, 512), BLACK)
    inverse.putalpha(black.getchannel("A").point(lambda a: 255 - a))
    save(inverse, f"{old}/monocode-mark-inverse.png")
    composer("mobile/assets/app.icon")


if __name__ == "__main__":
    desktop()
    phones()
