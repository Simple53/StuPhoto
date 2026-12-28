#!/usr/bin/env python3
"""
学情考核助手 (StuPhoto) 本地数据预处理脚本（纯离线，零联网）

功能：
1. 读取本地 Excel (.xlsx) 或 CSV (.csv) 学生名单及学生照片文件夹；
2. 自动匹配以「学号+姓名」命名的照片，修正 EXIF 方向并压缩为小体积 JPEG/WebP Data URL；
3. 生成单个 stuphoto_pack.json 数据包，供网页版或手机 App 一键导入至本机 IndexedDB。

使用方式（由 uv 管理依赖，不污染全局环境）：
  uv run python tools/build_student_pack.py --excel "学生名单.xlsx" --photos "学生照片文件夹" --output "stuphoto_pack.json"

生成纯虚构脱敏演示数据包（用于测试界面与流程，不含任何真实信息）：
  uv run python tools/build_student_pack.py --demo --output "demo_pack.json"
"""

from __future__ import annotations

import argparse
import base64
import csv
import io
import json
import re
import shutil
import sys
import tempfile
import zipfile
from datetime import datetime
from pathlib import Path
from typing import Any

IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}


def name_to_pinyin(name: str) -> str:
    """生成带声调的姓名拼音（纯本地，供手写模式「提示拼音」使用，防生僻字）"""
    try:
        from pypinyin import Style, pinyin  # type: ignore

        parts = pinyin(name, style=Style.TONE, heteronym=False)
        return " ".join(p[0] for p in parts if p and p[0])
    except Exception:
        return ""

# 字段表头别名映射（后两个字段为可选字段）
FIELD_ALIASES: dict[str, list[str]] = {
    "studentId": ["学号", "学生学号", "编号", "id", "studentid", "student_id"],
    "name": ["姓名", "学生姓名", "名字", "name"],
    "gender": ["性别", "gender", "sex"],
    "major": ["专业", "专业名称", "班级专业", "所属专业", "major"],
    "nativePlace": ["籍贯", "籍贯（省份）", "籍贯(省份)", "籍贯省份", "生源地", "生源省份", "nativeplace", "native_place"],
    "hukou": ["户口", "户口（省份）", "户口(省份)", "户口省份", "户籍", "户籍（省份）", "户籍(省份)", "户籍省份", "hukou"],
    "isKeyConcern": ["是否重点关注", "重点关注", "重点关注学生", "重点关心", "iskeyconcern", "key_concern"],
    "isFinanciallyNeedy": ["是否困难生", "困难生", "是否家庭经济困难", "家庭经济困难", "资助对象", "贫困生", "isfinanciallyneedy", "needy"],
    "phone": ["手机号", "手机", "联系电话", "电话", "联系方式", "phone", "mobile", "tel"],
}

REQUIRED_FIELDS = ["studentId", "name"]
STANDARD_FIELDS = [
    "studentId", "name", "gender", "major",
    "nativePlace", "hukou", "isKeyConcern", "isFinanciallyNeedy",
]
OPTIONAL_FIELDS = ["gender", "major", "nativePlace", "hukou", "isKeyConcern", "isFinanciallyNeedy"]


def normalize_header(raw: Any) -> str:
    if raw is None:
        return ""
    s = str(raw).strip().lower()
    s = re.sub(r"[\s_\-（）()：:]+", "", s)
    return s


def map_headers(headers: list[Any]) -> dict[str, int]:
    """将表格第一行表头映射为标准字段名 -> 列索引"""
    norm_alias_map: dict[str, str] = {}
    for field, aliases in FIELD_ALIASES.items():
        for a in aliases:
            norm_alias_map[normalize_header(a)] = field

    col_map: dict[str, int] = {}
    for idx, h in enumerate(headers):
        nh = normalize_header(h)
        if not nh:
            continue
        if nh in norm_alias_map and norm_alias_map[nh] not in col_map:
            col_map[norm_alias_map[nh]] = idx
            continue
        # 宽松包含匹配（如“学生籍贯（省）”）
        for field, aliases in FIELD_ALIASES.items():
            if field in col_map:
                continue
            for a in aliases:
                na = normalize_header(a)
                if na and len(na) >= 2 and (na in nh or nh in na):
                    col_map[field] = idx
                    break
    return col_map


