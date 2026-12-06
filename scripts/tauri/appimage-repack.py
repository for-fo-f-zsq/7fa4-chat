#!/usr/bin/env python3
"""重建 AppImage：保留原 ELF runtime 前缀，用 mksquashfs 重新压缩 AppDir。

Tauri(linuxdeploy) 产出的 AppImage 无法原地修改内部文件，所以打包脚本先
`--appimage-extract` 解包、替换 AppRun / 移动二进制、再用本脚本重组。

用法:
  python3 scripts/tauri/appimage-repack.py <原.AppImage> <AppDir 目录> <输出.AppImage>

依赖: mksquashfs (squashfs-tools)，非 root 亦可（用 -all-root 保证解包后权限一致）。
"""

import os
import shutil
import subprocess
import sys
import tempfile

VALID_BLOCK_SIZES = {4096, 8192, 16384, 32768, 65536, 131072, 262144, 524288, 1048576}


def _valid_superblock(data: bytes, idx: int) -> bool:
    """校验 idx 处是否真是 squashfs 4.0 超级块（避免 ELF 里偶然的 hsqs 字节）。"""
    if idx + 96 > len(data) or data[idx:idx + 4] != b"hsqs":
        return False
    block_size = int.from_bytes(data[idx + 12:idx + 16], "little")
    compression = int.from_bytes(data[idx + 20:idx + 22], "little")
    major = int.from_bytes(data[idx + 28:idx + 30], "little")
    minor = int.from_bytes(data[idx + 30:idx + 32], "little")
    if block_size not in VALID_BLOCK_SIZES or compression > 6:
        return False
    return major == 4 and minor == 0 and idx > 4096


def find_squashfs_offset(path: str) -> int:
    """在 AppImage 里定位 squashfs 起始偏移。

    linuxdeploy/AppImageKit 打出的 runtime 前缀长度不保证 4K 对齐（实例：
    tauri AppImage 的 hsqs 在 193728 字节处），所以不能只看对齐位置；
    这里逐个候选位置用超级块字段校验。
    """
    size = os.path.getsize(path)
    with open(path, "rb") as f:
        data = f.read()
    pos = 1  # 跳过位置的 0（ELF magic 不可能是 hsqs，但保持从 1 开始）
    while True:
        idx = data.find(b"hsqs", pos)
        if idx < 0:
            raise SystemExit(f"{path}: 未找到 squashfs 魔数(hsqs)")
        if _valid_superblock(data, idx):
            return idx
        pos = idx + 1


def main() -> int:
    if len(sys.argv) not in (4, 5):
        print(__doc__)
        return 2
    src, appdir, out = sys.argv[1], sys.argv[2], sys.argv[3]
    # 第 4 个参数: "gzip"(默认) 或 "xz:<block>"，xz 压缩率更高（AppImage runtime 支持 xz）
    comp = sys.argv[4] if len(sys.argv) == 5 else "gzip"
    if comp.startswith("xz"):
        sqfs_opts = ["-comp", "xz", "-b", "256K"]
    else:
        sqfs_opts = ["-comp", "gzip"]
    for p in (src, appdir):
        if not os.path.exists(p):
            raise SystemExit(f"不存在: {p}")
    if shutil.which("mksquashfs") is None:
        raise SystemExit("缺少 mksquashfs（apt install squashfs-tools）")

    offset = find_squashfs_offset(src)
    with open(src, "rb") as f:
        runtime = f.read(offset)
    if runtime[:4] != b"\x7fELF":
        raise SystemExit(f"{src}: runtime 前缀不是 ELF（偏移 {offset}）")

    tmp = tempfile.NamedTemporaryFile(prefix="7fa4-sqfs-", suffix=".squashfs", delete=False)
    tmp.close()
    try:
        subprocess.run(
            [
                "mksquashfs",
                appdir,
                tmp.name,
                *sqfs_opts,
                "-noappend",
                "-no-xattrs",
                "-all-root",
                "-no-progress",
            ],
            check=True,
        )
        with open(out, "wb") as o:
            o.write(runtime)
            with open(tmp.name, "rb") as s:
                shutil.copyfileobj(s, o)
        os.chmod(out, 0o755)
        print(
            "repack: runtime=%dB squashfs=%dB output=%dB offset=%d"
            % (offset, os.path.getsize(tmp.name), os.path.getsize(out), offset)
        )
    finally:
        try:
            os.unlink(tmp.name)
        except OSError:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
