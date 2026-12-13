# 将 QQ 表情（APNG 动图 / PNG 静态）转码为项目使用的 AVIF（Pillow）。
# 用法：python scripts/data/convert-qqface-avif.py [质量] [并发数]
# 输入：.tmp/qqface-convert.json（由 scripts/data/build-qqface.mjs 生成）
# 输出：public/qqface/<file>
import json
import os
import sys
import time
from concurrent.futures import ProcessPoolExecutor

from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT_DIR = os.path.join(ROOT, 'public', 'qqface')
QUALITY = int(sys.argv[1]) if len(sys.argv) > 1 else 60
WORKERS = int(sys.argv[2]) if len(sys.argv) > 2 else 4


def convert(item):
    src, out = item['src'], os.path.join(OUT_DIR, item['file'])
    try:
        im = Image.open(src)
        frames = getattr(im, 'n_frames', 1)
        if frames > 1:
            durations = []
            imgs = []
            for i in range(frames):
                im.seek(i)
                durations.append(int(im.info.get('duration', 100)) or 100)
                imgs.append(im.convert('RGBA').copy())
            imgs[0].save(out, format='AVIF', save_all=True, append_images=imgs[1:],
                         duration=durations, loop=0, quality=QUALITY, speed=6)
        else:
            im.convert('RGBA').save(out, format='AVIF', quality=QUALITY, speed=6)
        return (item['file'], True, os.path.getsize(out))
    except Exception as exc:  # noqa: BLE001
        return (item['file'], False, str(exc))


def main():
    with open(os.path.join(ROOT, '.tmp/qqface-convert.json'), encoding='utf-8') as fh:
        items = json.load(fh)
    os.makedirs(OUT_DIR, exist_ok=True)
    # 清掉旧表情文件，保证“完全替换”
    for name in os.listdir(OUT_DIR):
        if name.endswith('.avif'):
            os.remove(os.path.join(OUT_DIR, name))
    started = time.time()
    ok = fail = 0
    total = 0
    with ProcessPoolExecutor(max_workers=WORKERS) as pool:
        for idx, (fid, success, detail) in enumerate(pool.map(convert, items), 1):
            if success:
                ok += 1
                total += detail
            else:
                fail += 1
                print(f'FAIL {fid}: {detail}')
            if idx % 20 == 0 or idx == len(items):
                print(f'[{idx}/{len(items)}] ok={ok} fail={fail} {time.time() - started:.1f}s', flush=True)
    print(f'完成: {ok} 个，失败 {fail} 个，总大小 {total / 1024 / 1024:.1f}MB，耗时 {time.time() - started:.1f}s')
    if fail:
        sys.exit(1)


if __name__ == '__main__':
    main()