def normalize_bool_cn(val: Any) -> str:
    s = str(val or "").strip()
    if not s:
        return "否"
    lower = s.lower()
    if lower in {"是", "true", "1", "yes", "y", "重点", "困难", "特困", "一般困难", "特别困难", "有", "√", "✓"}:
        return "是"
    if any(k in s for k in ["重点", "关注", "特困", "困难", "建档立卡", "低保", "一级", "二级", "三级"]):
        if not s.startswith(("非", "不", "无", "否")):
            return "是"
    return "否"


def normalize_province(val: Any) -> str:
    s = str(val or "").strip()
    if not s:
        return ""
    # 若填写了“江苏省南京市”，提取省级前缀；若本身就是省份则规范简称
    provinces = [
        "北京", "天津", "上海", "重庆",
        "河北", "山西", "辽宁", "吉林", "黑龙江",
        "江苏", "浙江", "安徽", "福建", "江西", "山东",
        "河南", "湖北", "湖南", "广东", "海南",
        "四川", "贵州", "云南", "陕西", "甘肃", "青海", "台湾",
        "内蒙古", "广西", "西藏", "宁夏", "新疆", "香港", "澳门",
    ]
    for p in provinces:
        if s.startswith(p):
            return p
    return s


def read_table(path: Path) -> tuple[list[dict[str, Any]], list[str], list[dict[str, str]]]:
    """读取 Excel (.xlsx) 或 CSV (.csv)，返回 (学生记录列表, 检测到的字段名列表)"""
    suffix = path.suffix.lower()
    rows: list[list[Any]] = []
    if suffix == ".csv":
        for enc in ("utf-8-sig", "gb18030", "utf-8"):
            try:
                with path.open("r", encoding=enc, newline="") as f:
                    rows = list(csv.reader(f))
                break
            except UnicodeDecodeError:
                continue
        if not rows:
            raise ValueError(f"无法读取 CSV 文件（编码不识别或为空）：{path}")
    elif suffix == ".xlsx":
        import openpyxl  # type: ignore

        wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
        ws = wb.active
        for r in ws.iter_rows(values_only=True):
            if any(cell is not None and str(cell).strip() != "" for cell in r):
                rows.append(list(r))
        wb.close()
    else:
        raise ValueError(f"暂不支持的表格格式：{suffix}（请使用 .xlsx 或 .csv）")

    if len(rows) < 2:
        raise ValueError("表格中没有有效数据行（至少需要表头 + 1 行数据）。")

    # 寻找真正的表头行（兼容前几行有标题行的 Excel）
    header_row_idx = 0
    col_map: dict[str, int] = {}
    for i in range(min(5, len(rows))):
        candidate = map_headers(rows[i])
        if "studentId" in candidate and "name" in candidate:
            header_row_idx = i
            col_map = candidate
            break
    if not col_map:
        col_map = map_headers(rows[0])

    missing_req = [f for f in REQUIRED_FIELDS if f not in col_map]
    if missing_req:
        raise ValueError(
            f"未识别到必需字段 {missing_req}。请确认表头包含「学号」和「姓名」，当前第一行：{rows[0]}"
        )

    present_fields = list(col_map.keys())
    # 自动保留表格中除标准列之外的任意额外自定义列（全部列均可选）
    mapped_indices = set(col_map.values())
    custom_cols: list[tuple[str, str, int]] = []
    for idx, raw_h in enumerate(rows[header_row_idx]):
        if idx in mapped_indices:
            continue
        label = str(raw_h or "").strip()
        if not label:
            continue
        key = f"extra_{idx}"
        custom_cols.append((key, label, idx))
        present_fields.append(key)

    records: list[dict[str, Any]] = []
    for raw_row in rows[header_row_idx + 1 :]:
        def get_cell_by_idx(idx: int | None) -> str:
            if idx is None or idx >= len(raw_row) or raw_row[idx] is None:
                return ""
            val = raw_row[idx]
            if isinstance(val, float) and val.is_integer():
                return str(int(val))
            return str(val).strip()

        def get_cell(field_name: str) -> str:
            return get_cell_by_idx(col_map.get(field_name))

        sid = get_cell("studentId")
        name = get_cell("name")
        if not sid and not name:
            continue

        rec: dict[str, Any] = {
            "studentId": sid,
            "name": name,
            "gender": get_cell("gender") if "gender" in col_map else "",
            "major": (get_cell("major") or "未分专业") if "major" in col_map else "",
            "nativePlace": normalize_province(get_cell("nativePlace")) if "nativePlace" in col_map else "",
            "hukou": normalize_province(get_cell("hukou")) if "hukou" in col_map else "",
            "pinyin": name_to_pinyin(name),
            "isKeyConcern": normalize_bool_cn(get_cell("isKeyConcern")) if "isKeyConcern" in col_map else "",
            "isFinanciallyNeedy": normalize_bool_cn(get_cell("isFinanciallyNeedy")) if "isFinanciallyNeedy" in col_map else "",
            "phone": get_cell("phone") if "phone" in col_map else "",
        }
        for key, _label, cidx in custom_cols:
            rec[key] = get_cell_by_idx(cidx)

        records.append(rec)

    custom_field_defs = [{"key": k, "label": lbl} for k, lbl, _ in custom_cols]
    return records, present_fields, custom_field_defs


