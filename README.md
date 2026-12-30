<div align="center">
  <img src="web/icon.svg" width="84" height="84" alt="StuPhoto Icon" />
  <h1>学情考核助手 (StuPhoto)</h1>
  <p><strong>纯本地离线 · 隐私优先的学生照片识记与请销假在校状态管理系统</strong></p>
  <p>
    <a href="https://simple53.github.io/StuPhoto/">网页版 (PWA)</a> ·
    <a href="https://github.com/Simple53/StuPhoto/releases">客户端下载 (Android APK / iOS IPA)</a> ·
    <a href="https://simple53.github.io/StuPhoto/stuphoto-leave-sync.user.js">油猴同步脚本 (v1.0.8)</a>
  </p>
</div>

---

## 核心特性

1. **严格隐私与零明文上传**
   - 零第三方业务后端、零 AI 接口、零外部 CDN 脚本；学生照片与学习记录仅保存在各设备本地 `IndexedDB`。
   - 跨设备同步请销假数据时，采用 **`gzip` 压缩 + `PBKDF2-SHA256 (100,000 次)` + `AES-256-GCM`** 端到端加密，GitHub 私有 Gist 上仅存密文。
2. **多种学习模式**
   - **背题模式（看图翻卡）**：居中显示学生照片，下方信息默认隐藏，点击逐项翻开，支持艾宾浩斯三维记忆反馈与自定义显示项。
   - **做题模式（看图多题挑战）**：支持随机乱序、相似模拟姓名干扰项、反复强化开关、逐人提交或一轮统一交卷。
   - **手写模式**：支持手写姓名、双指滚动、离线拼音提示防生僻字。
3. **请销假 · 在校状态多视图**
   - 6 色区分在校状态（逾期待核 / 待核销 / 请假中 / 假期内 / 需核实 / 在校）。
   - 支持 **在校 / 宿舍 / 记录 / 日历 / 图表** 5 大视图、日期范围筛选、请假附件在线预览、一键导出学生完整档案 `.zip`（基本信息 + 请假/销假 3-Sheet Excel + 全部附件）。
   - 极速同步：`pageSize=2000` 大分页（自动回退 `500 → 100`）+ 6 并发翻页 + 实时逐页日志。
4. **错题本、模拟抽测与备份**
   - 普通复习 / 错误率优先 / 艾宾浩斯抗遗忘策略，月历热力图，每日自动缓存保护，轻量 JSON 缓存导出/导入。

---

## 电脑端与手机端快速上手（推荐方案：私有 Gist 加密同步）

### 一、电脑端（工作电脑，负责抓取 + 加密推送）
1. **准备学生数据包**（首次一次）：
   - 准备学生照片文件夹（或 `.zip`）和名单 Excel/CSV（支持 `学号 / 姓名 / 性别 / 专业 / 籍贯 / 户口 / 是否重点关注 / 是否困难生 / 宿舍 / 手机号` 等列）。
   - 双击 **`生成题库包.bat`**（或运行 `uv run python tools/build_student_pack.py --excel "名单.xlsx" --photos "照片目录" --output "stuphoto_pack.json"`）。
2. **启动同步主机**：
   - 双击运行 **`启动请销假自动同步.bat`**（保持窗口运行；确认好用后可双击 **`配置开机自启.bat`** 选 `1` 设为登录后台静默自启，无黑框）。
   - 主机默认开启 **10 分钟心跳保活** + **6 小时后台自动全量同步** + Windows DPAPI 加密缓存。
