#!/usr/bin/env python3
"""从 src-tauri/icons/icon.png(256x256) 生成 Tauri 打包所需图标集。

生成（Linux 用 png，Windows 用 ico，macOS 用 icns；都随包提交，构建时无需 Python/Pillow）：
  src-tauri/icons/32x32.png
  src-tauri/icons/128x128.png
  src-tauri/icons/128x128@2x.png   (256x256, hicolor 的 @2 高清位)
  src-tauri/icons/icon.ico         (16,24,32,48,64,128,256 多尺寸)
  src-tauri/icons/icon.icns        (ic07..ic14 多尺寸 PNG chunk)

用法: python3 scripts/tauri/gen-icons.py [--check]
  --check 只校验现有图标是否齐全/尺寸正确，不写文件（CI/静态自检用）。
"""

import sys
import struct
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
ICON_DIR = ROOT / "src-tauri" / "icons"
SOURCE = ICON_DIR / "icon.png"

PNG_OUT = {
    "32x32.png": 32,
    "128x128.png": 128,
    "128x128@2x.png": 256,
}
ICO_SIZES = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
# icns 的 PNG chunk：type -> 像素尺寸
ICNS_CHUNKS = {
    "ic07": 128,
    "ic08": 256,
    "ic09": 512,
    "ic10": 1024,
    "ic11": 32,
    "ic12": 64,
    "ic13": 256,
    "ic14": 512,
}


def build_icns(src: Image.Image, dest: Path) -> None:
    chunks = b""
    for icns_type, size in ICNS_CHUNKS.items():
        if size > max(src.size):
            continue
        buf = _png_bytes(src, size)
        chunks += icns_type.encode("ascii") + struct.pack(">I", len(buf) + 8) + buf
    dest.write_bytes(b"icns" + struct.pack(">I", len(chunks) + 8) + chunks)


def _png_bytes(src: Image.Image, size: int) -> bytes:
    import io

    out = io.BytesIO()
    src.resize((size, size), Image.LANCZOS).save(out, format="PNG")
    return out.getvalue()


def check() -> int:
    bad = []
    if not SOURCE.exists():
        bad.append(f"缺少源图标 {SOURCE}")
        print("\n".join(bad))
        return 1
    for name, size in PNG_OUT.items():
        p = ICON_DIR / name
        if not p.exists():
            bad.append(f"缺少 {p.relative_to(ROOT)}")
            continue
        with Image.open(p) as im:
            if im.size != (size, size):
                bad.append(f"{p.relative_to(ROOT)} 尺寸 {im.size} != ({size},{size})")
    ico = ICON_DIR / "icon.ico"
    if not ico.exists():
        bad.append(f"缺少 {ico.relative_to(ROOT)}")
    icns = ICON_DIR / "icon.icns"
    if not icns.exists():
        bad.append(f"缺少 {icns.relative_to(ROOT)}")
    elif icns.read_bytes()[:4] != b"icns":
        bad.append(f"{icns.relative_to(ROOT)} 不是合法 icns")
    if bad:
        print("图标自检失败:\n" + "\n".join(" - " + b for b in bad))
        return 1
    print("图标自检通过: " + ", ".join(sorted(PNG_OUT) + ["icon.ico", "icon.icns"]))
    return 0


def main() -> int:
    if "--check" in sys.argv[1:]:
        return check()
    src = Image.open(SOURCE).convert("RGBA")
    print(f"源图标: {SOURCE} {src.size}")
    for name, size in PNG_OUT.items():
        dest = ICON_DIR / name
        src.resize((size, size), Image.LANCZOS).save(dest, format="PNG")
        print(f"写入 {dest.relative_to(ROOT)} ({size}x{size})")
    ico = ICON_DIR / "icon.ico"
    src.save(ico, format="ICO", sizes=ICO_SIZES)
    print(f"写入 {ico.relative_to(ROOT)} ({len(ICO_SIZES)} 个尺寸)")
    icns = ICON_DIR / "icon.icns"
    build_icns(src, icns)
    print(f"写入 {icns.relative_to(ROOT)} ({len(ICNS_CHUNKS)} 个尺寸)")
    return check()


if __name__ == "__main__":
    raise SystemExit(main())