def scan_photos(photo_dir: Path) -> list[Path]:
    files: list[Path] = []
    for p in photo_dir.rglob("*"):
        if p.is_file() and p.suffix.lower() in IMAGE_EXTS:
            files.append(p)
    return sorted(files)


def compress_image_to_data_url(img_path: Path, max_side: int = 480, quality: int = 80) -> str:
    from PIL import Image, ImageOps  # type: ignore

    with Image.open(img_path) as im:
        im = ImageOps.exif_transpose(im)
        if im.mode in ("RGBA", "LA", "P"):
            bg = Image.new("RGB", im.size, (255, 255, 255))
            if im.mode == "P":
                im = im.convert("RGBA")
            bg.paste(im, mask=im.split()[-1] if "A" in im.mode else None)
            im = bg
        elif im.mode != "RGB":
            im = im.convert("RGB")

        w, h = im.size
        if max(w, h) > max_side:
            im.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)

        buf = io.BytesIO()
        im.save(buf, format="JPEG", quality=quality, optimize=True)
        b64 = base64.b64encode(buf.getvalue()).decode("ascii")
        return f"data:image/jpeg;base64,{b64}"


def match_photos(
    students: list[dict[str, str]], photo_files: list[Path]
) -> tuple[dict[str, Path], list[Path]]:
    """
    智能匹配学生与照片：
    优先级 1：文件名同时包含 学号 + 姓名
    优先级 2：文件名包含完整学号（独立数字串或精确匹配）
    优先级 3：文件名去扩展名后等于姓名（仅当该姓名在名单中唯一时）
    """
    name_counts: dict[str, int] = {}
    for s in students:
        name_counts[s["name"]] = name_counts.get(s["name"], 0) + 1

    stem_map: list[tuple[Path, str, str]] = []
    for p in photo_files:
        stem = p.stem.strip()
        compact = re.sub(r"[\s_\-+.()（）]+", "", stem)
        stem_map.append((p, stem, compact))

    matched: dict[str, Path] = {}
    used_files: set[Path] = set()

    # Pass 1: 学号 + 姓名同时命中
    for s in students:
        sid, name = s["studentId"], s["name"]
        if not sid or not name:
            continue
        for p, stem, compact in stem_map:
            if p in used_files:
                continue
            if sid in compact and name in compact:
                matched[sid] = p
                used_files.add(p)
                break

    # Pass 2: 仅学号命中
    for s in students:
        sid = s["studentId"]
        if not sid or sid in matched:
            continue
        for p, stem, compact in stem_map:
            if p in used_files:
                continue
            if sid == stem or sid in compact:
                matched[sid] = p
                used_files.add(p)
                break

    # Pass 3: 唯一姓名精确命中
    for s in students:
        sid, name = s["studentId"], s["name"]
        if not sid or sid in matched or name_counts.get(name, 0) != 1:
            continue
        for p, stem, compact in stem_map:
            if p in used_files:
                continue
            if stem == name or compact == name:
                matched[sid] = p
                used_files.add(p)
                break

    unmatched_files = [p for p in photo_files if p not in used_files]
    return matched, unmatched_files


