#!/usr/bin/env python3
"""Draws every Ringdown icon from one pixel bell. Run on a Mac: python3 scripts/brand-icons.py (needs Pillow and Xcode).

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
AMBER = (244, 180, 26, 255)
INK = (29, 26, 20, 255)
WHITE = (255, 255, 255, 255)
BLACK = (0, 0, 0, 255)
CLEAR = (0, 0, 0, 0)
# x, y, width, height in an 8 by 8 square: top, shoulders, body, rim, clapper.
BELL = [(3, 0, 2, 1), (2, 1, 4, 1), (1, 2, 6, 3), (0, 5, 8, 1), (3, 7, 2, 1)]


def bell(size, color, ground=CLEAR, share=0.5625):
    """The bell centred on a square, its pixels kept whole."""
    image = Image.new("RGBA", (size, size), ground)
    draw = ImageDraw.Draw(image)
    cell = max(1, round(size * share / 8))
    start = (size - cell * 8) // 2
    for x, y, w, h in BELL:
        left, top = start + x * cell, start + y * cell
        draw.rectangle((left, top, left + w * cell - 1, top + h * cell - 1), fill=color)
    return image


def tile(size, inset=0.0, share=0.6667, shadow=False):
    """A rounded amber tile with the bell, drawn large and scaled down so the corners stay smooth."""
    big = 4 * size
    side = round(size * (1 - 2 * inset))
    image = Image.new("RGBA", (big, big), CLEAR)
    edge = round(big * inset)
    box = (edge, edge, big - edge - 1, big - edge - 1)
    radius = round((big - 2 * edge) * 0.2237)
    if shadow:
        ImageDraw.Draw(image).rounded_rectangle((box[0], box[1] + big // 100, box[2], box[3] + big // 100), radius, fill=(0, 0, 0, 90))
        image = image.filter(ImageFilter.GaussianBlur(big / 90))
    ImageDraw.Draw(image).rounded_rectangle(box, radius, fill=AMBER)
    image = image.resize((size, size), Image.LANCZOS)
    mark = bell(side, INK, share=share)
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

    side = Image.new("RGB", (164, 314), AMBER[:3])
    mark = bell(96, INK, share=0.84)
    side.paste(mark, (34, 72), mark)
    font = ImageFont.truetype(str(next(Path("/System/Library/Fonts").glob("SFNSRounded.ttf"), "/System/Library/Fonts/Helvetica.ttc")), 22)
    ImageDraw.Draw(side).text((82, 204), "Ringdown", font=font, fill=INK[:3], anchor="mm")
    save(side, f"{icons}/installer-sidebar.bmp")

    save(tile(1024), "public/ringdown.png")
    # Only how light each spot is counts here: mono_chat.rs turns it into the menu bar's mask.
    save(bell(1024, WHITE), "src-tauri/macos/menu-bar.png")
    composer("src-tauri/macos/AppIcon.icon")
    with tempfile.TemporaryDirectory() as work:
        subprocess.run(["xcrun", "actool", ROOT / "src-tauri/macos/AppIcon.icon", "--compile", work, "--platform", "macosx",
                        "--minimum-deployment-target", "12.0", "--app-icon", "AppIcon",
                        "--output-partial-info-plist", os.path.join(work, "partial.plist")], check=True, stdout=subprocess.DEVNULL)
        shutil.copyfile(Path(work) / "Assets.car", ROOT / "src-tauri/macos/Assets.car")


def composer(folder):
    """An Icon Composer document: macOS and iOS add the shape and light themselves."""
    save(bell(1024, INK), f"{folder}/Assets/icon.png")
    path = ROOT / folder / "icon.json"
    icon = json.loads(path.read_text())
    icon["fill"] = {"solid": "extended-srgb:0.95686,0.70588,0.10196,1.00000"}
    path.write_text(json.dumps(icon, indent=2, separators=(",", " : ")) + "\n")


def phones():
    assets = "phone/ios/MonoCode/Assets.xcassets"
    save(bell(1024, INK, AMBER).convert("RGB"), f"{assets}/AppIcon.appiconset/icon-1024.png")
    save(bell(168, INK, AMBER, share=0.6667).convert("RGB"), f"{assets}/AppMark.imageset/app-mark@3x.png")

    old = "mobile/assets/images"
    save(bell(1024, INK, AMBER).convert("RGB"), f"{old}/icon.png")
    save(tile(48), f"{old}/favicon.png")
    save(Image.new("RGBA", (512, 512), AMBER), f"{old}/android-icon-background.png")
    save(bell(512, INK, share=0.44), f"{old}/android-icon-foreground.png")
    save(bell(432, WHITE, share=0.44), f"{old}/android-icon-monochrome.png")
    save(bell(456, AMBER, share=0.98), f"{old}/splash-icon.png")
    save(bell(1024, AMBER, share=0.72), f"{old}/monocode-mark.png")
    black = bell(512, BLACK, share=0.72)
    save(black, f"{old}/monocode-mark-black.png")
    # The inverse is everything around the mark.
    inverse = Image.new("RGBA", (512, 512), BLACK)
    inverse.putalpha(black.getchannel("A").point(lambda a: 255 - a))
    save(inverse, f"{old}/monocode-mark-inverse.png")
    composer("mobile/assets/app.icon")


if __name__ == "__main__":
    desktop()
    phones()
