#!/usr/bin/env python3
"""
学籍照片批量裁剪脚本（纯本地离线）

自动搜索目录下的 zip 文件 -> 解压到临时目录 -> 将照片从 300x420 裁剪为 300x340
（保留顶部，去掉底部文字区域）-> 打包为新的 zip（<原名>_cropped.zip）。
原 zip 与原照片不会被修改。

用法（uv 管理依赖）：
  uv run python tools/crop_photos_zip.py                 # 搜索当前目录
  uv run python tools/crop_photos_zip.py "D:\\照片包"       # 搜索指定目录（递归）
  uv run python tools/crop_photos_zip.py "D:\\a.zip"       # 处理单个 zip
"""

from __future__ import annotations

import argparse
import shutil
import sys
import tempfile
import zipfile
from pathlib import Path

IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}
SUFFIX = "_cropped"


def fix_zip_name(info: zipfile.ZipInfo) -> str:
    """修复旧版 Windows 压缩工具产生的 GBK 中文文件名乱码。"""
    name = info.filename
    if info.flag_bits & 0x800:  # 已标记 UTF-8
        return name
    try:
        return name.encode("cp437").decode("gbk")
    except (UnicodeEncodeError, UnicodeDecodeError):
        return name


def find_zips(target: Path, out_dir: Path | None) -> list[Path]:
    if target.is_file():
        return [target] if target.suffix.lower() == ".zip" else []
    zips = []
    for p in sorted(target.rglob("*.zip")):
        if p.stem.endswith(SUFFIX):
            continue  # 跳过本脚本生成的结果，避免重复处理
        if out_dir and out_dir in p.parents:
            continue
        zips.append(p)
    return zips


def safe_extract(zf: zipfile.ZipFile, dest: Path) -> list[Path]:
    files = []
    root = dest.resolve()
    for info in zf.infolist():
        if info.is_dir():
            continue
        rel = fix_zip_name(info).replace("\\", "/")
        target = (dest / rel).resolve()
        if root not in target.parents:  # 防 zip slip
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        with zf.open(info) as src, target.open("wb") as dst:
            shutil.copyfileobj(src, dst)
        files.append(target)
    return files


def crop_image(path: Path, out_path: Path, src_w: int, src_h: int,
               crop_h: int, quality: int) -> str:
    """返回处理结果：'cropped' / 'scaled' / 'skipped'"""
    from PIL import Image, ImageOps  # type: ignore

    with Image.open(path) as im:
        im = ImageOps.exif_transpose(im)
        w, h = im.size
        if (w, h) == (src_w, src_h):
            box = (0, 0, src_w, crop_h)
            mode = "cropped"
        else:
            # 尺寸不是标准 300x420：按同样比例保留顶部
            box = (0, 0, w, round(h * crop_h / src_h))
            mode = "scaled"
        out = im.crop(box)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        ext = path.suffix.lower()
        if ext in (".jpg", ".jpeg"):
            out.convert("RGB").save(out_path, quality=quality, subsampling=0)
        else:
            out.save(out_path)
        return mode


def process_zip(zip_path: Path, out_dir: Path, args) -> bool:
    out_zip = out_dir / f"{zip_path.stem}{SUFFIX}.zip"
    if out_zip.exists() and not args.overwrite:
        print(f"  [跳过] 已存在 {out_zip.name}（加 --overwrite 覆盖）")
        return True

    with tempfile.TemporaryDirectory(prefix="stuphoto_crop_") as tmp:
        tmp_in = Path(tmp) / "in"
        tmp_out = Path(tmp) / "out"
        tmp_in.mkdir()
        tmp_out.mkdir()
        try:
            with zipfile.ZipFile(zip_path) as zf:
                files = safe_extract(zf, tmp_in)
        except zipfile.BadZipFile:
            print(f"  [失败] 不是有效的 zip：{zip_path.name}")
            return False

        stats = {"cropped": 0, "scaled": 0, "failed": 0, "other": 0}
        for f in files:
            rel = f.relative_to(tmp_in)
            if f.suffix.lower() not in IMAGE_EXTS:
                stats["other"] += 1
                continue
            try:
                mode = crop_image(f, tmp_out / rel, args.width, args.height,
                                  args.crop_height, args.quality)
                stats[mode] += 1
            except Exception as exc:  # noqa: BLE001
                stats["failed"] += 1
                print(f"  [警告] 处理失败 {rel}: {exc}")

        total = stats["cropped"] + stats["scaled"]
        if total == 0:
            print("  [提示] 压缩包内没有可处理的照片，已跳过。")
            return False

        out_dir.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(out_zip, "w", zipfile.ZIP_DEFLATED) as zo:
            for p in sorted(tmp_out.rglob("*")):
                if p.is_file():
                    zo.write(p, p.relative_to(tmp_out).as_posix())

    print(f"  [完成] {out_zip}")
    print(f"         标准尺寸裁剪 {stats['cropped']} 张"
          + (f"，非标准尺寸按比例裁剪 {stats['scaled']} 张" if stats["scaled"] else "")
          + (f"，失败 {stats['failed']} 张" if stats["failed"] else "")
          + (f"，忽略非图片 {stats['other']} 个" if stats["other"] else ""))
    return stats["failed"] == 0


def main() -> int:
    ap = argparse.ArgumentParser(description="批量裁剪 zip 内学籍照片（去掉底部文字）")
    ap.add_argument("target", nargs="?", default=".",
                    help="要搜索的目录或单个 zip（默认当前目录，递归搜索）")
    ap.add_argument("--output", help="输出目录（默认与原 zip 同目录）")
    ap.add_argument("--width", type=int, default=300, help="原图宽度（默认 300）")
    ap.add_argument("--height", type=int, default=420, help="原图高度（默认 420）")
    ap.add_argument("--crop-height", type=int, default=340, help="裁剪后高度（默认 340）")
    ap.add_argument("--quality", type=int, default=95, help="JPEG 质量（默认 95）")
    ap.add_argument("--overwrite", action="store_true", help="覆盖已存在的结果 zip")
    args = ap.parse_args()

    target = Path(args.target).resolve()
    if not target.exists():
        print(f"[错误] 路径不存在：{target}", file=sys.stderr)
        return 1
    out_dir = Path(args.output).resolve() if args.output else None

    zips = find_zips(target, out_dir)
    if not zips:
        print(f"[提示] 在 {target} 下没有找到需要处理的 zip 文件。")
        return 0

    print(f"共找到 {len(zips)} 个 zip，开始处理：")
    ok = 0
    for i, z in enumerate(zips, 1):
        print(f"[{i}/{len(zips)}] {z}")
        if process_zip(z, out_dir or z.parent, args):
            ok += 1
    print(f"全部结束：成功 {ok}/{len(zips)}")
    return 0 if ok == len(zips) else 2


if __name__ == "__main__":
    sys.exit(main())