def make_demo_avatar_svg(name: str, gender: str, idx: int) -> str:
    """生成纯虚构、无任何真实人脸的矢量演示头像"""
    palettes = [
        ("#eff6ff", "#2563eb", "#1d4ed8"),
        ("#ecfdf5", "#059669", "#047857"),
        ("#fffbeb", "#d97706", "#b45309"),
        ("#f5f3ff", "#7c3aed", "#6d28d9"),
        ("#fdf2f8", "#db2777", "#be185d"),
        ("#ecfeff", "#0891b2", "#0e7490"),
    ]
    bg, fg, dark = palettes[idx % len(palettes)]
    initial = name[-1] if name else "生"
    hair = (
        f'<path d="M90 112 C90 66, 150 66, 150 112 C145 90, 95 90, 90 112 Z" fill="{dark}"/>'
        if gender == "男"
        else f'<path d="M84 128 C84 62, 156 62, 156 128 L150 148 L90 148 Z" fill="{dark}"/>'
    )
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 300">'
        f'<rect width="240" height="300" fill="{bg}"/>'
        f'{hair}'
        f'<circle cx="120" cy="112" r="32" fill="#fde6d2" stroke="{fg}" stroke-width="2.5"/>'
        f'<path d="M62 260 C62 198, 178 198, 178 260 Z" fill="{fg}"/>'
        f'<circle cx="109" cy="110" r="3" fill="#1e293b"/>'
        f'<circle cx="131" cy="110" r="3" fill="#1e293b"/>'
        f'<path d="M111 124 Q120 132 129 124" fill="none" stroke="#1e293b" stroke-width="2.2" stroke-linecap="round"/>'
        f'<rect x="16" y="16" width="56" height="24" rx="6" fill="#ffffff" stroke="{fg}" stroke-width="1.5"/>'
        f'<text x="44" y="32" text-anchor="middle" font-size="12" font-family="sans-serif" font-weight="700" fill="{fg}">演示 #{idx+1:02d}</text>'
        f'<circle cx="196" cy="40" r="18" fill="{fg}" opacity="0.14"/>'
        f'<text x="196" y="45" text-anchor="middle" font-size="15" font-family="sans-serif" font-weight="700" fill="{dark}">{initial}</text>'
        f'</svg>'
    )
    b64 = base64.b64encode(svg.encode("utf-8")).decode("ascii")
    return f"data:image/svg+xml;base64,{b64}"


def build_demo_pack(output_path: Path, include_optional: bool = True) -> None:
    """生成 24 名完全虚构的脱敏演示学生数据包"""
    majors = ["计算机科学与技术", "数据科学与大数据技术", "软件工程", "人工智能"]
    provinces = ["江苏", "浙江", "安徽", "山东", "河南", "湖北", "湖南", "四川", "广东", "陕西", "河北", "福建"]
    demo_names = [
        ("林星辰", "男"), ("苏婉清", "女"), ("周明远", "男"), ("陈思语", "女"),
        ("顾景行", "男"), ("许嘉宁", "女"), ("沈致远", "男"), ("唐若溪", "女"),
        ("陆子昂", "男"), ("叶知秋", "女"), ("程浩然", "男"), ("江月白", "女"),
        ("韩叙白", "男"), ("温如初", "女"), ("秦牧野", "男"), ("白清欢", "女"),
        ("谢临风", "男"), ("姜晚舟", "女"), ("宋清晏", "男"), ("夏栀初", "女"),
        ("傅怀瑾", "男"), ("宁安然", "女"), ("裴景明", "男"), ("喻微凉", "女"),
    ]
    students = []
    for i, (name, gender) in enumerate(demo_names):
        major = majors[i % len(majors)]
        sid = f"2026{(i % 4) + 1:02d}{i + 1:03d}"
        native_p = provinces[i % len(provinces)]
        hukou_p = provinces[(i + (0 if i % 3 != 0 else 2)) % len(provinces)]
        rec = {
            "studentId": sid,
            "name": name,
            "gender": gender,
            "major": major,
            "nativePlace": native_p,
            "hukou": hukou_p,
            "isKeyConcern": ("是" if i % 6 == 0 else "否") if include_optional else "",
            "isFinanciallyNeedy": ("是" if i % 5 == 0 else "否") if include_optional else "",
            "pinyin": name_to_pinyin(name),
            "photo": make_demo_avatar_svg(name, gender, i),
        }
        students.append(rec)

    available_fields = ["studentId", "name", "gender", "major", "nativePlace", "hukou"]
    if include_optional:
        available_fields.extend(["isKeyConcern", "isFinanciallyNeedy"])

    payload = {
        "schema": "stuphoto-pack-v1",
        "packName": "演示班级（纯虚构脱敏数据）",
        "generatedAt": datetime.now().isoformat(timespec="seconds"),
        "count": len(students),
        "availableFields": available_fields,
        "students": students,
    }
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    print(f"[完成] 已生成纯虚构演示数据包：{output_path}（共 {len(students)} 人）")