3. **安装油猴脚本（推荐配合使用）**：
   - 在 Edge / Chrome 安装 **Tampermonkey** 后打开 [油猴脚本安装直链](https://simple53.github.io/StuPhoto/stuphoto-leave-sync.user.js)（`v1.0.8`，支持自动更新）。
   - 打开校方请销假页面登录后，右下角会实时显示并发翻页进度，抓完自动推送给本机主机并触发加密推送到 Gist。
4. **配置私有 GitHub Gist**：
   - 打开 `http://127.0.0.1:4176/`（或 `https://simple53.github.io/StuPhoto/`）→ **设置 → 学生数据** 导入 `stuphoto_pack.json`。
   - 进入 **设置 → 请销假同步 → 方式三：私有 GitHub Gist 加密同步**，填入 Secret Gist 链接、仅勾选 `gist` 权限的 Token 和自定义加密口令（≥4 位），点 **「主机手动推送 Gist」** 即可。

### 二、手机端（5G / 任意网络，免 Tailscale / 免 VPN）
1. 打开网页版 **`https://simple53.github.io/StuPhoto/`**（推荐用 Safari / Chrome / Edge 添加到主屏幕作为 App 使用，也可安装 Releases 中的 APK / IPA）。
2. **首次导入学生照片**：进入 **设置 → 学生数据 → 导入数据包 (.json)**，选择打包好的 `stuphoto_pack.json`（仅需导一次，纯本地保存）。
3. **首次配置 Gist 解密**：进入 **设置 → 请销假同步 → 方式三：私有 GitHub Gist 加密同步**，填入与电脑端相同的 **Gist 链接、Token 与加密口令**，点 **「保存并手动拉取」**。
4. **日常使用**：之后随时打开手机网页，点击 **请销假 → 一键同步**（或设置页 **「仅手动拉取 Gist」**）即可秒速拉取最新加密数据并本地解密（支持自动处理 GitHub Gist `>1MB` 截断与 `gzip` 解压）。

---

## 请销假 4 种同步方式详细说明

进入 **设置 → 请销假同步** 可按需使用以下任意方式：

### 方式一：Tampermonkey 油猴插件（电脑主浏览器 · 免开黑框）
- **安装地址**：`https://simple53.github.io/StuPhoto/stuphoto-leave-sync.user.js`（`v1.0.8`，自带 `@updateURL` 自动更新）。
- 在设置页点 **「新标签页打开校方页」** 完成统一身份认证登录；脚本在同源页面内自动 `fetch` 并发翻页拉取「请假审核(全部)」与「销假审核(全部)」，右下角实时显示进度，并自动推送给本机 `127.0.0.1:4176` 主机缓存（若提示 `HTTP 404` 表示运行中的主机过旧，关闭旧黑框重启 `启动请销假自动同步.bat` 即可）。
- 在 StuPhoto 内点击 **「立即手动同步」** 时，设置页 `#leaveSyncLogBox` 会实时打印每一步与每一页的并发日志，支持 45 秒空闲自动续期超时。

### 方式二：工作电脑私人同步主机 + Tailscale（手机直连看附件/导出 ZIP）
1. **首次放行防火墙**：双击运行根目录 **`放行Tailscale端口4176.bat`**（自动请求管理员权限放行入站 `TCP 4176`）。
2. **启动同步主机**：双击 **`启动请销假自动同步.bat`**（或 **`配置开机自启.bat`** 选 `1`）。
3. **手机一键配对**：工作电脑和手机安装免费版 **Tailscale** 并登录同一账号，手机打开黑框窗口打印的：
   `http://100.x.y.z:4176/?host_token=你的口令`
   （口令会自动 AES-GCM 加密保存并从地址栏擦除；也可在 **设置 → 请销假同步 → 方式二** 手动粘贴口令）。
4. **优势**：支持手机端直接预览请假证明附件图片、下载 PDF，以及一键打包导出单个学生 **`.zip` 档案**（3-Sheet Excel + 全部附件）。

### 方式三：私有 GitHub Gist 加密同步（手机 5G 免 Tailscale / 免 VPN）
1. **创建 Secret Gist**：打开 https://gist.github.com/ ，Description 填 `StuPhoto encrypted sync`，文件名填 **`stuphoto_leaves.enc.json`**，内容填 `{}`，下拉选择 **`Create secret gist`**，复制浏览器地址栏链接。
2. **生成 Token**：打开 https://github.com/settings/tokens → `Generate new token (classic)` → **只勾选 `gist` 权限** → 生成并复制 `ghp_...`。
3. **加密原理**：工作电脑使用 `gzip` 压缩（1,500+ 条记录体积直降 85%~95%）后再以 `PBKDF2-SHA256 + AES-256-GCM` 加密上传；拉取端兼容新旧密文格式，并在检测到 `truncated: true` 时自动改拉 `raw_url`。
4. **自动 + 手动**：勾选「工作电脑同步后自动加密推送到 Gist」后自动更新；也可随时点 **「主机手动推送 Gist」** 与 **「仅手动拉取 Gist」**。

### 方式四：离线导入与维护
在 **设置 → 请销假同步 → 方式四** 中支持离线导入 CSV / JSON 文件、导出记录备份或清空本地请假记录。

---

## 本地数据打包脚本（使用 `uv` 管理依赖）

本工具统一使用 `uv` 管理 Python 依赖（`openpyxl`、`pillow`、`pypinyin`、`cryptography`）：

```powershell
# 打包真实数据
uv run python tools/build_student_pack.py --excel "学生名单.xlsx" --photos "学生照片文件夹" --output "stuphoto_pack.json"

# 生成虚构演示数据
uv run python tools/build_student_pack.py --demo --output "demo_pack.json"
```

> **提示**：不同网址（如 `https://simple53.github.io/StuPhoto/` 与 `http://127.0.0.1:4176/`）的浏览器本地 `IndexedDB` 相互隔离，切换访问地址后只需导入一次数据包即可。