def fix_zip_name(info: zipfile.ZipInfo) -> str:
    """修复旧版 Windows 压缩工具产生的 GBK 中文文件名乱码。"""
    name = info.filename
    if info.flag_bits & 0x800:
        return name
    try:
        return name.encode("cp437").decode("gbk")
    except (UnicodeEncodeError, UnicodeDecodeError):
        return name


def extract_photo_zip(zip_path: Path, dest: Path) -> list[Path]:
    """安全解压照片压缩包（防 zip slip，忽略非图片），返回解压出的文件列表。"""
    dest.mkdir(parents=True, exist_ok=True)
    root = dest.resolve()
    files: list[Path] = []
    with zipfile.ZipFile(zip_path) as zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            rel = fix_zip_name(info).replace("\\", "/")
            base = rel.rsplit("/", 1)[-1]
            if base.startswith(".") or rel.startswith("__MACOSX/"):
                continue
            if Path(base).suffix.lower() not in IMAGE_EXTS:
                continue
            target = (dest / rel).resolve()
            if root not in target.parents:
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(info) as src, target.open("wb") as dst:
                shutil.copyfileobj(src, dst)
            files.append(target)
    return files


def read_leaves_table(path: Path) -> list[dict[str, str]]:
    """读取校方导出的请销假 Excel (.xlsx) 或 CSV (.csv)"""
    if not path.exists():
        raise FileNotFoundError(f"未找到请销假表格：{path}")
    suffix = path.suffix.lower()
    rows: list[list[Any]] = []
    if suffix == ".csv":
        for enc in ("utf-8-sig", "gb18030", "utf-8"):
            try:
                with path.open("r", encoding=enc, newline="") as f:
                    rows = list(csv.reader(f))
                break
            except UnicodeDecodeError:
                continue
    elif suffix == ".xlsx":
        import openpyxl  # type: ignore

        wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
        ws = wb.active
        for r in ws.iter_rows(values_only=True):
            if any(c is not None and str(c).strip() != "" for c in r):
                rows.append(list(r))
        wb.close()
    else:
        raise ValueError(f"暂不支持的请销假表格格式：{suffix}")
    if len(rows) < 2:
        return []
    headers = [normalize_header(h) for h in rows[0]]

    def find_col(aliases: list[str]) -> int:
        for i, h in enumerate(headers):
            if any(normalize_header(a) in h for a in aliases):
                return i
        return -1

    c_num = find_col(["学号", "studentnumber", "studentid", "编号"])
    c_name = find_col(["姓名", "studentname", "名字"])
    c_start = find_col(["离校时间", "开始时间", "请假开始", "startat", "start"])
    c_end = find_col(["返校时间", "结束时间", "请假结束", "endat", "end"])
    c_status = find_col(["流程状态", "请假状态", "状态", "status", "state"])
    c_dest = find_col(["去向", "目的地", "destination"])
    c_reason = find_col(["事由", "请假原因", "原因", "summary", "reason"])
    c_type = find_col(["假别", "请假类型", "类型", "leavetype"])
    if c_num < 0:
        raise ValueError("请销假表格未识别到「学号」列")

    def cell(r: list[Any], idx: int) -> str:
        if idx < 0 or idx >= len(r) or r[idx] is None:
            return ""
        v = r[idx]
        if isinstance(v, float) and v.is_integer():
            return str(int(v))
        return str(v).strip()

    out: list[dict[str, str]] = []
    for i, r in enumerate(rows[1:]):
        num = cell(r, c_num)
        if not num:
            continue
        start_at = cell(r, c_start).replace(" ", "T")
        end_at = cell(r, c_end).replace(" ", "T")
        out.append({
            "id": f"xlsx_{num}_{start_at}_{i}",
            "studentNumber": num,
            "studentName": cell(r, c_name),
            "startAt": start_at,
            "endAt": end_at,
            "status": cell(r, c_status) or "请假中",
            "destination": cell(r, c_dest),
            "summary": cell(r, c_reason),
            "leaveType": cell(r, c_type) or "事假",
            "source": "xlsx",
        })
    return out


def build_real_pack(
    excel_path: Path,
    photos_dir: Path,
    output_path: Path,
    pack_name: str,
    max_side: int,
    quality: int,
    skip_missing_photo: bool,
    leaves: list[dict[str, str]] | None = None,
) -> None:
    """照片路径可以是文件夹，也可以直接是照片压缩包 (.zip)。"""
    if not photos_dir.exists():
        raise FileNotFoundError(f"未找到照片文件夹或压缩包：{photos_dir}")
    if photos_dir.is_file():
        if photos_dir.suffix.lower() != ".zip":
            raise FileNotFoundError(f"照片路径需为文件夹或 .zip 压缩包：{photos_dir}")
        if not zipfile.is_zipfile(photos_dir):
            raise ValueError(f"不是有效的 zip 压缩包：{photos_dir}")
        with tempfile.TemporaryDirectory(prefix="stuphoto_zip_") as tmp:
            extracted = extract_photo_zip(photos_dir, Path(tmp))
            if not extracted:
                raise ValueError(f"压缩包内没有可用照片：{photos_dir}")
            _build_real_pack_from_dir(
                excel_path, Path(tmp), output_path, pack_name,
                max_side, quality, skip_missing_photo, source_label=photos_dir,
            )
        return
    _build_real_pack_from_dir(
        excel_path, photos_dir, output_path, pack_name,
        max_side, quality, skip_missing_photo,
    )


def _build_real_pack_from_dir(
    excel_path: Path,
    photos_dir: Path,
    output_path: Path,
    pack_name: str,
    max_side: int,
    quality: int,
    skip_missing_photo: bool,
    source_label: Path | None = None,
) -> None:
    if not excel_path.exists():
        raise FileNotFoundError(f"未找到 Excel/CSV 文件：{excel_path}")
    if not photos_dir.exists() or not photos_dir.is_dir():
        raise FileNotFoundError(f"未找到照片文件夹：{photos_dir}")

    print(f"[1/4] 正在读取名单：{excel_path}")
    students, present_fields, custom_field_defs = read_table(excel_path)
    print(f"      共读取 {len(students)} 条记录，识别字段：{', '.join(present_fields)}")
    if custom_field_defs:
        print(f"      [自定义扩展列] {', '.join(c['label'] for c in custom_field_defs)}")
    for opt in OPTIONAL_FIELDS:
        if opt not in present_fields:
            print(f"      [提示] 可选字段 {opt} 未在表格中出现，已自动跳过。")

    if source_label is not None:
        print(f"[2/4] 正在解压并扫描照片压缩包：{source_label}")
    else:
        print(f"[2/4] 正在扫描照片目录：{photos_dir}")
    photo_files = scan_photos(photos_dir)
    print(f"      共发现 {len(photo_files)} 张图片")

    print("[3/4] 正在匹配并压缩学生照片...")
    matched_map, unmatched_photos = match_photos(students, photo_files)

    packed_students: list[dict[str, Any]] = []
    missing_photos: list[dict[str, str]] = []
    for s in students:
        sid = s["studentId"]
        p = matched_map.get(sid)
        if p is None:
            missing_photos.append(s)
            if skip_missing_photo:
                continue
            item = dict(s)
            item["photo"] = ""
            packed_students.append(item)
        else:
            item = dict(s)
            item["photo"] = compress_image_to_data_url(p, max_side=max_side, quality=quality)
            packed_students.append(item)

    payload = {
        "schema": "stuphoto-pack-v1",
        "packName": pack_name or excel_path.stem,
        "generatedAt": datetime.now().isoformat(timespec="seconds"),
        "count": len(packed_students),
        "availableFields": present_fields,
        "customFields": custom_field_defs,
        "students": packed_students,
        **({"leaves": leaves} if leaves else {}),
    }

    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    size_mb = output_path.stat().st_size / (1024 * 1024)

    print(f"[4/4] 打包完成：{output_path}（{size_mb:.2f} MB）")
    print("=" * 52)
    print(f"  名单总数：{len(students)}")
    print(f"  匹配照片：{len(matched_map)}")
    print(f"  缺失照片：{len(missing_photos)}" + ("（已跳过）" if skip_missing_photo else "（已保留档案，无照片）"))
    print(f"  多余照片：{len(unmatched_photos)}")
    print("=" * 52)
    if missing_photos:
        sample = ", ".join(f"{m['studentId']}_{m['name']}" for m in missing_photos[:10])
        more = f" 等共 {len(missing_photos)} 人" if len(missing_photos) > 10 else ""
        print(f"  [缺失照片示例] {sample}{more}")
    if unmatched_photos:
        sample = ", ".join(p.name for p in unmatched_photos[:10])
        more = f" 等共 {len(unmatched_photos)} 张" if len(unmatched_photos) > 10 else ""
        print(f"  [未匹配照片示例] {sample}{more}")


def main() -> int:
    parser = argparse.ArgumentParser(
        description="学情考核助手 (StuPhoto) 本地数据打包脚本（纯离线）"
    )
    parser.add_argument("--excel", type=str, help="学生信息 Excel (.xlsx) 或 CSV (.csv) 路径")
    parser.add_argument("--photos", type=str, help="学生照片文件夹或照片压缩包 (.zip) 路径")
    parser.add_argument("--output", type=str, default="stuphoto_pack.json", help="输出数据包路径（默认 stuphoto_pack.json）")
    parser.add_argument("--name", type=str, default="", help="数据包显示名称（默认取 Excel 文件名）")
    parser.add_argument("--max-side", type=int, default=480, help="照片长边最大像素（默认 480）")
    parser.add_argument("--quality", type=int, default=80, help="JPEG 压缩质量 1-95（默认 80）")
    parser.add_argument("--leaves", type=str, default="", help="可选：校方请销假导出 Excel (.xlsx) 或 CSV (.csv)，可合并打入数据包")
    parser.add_argument("--skip-missing-photo", action="store_true", help="跳过未匹配到照片的学生记录")
    parser.add_argument("--demo", action="store_true", help="生成纯虚构脱敏演示数据包（用于测试）")
    parser.add_argument("--demo-no-optional", action="store_true", help="演示模式中省略后两个可选字段（用于测试可选字段兼容）")

    args = parser.parse_args()
    out_path = Path(args.output).resolve()

    if args.demo:
        build_demo_pack(out_path, include_optional=not args.demo_no_optional)
        return 0

    if args.leaves and not args.excel:
        leaves = read_leaves_table(Path(args.leaves).resolve())
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps({"schema": "stuphoto-leaves-v1", "generatedAt": datetime.now().isoformat(timespec="seconds"), "records": leaves}, ensure_ascii=False), encoding="utf-8")
        print(f"[完成] 已转换请销假记录：{out_path}（共 {len(leaves)} 条）")
        return 0

    if not args.excel or not args.photos:
        parser.error("请提供 --excel 与 --photos 参数，或使用 --leaves 单独转换请销假表，或使用 --demo 生成演示数据包。")

    extra_leaves = read_leaves_table(Path(args.leaves).resolve()) if args.leaves else []
    build_real_pack(
        excel_path=Path(args.excel).resolve(),
        photos_dir=Path(args.photos).resolve(),
        output_path=out_path,
        pack_name=args.name.strip(),
        max_side=max(160, min(1200, args.max_side)),
        quality=max(40, min(95, args.quality)),
        skip_missing_photo=args.skip_missing_photo,
        leaves=extra_leaves,
    )
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(f"[错误] {exc}", file=sys.stderr)
        sys.exit(1)
